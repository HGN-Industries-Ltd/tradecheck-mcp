from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
import respx

from supervisor.circuit_breakers import FatalHttpStatusError, GatewayCapConfig
from supervisor.config import SupervisorConfig
from supervisor.dead_letter import (
    RESEND_EMAILS_URL,
    DeadLetterDeliveryError,
    DeadLetterPayload,
    send_dead_letter_alert,
)


def _make_config(
    *,
    resend_api_key: str | None = "re_test_key_123",
    smtp_host: str | None = None,
    smtp_username: str | None = None,
    smtp_password: str | None = None,
) -> SupervisorConfig:
    return SupervisorConfig(
        auth_mode="gemini_api_key",
        gemini_api_key="test-gemini-key",
        gateway=GatewayCapConfig(base_url="https://gateway.suprawall.dev/v1", daily_cap_usd=10.0),
        gcs_snapshot_bucket="paidmcp-snapshots-test",
        github_repo="paidmcp/paidmcp",
        dead_letter_email="ops@paidmcp.dev",
        resend_api_key=resend_api_key,
        smtp_host=smtp_host,
        smtp_username=smtp_username,
        smtp_password=smtp_password,
    )


def _make_payload() -> DeadLetterPayload:
    return DeadLetterPayload(
        run_id="sup-abc123",
        utc_timestamp="2026-11-29T03:00:00Z",
        reason="Verification gate failed on Attempt 2",
        breaker_tripped="DoomLoopDetectedError",
        drift_summary="[sanctions/uk_fcdo_sanctions] Missing column Name 6",
        last_gate_stderr="FAIL tests/packs/sanctions.test.ts",
        tokens_used=12500,
        model_calls=2,
    )


@respx.mock
def test_send_dead_letter_alert_via_resend_emits_full_payload() -> None:
    captured_body: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer re_test_key_123"
        captured_body.update(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"id": "email_001"})

    route = respx.post(RESEND_EMAILS_URL).mock(side_effect=handler)
    send_dead_letter_alert(_make_config(), _make_payload())

    assert route.call_count == 1
    assert captured_body["to"] == ["ops@paidmcp.dev"]
    assert "sup-abc123" in captured_body["subject"]
    assert "DoomLoopDetectedError" in captured_body["text"]
    assert "FAIL tests/packs/sanctions.test.ts" in captured_body["text"]
    assert "Tokens Used: 12500" in captured_body["text"]


@respx.mock
def test_send_dead_letter_alert_halts_fatally_on_401_without_retries() -> None:
    route = respx.post(RESEND_EMAILS_URL).mock(
        return_value=httpx.Response(401, text="invalid api key")
    )
    with pytest.raises(FatalHttpStatusError, match="401"):
        send_dead_letter_alert(_make_config(), _make_payload())
    assert route.call_count == 1


@respx.mock
def test_send_dead_letter_alert_raises_delivery_error_on_500() -> None:
    route = respx.post(RESEND_EMAILS_URL).mock(
        return_value=httpx.Response(500, text="internal server error")
    )
    with pytest.raises(DeadLetterDeliveryError, match="HTTP 500"):
        send_dead_letter_alert(_make_config(), _make_payload())
    assert route.call_count == 1


def test_send_dead_letter_alert_smtp_fallback_and_failure() -> None:
    events: list[str] = []

    class FakeSmtp:
        def __init__(self, host: str, port: int, timeout: float) -> None:
            events.append(f"connect:{host}:{port}")

        def __enter__(self) -> FakeSmtp:
            return self

        def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
            events.append("close")

        def starttls(self) -> None:
            events.append("starttls")

        def login(self, user: str, password: str) -> None:
            events.append(f"login:{user}")

        def send_message(self, msg: Any) -> None:
            events.append(f"send:{msg['To']}")

    cfg = _make_config(
        resend_api_key=None,
        smtp_host="smtp.example.com",
        smtp_username="alerts",
        smtp_password="secret",
    )
    send_dead_letter_alert(cfg, _make_payload(), smtp_factory=FakeSmtp)
    assert events == [
        "connect:smtp.example.com:587",
        "starttls",
        "login:alerts",
        "send:ops@paidmcp.dev",
        "close",
    ]

    class BrokenSmtp(FakeSmtp):
        def send_message(self, msg: Any) -> None:
            raise OSError("connection reset")

    with pytest.raises(DeadLetterDeliveryError, match="SMTP dead-letter delivery failed"):
        send_dead_letter_alert(cfg, _make_payload(), smtp_factory=BrokenSmtp)


def test_send_dead_letter_alert_fails_loudly_when_no_transport_configured() -> None:
    cfg = _make_config(resend_api_key=None, smtp_host=None)
    with pytest.raises(DeadLetterDeliveryError, match="No dead-letter transport configured"):
        send_dead_letter_alert(cfg, _make_payload())


def test_send_dead_letter_alert_smtp_enforces_verified_starttls_without_auth() -> None:
    import smtplib
    import ssl

    events: list[str] = []
    captured_contexts: list[ssl.SSLContext | None] = []

    class VerifyingSmtp:
        def __init__(self, host: str, port: int, timeout: float) -> None:
            events.append(f"connect:{host}:{port}")

        def __enter__(self) -> VerifyingSmtp:
            return self

        def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
            events.append("close")

        def starttls(self, *, context: ssl.SSLContext | None = None) -> None:
            events.append("starttls")
            captured_contexts.append(context)

        def login(self, user: str, password: str) -> None:
            events.append(f"login:{user}")

        def send_message(self, msg: Any) -> None:
            events.append(f"send:{msg['To']}")

    cfg = _make_config(
        resend_api_key=None,
        smtp_host="smtp.example.com",
        smtp_username=None,
        smtp_password=None,
    )
    send_dead_letter_alert(cfg, _make_payload(), smtp_factory=VerifyingSmtp)
    assert events == [
        "connect:smtp.example.com:587",
        "starttls",
        "send:ops@paidmcp.dev",
        "close",
    ]
    assert len(captured_contexts) == 1
    ctx = captured_contexts[0]
    assert isinstance(ctx, ssl.SSLContext)
    assert ctx.verify_mode == ssl.CERT_REQUIRED
    assert ctx.check_hostname is True

    cleartext_attempted = False

    class NoStarttlsSmtp(VerifyingSmtp):
        def starttls(self, *, context: ssl.SSLContext | None = None) -> None:
            raise smtplib.SMTPNotSupportedError("STARTTLS extension not supported")

        def send_message(self, msg: Any) -> None:
            nonlocal cleartext_attempted
            cleartext_attempted = True

    with pytest.raises(DeadLetterDeliveryError, match="SMTP dead-letter delivery failed"):
        send_dead_letter_alert(cfg, _make_payload(), smtp_factory=NoStarttlsSmtp)
    assert cleartext_attempted is False


@respx.mock
def test_send_dead_letter_alert_scrubs_configured_secrets_in_resend_and_smtp() -> None:
    cfg_resend = SupervisorConfig(
        auth_mode="gemini_api_key",
        gemini_api_key="gem_live_secret_AAA",
        gateway=GatewayCapConfig(base_url="https://gateway.suprawall.dev/v1", daily_cap_usd=10.0),
        gcs_snapshot_bucket="paidmcp-snapshots-test",
        github_repo="paidmcp/paidmcp",
        github_token="ghp_live_secret_BBB",
        dead_letter_email="ops@paidmcp.dev",
        resend_api_key="re_live_secret_CCC",
        smtp_host=None,
        smtp_password="smtp_live_secret_DDD",
    )
    leaky_payload = DeadLetterPayload(
        run_id="sup-leak1",
        utc_timestamp="2026-11-29T03:00:00Z",
        reason="Crash leaking gem_live_secret_AAA",
        breaker_tripped="RuntimeError",
        drift_summary="Token ghp_live_secret_BBB in summary",
        last_gate_stderr="Key re_live_secret_CCC and pass smtp_live_secret_DDD",
        tokens_used=100,
        model_calls=1,
    )

    captured_resend: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_resend.update(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"id": "email_002"})

    respx.post(RESEND_EMAILS_URL).mock(side_effect=handler)
    send_dead_letter_alert(cfg_resend, leaky_payload)

    combined_resend = captured_resend["subject"] + "\n" + captured_resend["text"]
    for secret in ("gem_live_secret_AAA", "ghp_live_secret_BBB", "re_live_secret_CCC", "smtp_live_secret_DDD"):
        assert secret not in combined_resend
    assert "[REDACTED]" in combined_resend

    sent_messages: list[Any] = []

    class CapturingSmtp:
        def __init__(self, host: str, port: int, timeout: float) -> None:
            pass

        def __enter__(self) -> CapturingSmtp:
            return self

        def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
            pass

        def starttls(self, *, context: Any = None) -> None:
            pass

        def login(self, user: str, password: str) -> None:
            pass

        def send_message(self, msg: Any) -> None:
            sent_messages.append(msg)

    cfg_smtp = cfg_resend.model_copy(
        update={
            "resend_api_key": None,
            "smtp_host": "smtp.example.com",
            "smtp_username": "alerts",
        }
    )
    send_dead_letter_alert(cfg_smtp, leaky_payload, smtp_factory=CapturingSmtp)
    assert len(sent_messages) == 1
    combined_smtp = str(sent_messages[0]["Subject"]) + "\n" + sent_messages[0].get_content()
    for secret in ("gem_live_secret_AAA", "ghp_live_secret_BBB", "smtp_live_secret_DDD"):
        assert secret not in combined_smtp
    assert "[REDACTED]" in combined_smtp
