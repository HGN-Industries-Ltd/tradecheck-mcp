from __future__ import annotations

import hashlib
import json
import re
from typing import Any

from pydantic import BaseModel, Field, field_validator


class BudgetExceededError(RuntimeError):
    """Raised when a supervisor run hits model call or token ceilings."""


class DoomLoopDetectedError(RuntimeError):
    """Raised when normalized tool calls repeat beyond the allowed threshold."""


class ImplicitRetryConfigError(ValueError):
    """Raised when an HTTP or SDK client is configured with non-zero implicit retries."""


class FatalHttpStatusError(RuntimeError):
    """Raised immediately on non-retriable HTTP 400/401/403 status codes."""


class GatewayCapConfigError(Exception):
    """Raised when external AI gateway spend caps or URLs violate safety invariants."""


_ISO_TIMESTAMP_RE = re.compile(
    r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?",
    re.IGNORECASE,
)
_WHITESPACE_RE = re.compile(r"\s+")
_TIMESTAMP_KEYS = frozenset({"timestamp", "ts", "created_at", "updated_at", "time", "epoch"})
_FATAL_HTTP_STATUSES = frozenset({400, 401, 403})


class BudgetLimits(BaseModel, frozen=True):
    """Layer 1 IAL circuit breaker ceilings; trips halt with zero auto-restart."""

    max_model_calls: int = Field(default=20, ge=1, le=20)
    max_total_tokens: int = Field(default=200_000, ge=1, le=200_000)


class BudgetTracker:
    """Tracks model calls and token usage against immutable BudgetLimits."""

    def __init__(self, limits: BudgetLimits | None = None) -> None:
        self.limits = limits or BudgetLimits()
        self.model_calls = 0
        self.total_tokens = 0
        self.tripped = False

    def record_call(self, tokens_used: int) -> None:
        """Record one model invocation and fail fast if any ceiling is exceeded."""
        if self.tripped:
            raise BudgetExceededError("Budget breaker already tripped; auto-restart is forbidden.")
        if tokens_used < 0:
            raise ValueError("tokens_used must be non-negative.")

        next_calls = self.model_calls + 1
        next_tokens = self.total_tokens + tokens_used
        if next_calls > self.limits.max_model_calls:
            self.tripped = True
            raise BudgetExceededError(
                f"Model call ceiling exceeded: {next_calls} > {self.limits.max_model_calls}."
            )
        if next_tokens > self.limits.max_total_tokens:
            self.tripped = True
            raise BudgetExceededError(
                f"Total token ceiling exceeded: {next_tokens} > {self.limits.max_total_tokens}."
            )

        self.model_calls = next_calls
        self.total_tokens = next_tokens


def normalize_args(value: Any, *, _key_name: str | None = None) -> Any:
    """Normalize tool arguments by stripping timestamps, casing, and extra whitespace."""
    if _key_name is not None and _key_name.lower() in _TIMESTAMP_KEYS:
        return "<timestamp>"
    if isinstance(value, str):
        stripped = _ISO_TIMESTAMP_RE.sub("<timestamp>", value.strip().lower())
        return _WHITESPACE_RE.sub(" ", stripped)
    if isinstance(value, dict):
        return {
            str(k).strip().lower(): normalize_args(v, _key_name=str(k))
            for k, v in sorted(value.items(), key=lambda item: str(item[0]).strip().lower())
        }
    if isinstance(value, list | tuple):
        return [normalize_args(item) for item in value]
    return value


class NormalizedDoomLoopBreaker:
    """Layer 2 IAL circuit breaker halting on repeated normalized tool invocations."""

    def __init__(self, threshold: int = 3) -> None:
        if threshold < 2:
            raise ValueError("threshold must be at least 2.")
        self.threshold = threshold
        self._counts: dict[str, int] = {}

    def record(self, tool_name: str, args: dict[str, Any] | list[Any] | str) -> str:
        """Hash normalized tool invocation and abort on reaching threshold."""
        normalized_tool = _WHITESPACE_RE.sub(" ", tool_name.strip().lower())
        if not normalized_tool:
            raise ValueError("tool_name must not be empty.")
        payload = {"tool": normalized_tool, "args": normalize_args(args)}
        digest = hashlib.sha256(
            json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        count = self._counts.get(digest, 0) + 1
        self._counts[digest] = count
        if count >= self.threshold:
            raise DoomLoopDetectedError(
                f"Doom loop detected for tool '{normalized_tool}' ({count} identical normalized calls)."
            )
        return digest


def validate_http_client_policy(max_retries: int, status_code: int | None = None) -> None:
    """Layer 3 IAL circuit breaker enforcing zero implicit retries and fast fail on 400/401/403."""
    if max_retries != 0:
        raise ImplicitRetryConfigError(
            f"HTTP/SDK max_retries must be 0 to prevent hidden retry spend; got {max_retries}."
        )
    if status_code is not None and status_code in _FATAL_HTTP_STATUSES:
        raise FatalHttpStatusError(
            f"Halting immediately on non-retriable HTTP status {status_code}."
        )


class GatewayCapConfig(BaseModel, frozen=True):
    """Layer 4 IAL circuit breaker requiring an external AI gateway capped at <= $10/day."""

    base_url: str
    daily_cap_usd: float = Field(gt=0.0, le=10.0)

    @field_validator("base_url")
    @classmethod
    def _validate_https_url(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned.startswith("https://"):
            raise GatewayCapConfigError("AI gateway base_url must be a non-empty https:// URL.")
        return cleaned
