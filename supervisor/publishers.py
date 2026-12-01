from __future__ import annotations

import hashlib
import inspect
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel

from .circuit_breakers import validate_http_client_policy


def _compute_file_sha256(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


class PublishedSnapshotReceipt(BaseModel, frozen=True):
    bucket: str
    dated_sqlite_uri: str
    latest_sqlite_uri: str
    manifest_uri: str
    sqlite_sha256: str


class PullRequestReceipt(BaseModel, frozen=True):
    number: int
    html_url: str
    branch: str


class GcsSnapshotPublisher:
    def __init__(self, bucket_name: str, *, storage_client: Any | None = None) -> None:
        cleaned = bucket_name.strip()
        if not cleaned:
            raise ValueError("bucket_name must not be empty.")
        self.bucket_name = cleaned
        self._storage_client = storage_client

    def _get_client(self) -> Any:
        if self._storage_client is None:
            from google.cloud import storage

            self._storage_client = storage.Client()
        return self._storage_client

    def read_active_manifest(self) -> dict[str, Any] | None:
        validate_http_client_policy(0)
        bucket = self._get_client().bucket(self.bucket_name)
        blob = bucket.blob("snapshots/snapshot_manifest.json")
        if not blob.exists(retry=None):
            return None
        return json.loads(blob.download_as_text(encoding="utf-8", retry=None))

    def publish_snapshot(
        self,
        sqlite_path: Path,
        manifest_path: Path,
        *,
        date_stamp: str | None = None,
    ) -> PublishedSnapshotReceipt:
        validate_http_client_policy(0)
        if not sqlite_path.exists():
            raise FileNotFoundError(f"Candidate SQLite snapshot missing: {sqlite_path}")
        if not manifest_path.exists():
            raise FileNotFoundError(f"Candidate snapshot manifest missing: {manifest_path}")

        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        sqlite_sha256 = str(manifest.get("sqliteSha256", "")).strip()
        if len(sqlite_sha256) != 64:
            raise ValueError(f"Invalid sqliteSha256 in snapshot manifest: {sqlite_sha256!r}")
        actual_sha256 = _compute_file_sha256(sqlite_path)
        if actual_sha256 != sqlite_sha256.lower():
            raise ValueError(
                f"Candidate SQLite SHA-256 mismatch before publish: "
                f"manifest={sqlite_sha256} actual={actual_sha256}"
            )

        stamp = (
            date_stamp
            or f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}_{actual_sha256[:8]}"
        )
        dated_object = f"snapshots/paidmcp_{stamp}.sqlite"
        latest_object = "snapshots/paidmcp_latest.sqlite"
        manifest_object = "snapshots/snapshot_manifest.json"

        bucket = self._get_client().bucket(self.bucket_name)
        dated_blob = bucket.blob(dated_object)
        dated_kwargs: dict[str, Any] = {
            "content_type": "application/x-sqlite3",
            "retry": None,
        }
        upload_sig = inspect.signature(dated_blob.upload_from_filename)
        if "if_generation_match" in upload_sig.parameters or any(
            param.kind == inspect.Parameter.VAR_KEYWORD
            for param in upload_sig.parameters.values()
        ):
            dated_kwargs["if_generation_match"] = 0
        dated_blob.upload_from_filename(str(sqlite_path), **dated_kwargs)
        bucket.blob(latest_object).upload_from_filename(
            str(sqlite_path),
            content_type="application/x-sqlite3",
            retry=None,
        )
        bucket.blob(manifest_object).upload_from_filename(
            str(manifest_path),
            content_type="application/json",
            retry=None,
        )

        return PublishedSnapshotReceipt(
            bucket=self.bucket_name,
            dated_sqlite_uri=f"gs://{self.bucket_name}/{dated_object}",
            latest_sqlite_uri=f"gs://{self.bucket_name}/{latest_object}",
            manifest_uri=f"gs://{self.bucket_name}/{manifest_object}",
            sqlite_sha256=sqlite_sha256,
        )


class GitHubPrPublisher:
    def __init__(
        self,
        repo: str,
        token: str | None,
        *,
        http_client: httpx.Client | None = None,
        api_base_url: str = "https://api.github.com",
    ) -> None:
        cleaned_repo = repo.strip()
        if "/" not in cleaned_repo:
            raise ValueError(f"Invalid GitHub repo slug: {repo!r}")
        self.repo = cleaned_repo
        self.token = (token or "").strip() or None
        self._http_client = http_client
        self.api_base_url = api_base_url.rstrip("/")

    def open_drift_pr(
        self,
        *,
        branch: str,
        title: str,
        body: str,
        base: str = "main",
    ) -> PullRequestReceipt:
        validate_http_client_policy(0)
        if not self.token:
            raise ValueError("GITHUB_TOKEN is required to open a drift repair pull request.")

        owns_client = self._http_client is None
        client = (
            self._http_client
            if self._http_client is not None
            else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=30.0)
        )
        url = f"{self.api_base_url}/repos/{self.repo}/pulls"
        try:
            resp = client.post(
                url,
                headers={
                    "Authorization": f"Bearer {self.token}",
                    "Accept": "application/vnd.github+json",
                    "X-GitHub-Api-Version": "2022-11-28",
                },
                json={
                    "title": title,
                    "head": branch,
                    "base": base,
                    "body": body,
                },
            )
            validate_http_client_policy(0, resp.status_code)
            if resp.status_code < 200 or resp.status_code >= 300:
                raise RuntimeError(
                    f"GitHub PR creation failed ({resp.status_code}): {resp.text[:240]}"
                )
            data = resp.json()
        finally:
            if owns_client:
                client.close()

        return PullRequestReceipt(
            number=int(data["number"]),
            html_url=str(data["html_url"]),
            branch=branch,
        )
