from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from enum import Enum
from typing import Literal

from pydantic import BaseModel, Field, model_validator

SocialChannel = Literal["x", "linkedin", "bluesky"]
TriggerKind = Literal["regulatory_diff", "launch", "manual"]

CHANNEL_MAX_CHARS: dict[SocialChannel, int] = {
    "x": 280,
    "linkedin": 3000,
    "bluesky": 300,
}

MAX_THREAD_SEGMENTS = 10


class PostStatus(str, Enum):
    DRAFT = "DRAFT"
    APPROVED = "APPROVED"
    PUBLISHED = "PUBLISHED"
    REJECTED = "REJECTED"
    FAILED = "FAILED"


class SocialApprovalGateError(RuntimeError):
    """Raised when attempting to publish a post without explicit human approval."""


class SocialAlreadyPublishedError(RuntimeError):
    """Raised when attempting to publish a post that is already PUBLISHED."""


class SocialStateTransitionError(RuntimeError):
    """Raised on an illegal PostStatus transition."""


class SocialNotFoundError(KeyError):
    """Raised when a post_id does not exist in the social post store."""


class SocialPublishError(RuntimeError):
    """Raised when a social platform API rejects or fails a publish request."""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def deterministic_post_id(dedupe_key: str) -> str:
    digest = hashlib.sha256(dedupe_key.encode("utf-8")).hexdigest()[:20]
    return f"post_{digest}"


class SocialPost(BaseModel, frozen=True):
    post_id: str = Field(min_length=1, max_length=128)
    channel: SocialChannel
    segments: tuple[str, ...] = Field(min_length=1, max_length=MAX_THREAD_SEGMENTS)
    status: PostStatus = PostStatus.DRAFT
    trigger_kind: TriggerKind = "manual"
    dedupe_key: str | None = None
    source_snapshot_sha256: str | None = None
    created_at_utc: str
    updated_at_utc: str
    approved_by: str | None = None
    approved_at_utc: str | None = None
    rejected_reason: str | None = None
    published_at_utc: str | None = None
    external_post_ids: tuple[str, ...] = ()
    external_urls: tuple[str, ...] = ()
    last_error: str | None = None

    @model_validator(mode="after")
    def _validate_segments_and_limits(self) -> SocialPost:
        if self.channel == "linkedin" and len(self.segments) > 1:
            raise ValueError("LinkedIn posts must contain a single commentary segment.")
        max_len = CHANNEL_MAX_CHARS[self.channel]
        for idx, segment in enumerate(self.segments):
            if not segment.strip():
                raise ValueError(f"Segment {idx + 1} for channel '{self.channel}' must not be empty.")
            if len(segment) > max_len:
                raise ValueError(
                    f"Segment {idx + 1} for channel '{self.channel}' exceeds maximum length "
                    f"{max_len} characters (got {len(segment)})."
                )
        return self
