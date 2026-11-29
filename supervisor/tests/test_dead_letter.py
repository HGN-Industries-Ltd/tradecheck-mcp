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
