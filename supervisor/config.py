from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from .circuit_breakers import (
    BudgetLimits,
    GatewayCapConfig,
    validate_http_client_policy,
)

_GITHUB_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_TRUTHY_VALUES = frozenset({"1", "true", "yes", "on"})


def _is_truthy(raw: str | None) -> bool:
    return (raw or "").strip().lower() in _TRUTHY_VALUES


class SupervisorConfig(BaseModel, frozen=True):
    auth_mode: Literal["gemini_api_key", "vertex_ai"]
    gemini_api_key: str | None = None
    google_cloud_project: str | None = None
    google_cloud_location: str = "europe-west2"
    model_name: str = "gemini-4-hydrogen"
    thinking_effort: Literal["low", "minimal"] = "low"
    http_max_retries: Literal[0] = 0
    gateway: GatewayCapConfig
    budget: BudgetLimits = Field(
        default_factory=lambda: BudgetLimits(max_model_calls=20, max_total_tokens=200_000)
    )
    gcs_snapshot_bucket: str
    github_repo: str
    github_token: str | None = None
    dead_letter_email: str
    dead_letter_from_email: str = "supervisor@paidmcp.dev"
    resend_api_key: str | None = None
    smtp_host: str | None = None
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_username: str | None = None
    smtp_password: str | None = None
    social_auto_draft_enabled: bool = False
    snapshot_signing_private_key_pem: str | None = None
    snapshot_signing_key_id: str | None = None

    @field_validator("http_max_retries", mode="before")
    @classmethod
    def _enforce_zero_retries(cls, value: int) -> int:
        parsed = int(value)
        validate_http_client_policy(parsed)
        return parsed

    @field_validator("model_name", "gcs_snapshot_bucket", "google_cloud_location")
    @classmethod
    def _validate_non_empty(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Configuration string field must not be empty.")
        return cleaned

    @field_validator("github_repo")
    @classmethod
    def _validate_github_repo(cls, value: str) -> str:
        cleaned = value.strip()
        if not _GITHUB_REPO_RE.match(cleaned):
            raise ValueError("github_repo must match 'owner/repo' format.")
        return cleaned

    @field_validator("dead_letter_email", "dead_letter_from_email")
    @classmethod
    def _validate_email(cls, value: str) -> str:
        cleaned = value.strip()
        if not _EMAIL_RE.match(cleaned):
            raise ValueError(f"Invalid email address: {value!r}")
        return cleaned

    @model_validator(mode="after")
    def _validate_billed_auth_invariants(self) -> SupervisorConfig:
        if self.auth_mode == "gemini_api_key":
            if not self.gemini_api_key or not self.gemini_api_key.strip():
                raise ValueError("GEMINI_API_KEY is required when auth_mode='gemini_api_key'.")
        elif self.auth_mode == "vertex_ai":
            if not self.google_cloud_project or not self.google_cloud_project.strip():
                raise ValueError(
                    "GOOGLE_CLOUD_PROJECT is required when auth_mode='vertex_ai'."
                )
        return self


def load_supervisor_config(env: Mapping[str, str]) -> SupervisorConfig:
    if _is_truthy(env.get("AGY_CONSUMER_LOGIN")) or _is_truthy(env.get("USE_CONSUMER_AGY_LOGIN")):
        raise ValueError(
            "Consumer agy login wrapping is strictly forbidden in Plane 2; "
            "configure billed GEMINI_API_KEY or GOOGLE_GENAI_USE_VERTEXAI=true."
        )

    use_vertex = _is_truthy(env.get("GOOGLE_GENAI_USE_VERTEXAI"))
    gemini_api_key = (env.get("GEMINI_API_KEY") or "").strip() or None
    google_cloud_project = (env.get("GOOGLE_CLOUD_PROJECT") or "").strip() or None

    if use_vertex:
        auth_mode: Literal["gemini_api_key", "vertex_ai"] = "vertex_ai"
    elif gemini_api_key is not None:
        auth_mode = "gemini_api_key"
    else:
        raise ValueError(
            "Plane 2 supervisor requires billed GEMINI_API_KEY or GOOGLE_GENAI_USE_VERTEXAI=true; "
            "zero consumer login fallback is allowed."
        )

    raw_retries = int((env.get("HTTP_MAX_RETRIES") or "0").strip())
    validate_http_client_policy(raw_retries)

    gateway = GatewayCapConfig(
        base_url=(env.get("AI_GATEWAY_BASE_URL") or "").strip(),
        daily_cap_usd=float((env.get("AI_GATEWAY_DAILY_CAP_USD") or "10.0").strip()),
    )
    budget = BudgetLimits(
        max_model_calls=int((env.get("BUDGET_MAX_MODEL_CALLS") or "20").strip()),
        max_total_tokens=int((env.get("BUDGET_MAX_TOTAL_TOKENS") or "200000").strip()),
    )

    thinking_raw = (env.get("SUPERVISOR_THINKING_EFFORT") or "low").strip().lower()
    if thinking_raw not in {"low", "minimal"}:
        raise ValueError(
            f"SUPERVISOR_THINKING_EFFORT must be 'low' or 'minimal'; got {thinking_raw!r}."
        )
    thinking_effort: Literal["low", "minimal"] = (
        "minimal" if thinking_raw == "minimal" else "low"
    )

    raw_signing_pem = (env.get("SNAPSHOT_SIGNING_PRIVATE_KEY_PEM") or "").strip()
    signing_pem = raw_signing_pem.replace("\\n", "\n") if raw_signing_pem else None
    signing_key_id = (env.get("SNAPSHOT_SIGNING_KEY_ID") or "").strip() or None

    return SupervisorConfig(
        auth_mode=auth_mode,
        gemini_api_key=gemini_api_key,
        google_cloud_project=google_cloud_project,
        google_cloud_location=(env.get("GOOGLE_CLOUD_LOCATION") or "europe-west2").strip(),
        model_name=(env.get("SUPERVISOR_MODEL_NAME") or "gemini-4-hydrogen").strip(),
        thinking_effort=thinking_effort,
        http_max_retries=0,
        gateway=gateway,
        budget=budget,
        gcs_snapshot_bucket=(env.get("GCS_SNAPSHOT_BUCKET") or "").strip(),
        github_repo=(env.get("GITHUB_REPO") or "").strip(),
        github_token=(env.get("GITHUB_TOKEN") or "").strip() or None,
        dead_letter_email=(env.get("DEAD_LETTER_EMAIL") or "").strip(),
        dead_letter_from_email=(
            env.get("DEAD_LETTER_FROM_EMAIL") or "supervisor@paidmcp.dev"
        ).strip(),
        resend_api_key=(env.get("RESEND_API_KEY") or "").strip() or None,
        smtp_host=(env.get("SMTP_HOST") or "").strip() or None,
        smtp_port=int((env.get("SMTP_PORT") or "587").strip()),
        smtp_username=(env.get("SMTP_USERNAME") or "").strip() or None,
        smtp_password=(env.get("SMTP_PASSWORD") or "").strip() or None,
        social_auto_draft_enabled=_is_truthy(env.get("SOCIAL_AUTO_DRAFT_ENABLED")),
        snapshot_signing_private_key_pem=signing_pem,
        snapshot_signing_key_id=signing_key_id,
    )


def scrub_secrets(text: str, config: SupervisorConfig) -> str:
    if not text:
        return text
    secrets = sorted(
        {
            val.strip()
            for val in (
                config.gemini_api_key,
                config.github_token,
                config.resend_api_key,
                config.smtp_password,
                config.snapshot_signing_private_key_pem,
            )
            if val and val.strip()
        },
        key=len,
        reverse=True,
    )
    redacted = text
    for secret in secrets:
        redacted = redacted.replace(secret, "[REDACTED]")
    return redacted
