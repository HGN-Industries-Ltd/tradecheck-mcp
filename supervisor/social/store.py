from __future__ import annotations

import shutil
import subprocess
from collections.abc import Callable
from typing import Any, Protocol

import google.auth
import google.auth.transport.requests
import httpx

from ..circuit_breakers import validate_http_client_policy
from .models import (
    PostStatus,
    SocialApprovalGateError,
    SocialChannel,
    SocialNotFoundError,
    SocialPost,
    SocialStateTransitionError,
    deterministic_post_id,
    utc_now_iso,
)

FIRESTORE_API_BASE = "https://firestore.googleapis.com/v1"
DEFAULT_SOCIAL_COLLECTION = "social_posts"


class SocialPostStore(Protocol):
    def create_draft(self, post: SocialPost) -> tuple[SocialPost, bool]: ...
    def get(self, post_id: str) -> SocialPost: ...
    def list_posts(
        self,
        *,
        status: PostStatus | None = None,
        channel: SocialChannel | None = None,
    ) -> tuple[SocialPost, ...]: ...
    def approve(
        self,
        post_id: str,
        approver: str,
        *,
        now_utc: str | None = None,
    ) -> SocialPost: ...
    def reject(
        self,
        post_id: str,
        reason: str,
        *,
        now_utc: str | None = None,
    ) -> SocialPost: ...
    def mark_published(
        self,
        post_id: str,
        *,
        external_post_ids: tuple[str, ...],
        external_urls: tuple[str, ...],
        now_utc: str | None = None,
    ) -> SocialPost: ...
    def mark_failed(
        self,
        post_id: str,
        error_message: str,
        *,
        now_utc: str | None = None,
    ) -> SocialPost: ...


def _transition_approve(post: SocialPost, approver: str, now_utc: str) -> SocialPost:
    cleaned = approver.strip()
    if not cleaned:
        raise ValueError("approver must be a non-empty string.")
    if post.status not in {PostStatus.DRAFT, PostStatus.FAILED}:
        raise SocialStateTransitionError(
            f"Cannot approve post '{post.post_id}' from status '{post.status.value}'."
        )
    return post.model_copy(
        update={
            "status": PostStatus.APPROVED,
            "approved_by": cleaned,
            "approved_at_utc": now_utc,
            "updated_at_utc": now_utc,
            "last_error": None,
        }
    )


def _transition_reject(post: SocialPost, reason: str, now_utc: str) -> SocialPost:
    cleaned = reason.strip()
    if not cleaned:
        raise ValueError("rejection reason must be a non-empty string.")
    if post.status not in {PostStatus.DRAFT, PostStatus.APPROVED, PostStatus.FAILED}:
        raise SocialStateTransitionError(
            f"Cannot reject post '{post.post_id}' from status '{post.status.value}'."
        )
    return post.model_copy(
        update={
            "status": PostStatus.REJECTED,
            "rejected_reason": cleaned,
            "updated_at_utc": now_utc,
        }
    )


def _transition_published(
    post: SocialPost,
    external_post_ids: tuple[str, ...],
    external_urls: tuple[str, ...],
    now_utc: str,
) -> SocialPost:
    if post.status != PostStatus.APPROVED or not post.approved_by or not post.approved_at_utc:
        raise SocialApprovalGateError(
            f"Refusing to mark post '{post.post_id}' PUBLISHED without APPROVED status and approver metadata."
        )
    return post.model_copy(
        update={
            "status": PostStatus.PUBLISHED,
            "published_at_utc": now_utc,
            "updated_at_utc": now_utc,
            "external_post_ids": tuple(external_post_ids),
            "external_urls": tuple(external_urls),
            "last_error": None,
        }
    )


def _transition_failed(post: SocialPost, error_message: str, now_utc: str) -> SocialPost:
    return post.model_copy(
        update={
            "status": PostStatus.FAILED,
            "last_error": error_message[:500],
            "updated_at_utc": now_utc,
        }
    )


class InMemorySocialStore:
    def __init__(self) -> None:
        self._posts: dict[str, SocialPost] = {}
        self._dedupe_index: dict[str, str] = {}

    def create_draft(self, post: SocialPost) -> tuple[SocialPost, bool]:
        if post.dedupe_key is not None and post.dedupe_key in self._dedupe_index:
            existing_id = self._dedupe_index[post.dedupe_key]
            return self._posts[existing_id], False
        if post.post_id in self._posts:
            return self._posts[post.post_id], False
        self._posts[post.post_id] = post
        if post.dedupe_key is not None:
            self._dedupe_index[post.dedupe_key] = post.post_id
        return post, True

    def get(self, post_id: str) -> SocialPost:
        if post_id not in self._posts:
            raise SocialNotFoundError(f"Social post '{post_id}' not found.")
        return self._posts[post_id]

    def list_posts(
        self,
        *,
        status: PostStatus | None = None,
        channel: SocialChannel | None = None,
    ) -> tuple[SocialPost, ...]:
        items = [
            post
            for post in self._posts.values()
            if (status is None or post.status == status)
            and (channel is None or post.channel == channel)
        ]
        items.sort(key=lambda item: (item.created_at_utc, item.post_id), reverse=True)
        return tuple(items)

    def approve(
        self,
        post_id: str,
        approver: str,
        *,
        now_utc: str | None = None,
    ) -> SocialPost:
        updated = _transition_approve(self.get(post_id), approver, now_utc or utc_now_iso())
        self._posts[post_id] = updated
        return updated

    def reject(
        self,
        post_id: str,
        reason: str,
        *,
        now_utc: str | None = None,
    ) -> SocialPost:
        updated = _transition_reject(self.get(post_id), reason, now_utc or utc_now_iso())
        self._posts[post_id] = updated
        return updated

    def mark_published(
        self,
        post_id: str,
        *,
        external_post_ids: tuple[str, ...],
        external_urls: tuple[str, ...],
        now_utc: str | None = None,
    ) -> SocialPost:
        updated = _transition_published(
            self.get(post_id), external_post_ids, external_urls, now_utc or utc_now_iso()
        )
        self._posts[post_id] = updated
        return updated

    def mark_failed(
        self,
        post_id: str,
        error_message: str,
        *,
        now_utc: str | None = None,
    ) -> SocialPost:
        updated = _transition_failed(self.get(post_id), error_message, now_utc or utc_now_iso())
        self._posts[post_id] = updated
        return updated


def default_gcp_access_token() -> str:
    try:
        credentials, _ = google.auth.default(
            scopes=["https://www.googleapis.com/auth/datastore"]
        )
        request = google.auth.transport.requests.Request()
        credentials.refresh(request)
        if credentials.token:
            return str(credentials.token)
    except Exception:
        # Local Windows/macOS developer workstations often authenticate via gcloud CLI without ADC JSON.
        pass

    gcloud_bin = shutil.which("gcloud.cmd") or shutil.which("gcloud")
    if not gcloud_bin:
        raise RuntimeError(
            "Unable to obtain Google Cloud Firestore access token via ADC or gcloud CLI."
        )
    res = subprocess.run(
        [gcloud_bin, "auth", "print-access-token"],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    if res.returncode != 0 or not res.stdout.strip():
        raise RuntimeError(
            f"Failed to acquire GCP access token via gcloud CLI: {res.stderr.strip()}"
        )
    return res.stdout.strip()


def _encode_fs_str(value: str | None) -> dict[str, Any]:
    if value is None:
        return {"nullValue": None}
    return {"stringValue": value}


def _encode_fs_str_array(values: tuple[str, ...]) -> dict[str, Any]:
    return {"arrayValue": {"values": [{"stringValue": item} for item in values]}}


def _post_to_firestore_fields(post: SocialPost) -> dict[str, Any]:
    return {
        "fields": {
            "post_id": _encode_fs_str(post.post_id),
            "channel": _encode_fs_str(post.channel),
            "segments": _encode_fs_str_array(post.segments),
            "status": _encode_fs_str(post.status.value),
            "trigger_kind": _encode_fs_str(post.trigger_kind),
            "dedupe_key": _encode_fs_str(post.dedupe_key),
            "source_snapshot_sha256": _encode_fs_str(post.source_snapshot_sha256),
            "created_at_utc": _encode_fs_str(post.created_at_utc),
            "updated_at_utc": _encode_fs_str(post.updated_at_utc),
            "approved_by": _encode_fs_str(post.approved_by),
            "approved_at_utc": _encode_fs_str(post.approved_at_utc),
            "rejected_reason": _encode_fs_str(post.rejected_reason),
            "published_at_utc": _encode_fs_str(post.published_at_utc),
            "external_post_ids": _encode_fs_str_array(post.external_post_ids),
            "external_urls": _encode_fs_str_array(post.external_urls),
            "last_error": _encode_fs_str(post.last_error),
        }
    }


def _decode_fs_str(fields: dict[str, Any], key: str) -> str | None:
    raw = fields.get(key)
    if not isinstance(raw, dict) or "nullValue" in raw:
        return None
    val = raw.get("stringValue")
    return str(val) if val is not None else None


def _decode_fs_str_array(fields: dict[str, Any], key: str) -> tuple[str, ...]:
    raw = fields.get(key)
    if not isinstance(raw, dict):
        return ()
    arr = raw.get("arrayValue")
    if not isinstance(arr, dict):
        return ()
    values = arr.get("values")
    if not isinstance(values, list):
        return ()
    return tuple(str(item["stringValue"]) for item in values if isinstance(item, dict) and "stringValue" in item)


def _firestore_doc_to_post(doc: dict[str, Any]) -> SocialPost:
    fields = doc.get("fields")
    if not isinstance(fields, dict):
        raise ValueError("Malformed Firestore social_posts document: missing 'fields'.")
    return SocialPost(
        post_id=_decode_fs_str(fields, "post_id") or "",
        channel=_decode_fs_str(fields, "channel") or "x",  # type: ignore[arg-type]
        segments=_decode_fs_str_array(fields, "segments"),
        status=PostStatus(_decode_fs_str(fields, "status") or "DRAFT"),
        trigger_kind=_decode_fs_str(fields, "trigger_kind") or "manual",  # type: ignore[arg-type]
        dedupe_key=_decode_fs_str(fields, "dedupe_key"),
        source_snapshot_sha256=_decode_fs_str(fields, "source_snapshot_sha256"),
        created_at_utc=_decode_fs_str(fields, "created_at_utc") or "",
        updated_at_utc=_decode_fs_str(fields, "updated_at_utc") or "",
        approved_by=_decode_fs_str(fields, "approved_by"),
        approved_at_utc=_decode_fs_str(fields, "approved_at_utc"),
        rejected_reason=_decode_fs_str(fields, "rejected_reason"),
        published_at_utc=_decode_fs_str(fields, "published_at_utc"),
        external_post_ids=_decode_fs_str_array(fields, "external_post_ids"),
        external_urls=_decode_fs_str_array(fields, "external_urls"),
        last_error=_decode_fs_str(fields, "last_error"),
    )


class FirestoreSocialStore:
    def __init__(
        self,
        *,
        project_id: str,
        collection_name: str = DEFAULT_SOCIAL_COLLECTION,
        token_provider: Callable[[], str] | None = None,
        http_client: httpx.Client | None = None,
    ) -> None:
        cleaned = project_id.strip()
        if not cleaned:
            raise ValueError("FirestoreSocialStore requires a non-empty project_id.")
        self._project_id = cleaned
        self._collection = collection_name.strip() or DEFAULT_SOCIAL_COLLECTION
        self._base_url = (
            f"{FIRESTORE_API_BASE}/projects/{self._project_id}"
            f"/databases/(default)/documents/{self._collection}"
        )
        self._token_provider = token_provider or default_gcp_access_token
        self._http_client = http_client

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self._token_provider()}",
            "Content-Type": "application/json",
        }

    def _request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        owns_client = self._http_client is None
        client = (
            self._http_client
            if self._http_client is not None
            else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=15.0)
        )
        try:
            resp = client.request(method, url, headers=self._headers(), **kwargs)
            validate_http_client_policy(0, resp.status_code)
            return resp
        finally:
            if owns_client:
                client.close()

    def create_draft(self, post: SocialPost) -> tuple[SocialPost, bool]:
        target_post = post
        if post.dedupe_key is not None:
            stable_id = deterministic_post_id(post.dedupe_key)
            if post.post_id != stable_id:
                target_post = post.model_copy(update={"post_id": stable_id})

        resp = self._request(
            "POST",
            self._base_url,
            params={"documentId": target_post.post_id},
            json=_post_to_firestore_fields(target_post),
        )
        if resp.status_code == 409:
            return self.get(target_post.post_id), False
        if resp.status_code < 200 or resp.status_code >= 300:
            raise RuntimeError(
                f"Firestore create_draft failed with HTTP {resp.status_code}: {resp.text[:240]}"
            )
        return _firestore_doc_to_post(resp.json()), True

    def get(self, post_id: str) -> SocialPost:
        resp = self._request("GET", f"{self._base_url}/{post_id}")
        if resp.status_code == 404:
            raise SocialNotFoundError(f"Social post '{post_id}' not found.")
        if resp.status_code < 200 or resp.status_code >= 300:
            raise RuntimeError(
                f"Firestore get failed with HTTP {resp.status_code}: {resp.text[:240]}"
            )
        return _firestore_doc_to_post(resp.json())

    def list_posts(
        self,
        *,
        status: PostStatus | None = None,
        channel: SocialChannel | None = None,
    ) -> tuple[SocialPost, ...]:
        resp = self._request("GET", self._base_url, params={"pageSize": 200})
        if resp.status_code < 200 or resp.status_code >= 300:
            raise RuntimeError(
                f"Firestore list_posts failed with HTTP {resp.status_code}: {resp.text[:240]}"
            )
        docs = resp.json().get("documents", [])
        posts = [_firestore_doc_to_post(doc) for doc in docs if isinstance(doc, dict)]
        filtered = [
            post
            for post in posts
            if (status is None or post.status == status)
            and (channel is None or post.channel == channel)
        ]
        filtered.sort(key=lambda item: (item.created_at_utc, item.post_id), reverse=True)
        return tuple(filtered)

    def _put(self, post: SocialPost) -> SocialPost:
        resp = self._request(
            "PATCH",
            f"{self._base_url}/{post.post_id}",
            json=_post_to_firestore_fields(post),
        )
        if resp.status_code < 200 or resp.status_code >= 300:
            raise RuntimeError(
                f"Firestore update failed with HTTP {resp.status_code}: {resp.text[:240]}"
            )
        return _firestore_doc_to_post(resp.json())

    def approve(
        self,
        post_id: str,
        approver: str,
        *,
        now_utc: str | None = None,
    ) -> SocialPost:
        updated = _transition_approve(self.get(post_id), approver, now_utc or utc_now_iso())
        return self._put(updated)

    def reject(
        self,
        post_id: str,
        reason: str,
        *,
        now_utc: str | None = None,
    ) -> SocialPost:
        updated = _transition_reject(self.get(post_id), reason, now_utc or utc_now_iso())
        return self._put(updated)

    def mark_published(
        self,
        post_id: str,
        *,
        external_post_ids: tuple[str, ...],
        external_urls: tuple[str, ...],
        now_utc: str | None = None,
    ) -> SocialPost:
        updated = _transition_published(
            self.get(post_id), external_post_ids, external_urls, now_utc or utc_now_iso()
        )
        return self._put(updated)

    def mark_failed(
        self,
        post_id: str,
        error_message: str,
        *,
        now_utc: str | None = None,
    ) -> SocialPost:
        updated = _transition_failed(self.get(post_id), error_message, now_utc or utc_now_iso())
        return self._put(updated)
