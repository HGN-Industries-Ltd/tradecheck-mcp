from __future__ import annotations

import smtplib
from collections.abc import Callable
from email.message import EmailMessage
from typing import Any

import httpx
from pydantic import BaseModel, Field

from .circuit_breakers import validate_http_client_policy
from .config import SupervisorConfig

RESEND_EMAILS_URL = "https://api.resend.com/emails"


class DeadLetterDeliveryError(RuntimeError):
    """Raised when dead-letter alerting cannot be delivered via Resend or SMTP."""


class DeadLetterPayload(BaseModel, frozen=True):
    run_id: str
    utc_timestamp: str
    reason: str
    breaker_tripped: str | None = None
    drift_summary: str = ""
    last_gate_stderr: str = ""
    tokens_used: int = Field(default=0, ge=0)
    model_calls: int = Field(default=0, ge=0)


def _format_alert_body(payload: DeadLetterPayload) -> str:
    return (
        f"PaidMCP Plane 2 Supervisor Dead-Letter Alert\n"
        f"Run ID: {payload.run_id}\n"
        f"UTC Timestamp: {payload.utc_timestamp}\n"
        f"Reason: {payload.reason}\n"
        f"Breaker Tripped: {payload.breaker_tripped or 'None'}\n"
        f"Model Calls: {payload.model_calls}\n"
        f"Tokens Used: {payload.tokens_used}\n\n"
        f"Drift Summary:\n{payload.drift_summary or '(none)'}\n\n"
        f"Last Verification Gate STDERR:\n{payload.last_gate_stderr or '(none)'}\n"
    )


def send_dead_letter_alert(
    config: SupervisorConfig,
    payload: DeadLetterPayload,
    *,
    http_client: httpx.Client | None = None,
    smtp_factory: Callable[[str, int, float], Any] | None = None,
) -> None:
    validate_http_client_policy(config.http_max_retries)
    subject = f"[PaidMCP Plane 2] Supervisor Halt ({payload.breaker_tripped or 'FAILURE'}) — {payload.run_id}"
    body = _format_alert_body(payload)

    if config.resend_api_key:
        owns_client = http_client is None
        client = (
            http_client
            if http_client is not None
            else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=15.0)
        )
        try:
            resp = client.post(
                RESEND_EMAILS_URL,
                headers={
                    "Authorization": f"Bearer {config.resend_api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "from": config.dead_letter_from_email,
                    "to": [config.dead_letter_email],
                    "subject": subject,
                    "text": body,
                },
            )
            validate_http_client_policy(0, resp.status_code)
            if resp.status_code < 200 or resp.status_code >= 300:
                raise DeadLetterDeliveryError(
                    f"Resend API returned HTTP {resp.status_code}: {resp.text[:240]}"
                )
        finally:
            if owns_client:
                client.close()
        return

    if config.smtp_host:
        msg = EmailMessage()
        msg["From"] = config.dead_letter_from_email
        msg["To"] = config.dead_letter_email
        msg["Subject"] = subject
        msg.set_content(body)

        factory = smtp_factory or (
            lambda host, port, timeout: smtplib.SMTP(host, port, timeout=timeout)
        )
        try:
            with factory(config.smtp_host, config.smtp_port, 15.0) as smtp:
                if config.smtp_username and config.smtp_password:
                    smtp.starttls()
                    smtp.login(config.smtp_username, config.smtp_password)
                smtp.send_message(msg)
        except Exception as exc:
            raise DeadLetterDeliveryError(
                f"SMTP dead-letter delivery failed via {config.smtp_host}:{config.smtp_port}: {exc}"
            ) from exc
        return

    raise DeadLetterDeliveryError(
        "No dead-letter transport configured; set RESEND_API_KEY or SMTP_HOST."
    )
