from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
import time
import urllib.parse
from collections.abc import Callable, Mapping
from typing import Any, Protocol

import httpx
from pydantic import BaseModel

from ..circuit_breakers import validate_http_client_policy
from .models import (
    PostStatus,
    SocialAlreadyPublishedError,
    SocialApprovalGateError,
    SocialChannel,
    SocialPost,
    SocialPublishError,
    utc_now_iso,
)
from .store import SocialPostStore, default_gcp_access_token

X_TWEETS_URL = "https://api.x.com/2/tweets"
X_OAUTH2_AUTHORIZE_URL = "https://x.com/i/oauth2/authorize"
X_OAUTH2_TOKEN_URL = "https://api.x.com/2/oauth2/token"
X_OAUTH2_DEFAULT_SCOPES: tuple[str, ...] = (
    "tweet.read",
    "tweet.write",
    "users.read",
    "offline.access",
)
DEFAULT_X_OAUTH2_REDIRECT_URI = "http://127.0.0.1:8787/callback"
SECRET_MANAGER_API_BASE = "https://secretmanager.googleapis.com/v1"
LINKEDIN_POSTS_URL = "https://api.linkedin.com/rest/posts"
DEFAULT_LINKEDIN_API_VERSION = "202601"
DEFAULT_BLUESKY_PDS_URL = "https://bsky.social"

_URL_RE = re.compile(r"https?://[^\s<>()\"']+")
_HASHTAG_RE = re.compile(r"(?<!\w)#([A-Za-z][A-Za-z0-9_]{0,63})")


class PublishReceipt(BaseModel, frozen=True):
    external_post_ids: tuple[str, ...]
    external_urls: tuple[str, ...]


class XOAuth2TokenBundle(BaseModel, frozen=True):
    access_token: str
    refresh_token: str | None = None
    token_type: str = "bearer"
    expires_in: int | None = None
    scope: str | None = None


def generate_pkce_pair() -> tuple[str, str]:
    code_verifier = secrets.token_urlsafe(64)
    digest = hashlib.sha256(code_verifier.encode("ascii")).digest()
    code_challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return code_verifier, code_challenge


def build_x_oauth2_authorize_url(
    *,
    client_id: str,
    redirect_uri: str,
    code_challenge: str,
    state: str,
    scopes: tuple[str, ...] = X_OAUTH2_DEFAULT_SCOPES,
) -> str:
    for name, val in (
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("code_challenge", code_challenge),
        ("state", state),
    ):
        if not val.strip():
            raise ValueError(f"build_x_oauth2_authorize_url requires non-empty '{name}'.")
    if not scopes:
        raise ValueError("build_x_oauth2_authorize_url requires at least one scope.")
    query = urllib.parse.urlencode(
        {
            "response_type": "code",
            "client_id": client_id.strip(),
            "redirect_uri": redirect_uri.strip(),
            "scope": " ".join(scopes),
            "state": state.strip(),
            "code_challenge": code_challenge.strip(),
            "code_challenge_method": "S256",
        }
    )
    return f"{X_OAUTH2_AUTHORIZE_URL}?{query}"


def _build_x_oauth2_token_headers(client_id: str, client_secret: str | None) -> dict[str, str]:
    headers = {"Content-Type": "application/x-www-form-urlencoded"}
    cleaned_secret = (client_secret or "").strip()
    if cleaned_secret:
        basic = base64.b64encode(f"{client_id.strip()}:{cleaned_secret}".encode("utf-8")).decode("ascii")
        headers["Authorization"] = f"Basic {basic}"
    return headers


def _parse_x_oauth2_token_response(resp: httpx.Response, *, context: str) -> XOAuth2TokenBundle:
    validate_http_client_policy(0, resp.status_code)
    if resp.status_code < 200 or resp.status_code >= 300:
        raise SocialPublishError(
            f"X OAuth 2.0 {context} returned HTTP {resp.status_code}: {resp.text[:240]}"
        )
    payload = resp.json()
    if not isinstance(payload, dict):
        raise SocialPublishError(f"X OAuth 2.0 {context} returned non-object JSON payload.")
    access_token = str(payload.get("access_token") or "").strip()
    if not access_token:
        raise SocialPublishError(f"X OAuth 2.0 {context} response omitted access_token.")
    raw_refresh = payload.get("refresh_token")
    refresh_token = str(raw_refresh).strip() if isinstance(raw_refresh, str) and raw_refresh.strip() else None
    raw_expires = payload.get("expires_in")
    expires_in = int(raw_expires) if isinstance(raw_expires, int) else None
    raw_scope = payload.get("scope")
    scope = str(raw_scope).strip() if isinstance(raw_scope, str) and raw_scope.strip() else None
    token_type = str(payload.get("token_type") or "bearer").strip() or "bearer"
    return XOAuth2TokenBundle(
        access_token=access_token,
        refresh_token=refresh_token,
        token_type=token_type,
        expires_in=expires_in,
        scope=scope,
    )


def exchange_x_oauth2_code(
    *,
    client_id: str,
    code: str,
    redirect_uri: str,
    code_verifier: str,
    client_secret: str | None = None,
    http_client: httpx.Client | None = None,
) -> XOAuth2TokenBundle:
    for name, val in (
        ("client_id", client_id),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("code_verifier", code_verifier),
    ):
        if not val.strip():
            raise ValueError(f"exchange_x_oauth2_code requires non-empty '{name}'.")
    validate_http_client_policy(0)

    owns_client = http_client is None
    client = (
        http_client
        if http_client is not None
        else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=15.0)
    )
    try:
        resp = client.post(
            X_OAUTH2_TOKEN_URL,
            headers=_build_x_oauth2_token_headers(client_id, client_secret),
            data={
                "grant_type": "authorization_code",
                "code": code.strip(),
                "redirect_uri": redirect_uri.strip(),
                "code_verifier": code_verifier.strip(),
                "client_id": client_id.strip(),
            },
        )
        return _parse_x_oauth2_token_response(resp, context="code exchange")
    finally:
        if owns_client:
            client.close()


def refresh_x_oauth2_token(
    *,
    client_id: str,
    refresh_token: str,
    client_secret: str | None = None,
    http_client: httpx.Client | None = None,
) -> XOAuth2TokenBundle:
    if not client_id.strip():
        raise ValueError("refresh_x_oauth2_token requires non-empty 'client_id'.")
    if not refresh_token.strip():
        raise ValueError("refresh_x_oauth2_token requires non-empty 'refresh_token'.")
    validate_http_client_policy(0)

    owns_client = http_client is None
    client = (
        http_client
        if http_client is not None
        else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=15.0)
    )
    try:
        resp = client.post(
            X_OAUTH2_TOKEN_URL,
            headers=_build_x_oauth2_token_headers(client_id, client_secret),
            data={
                "grant_type": "refresh_token",
                "refresh_token": refresh_token.strip(),
                "client_id": client_id.strip(),
            },
        )
        return _parse_x_oauth2_token_response(resp, context="token refresh")
    finally:
        if owns_client:
            client.close()


def add_gcp_secret_version(
    *,
    project_id: str,
    secret_name: str,
    secret_value: str,
    token_provider: Callable[[], str] | None = None,
    http_client: httpx.Client | None = None,
) -> str:
    cleaned_project = project_id.strip()
    cleaned_secret = secret_name.strip()
    cleaned_value = secret_value.strip()
    if not cleaned_project:
        raise ValueError("add_gcp_secret_version requires non-empty 'project_id'.")
    if not cleaned_secret:
        raise ValueError("add_gcp_secret_version requires non-empty 'secret_name'.")
    if not cleaned_value:
        raise ValueError("add_gcp_secret_version requires non-empty 'secret_value'.")
    validate_http_client_policy(0)

    resolve_token = token_provider or default_gcp_access_token
    owns_client = http_client is None
    client = (
        http_client
        if http_client is not None
        else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=15.0)
    )
    url = f"{SECRET_MANAGER_API_BASE}/projects/{cleaned_project}/secrets/{cleaned_secret}:addVersion"
    encoded = base64.b64encode(cleaned_value.encode("utf-8")).decode("ascii")
    try:
        resp = client.post(
            url,
            headers={
                "Authorization": f"Bearer {resolve_token()}",
                "Content-Type": "application/json",
            },
            json={"payload": {"data": encoded}},
        )
        validate_http_client_policy(0, resp.status_code)
        if resp.status_code < 200 or resp.status_code >= 300:
            raise SocialPublishError(
                f"GCP Secret Manager addVersion returned HTTP {resp.status_code}: {resp.text[:240]}"
            )
        name = str(resp.json().get("name") or "").strip()
        if not name:
            raise SocialPublishError("GCP Secret Manager addVersion response omitted version name.")
        return name
    finally:
        if owns_client:
            client.close()


class SocialPublisher(Protocol):
    def publish(self, post: SocialPost) -> PublishReceipt: ...


def _oauth_percent_encode(value: str) -> str:
    return urllib.parse.quote(value, safe="~-._")


def build_oauth1_header(
    *,
    method: str,
    url: str,
    api_key: str,
    api_secret: str,
    access_token: str,
    access_token_secret: str,
    nonce: str | None = None,
    timestamp: str | None = None,
) -> str:
    parsed = urllib.parse.urlsplit(url)
    base_url = urllib.parse.urlunsplit((parsed.scheme.lower(), parsed.netloc.lower(), parsed.path, "", ""))
    query_pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)

    oauth_params: dict[str, str] = {
        "oauth_consumer_key": api_key,
        "oauth_nonce": nonce or secrets.token_hex(16),
        "oauth_signature_method": "HMAC-SHA1",
        "oauth_timestamp": timestamp or str(int(time.time())),
        "oauth_token": access_token,
        "oauth_version": "1.0",
    }
    all_params = sorted(
        [(_oauth_percent_encode(k), _oauth_percent_encode(v)) for k, v in [*query_pairs, *oauth_params.items()]]
    )
    param_string = "&".join(f"{k}={v}" for k, v in all_params)
    signature_base = "&".join(
        [
            method.upper(),
            _oauth_percent_encode(base_url),
            _oauth_percent_encode(param_string),
        ]
    )
    signing_key = f"{_oauth_percent_encode(api_secret)}&{_oauth_percent_encode(access_token_secret)}"
    digest = hmac.new(
        signing_key.encode("utf-8"),
        signature_base.encode("utf-8"),
        hashlib.sha1,
    ).digest()
    oauth_params["oauth_signature"] = base64.b64encode(digest).decode("ascii")

    header_parts = [
        f'{_oauth_percent_encode(k)}="{_oauth_percent_encode(v)}"'
        for k, v in sorted(oauth_params.items())
    ]
    return "OAuth " + ", ".join(header_parts)


def build_bluesky_facets(text: str) -> list[dict[str, Any]]:
    facets: list[dict[str, Any]] = []
    for match in _URL_RE.finditer(text):
        raw_url = match.group(0).rstrip(".,);:!?")
        start_char = match.start()
        end_char = start_char + len(raw_url)
        byte_start = len(text[:start_char].encode("utf-8"))
        byte_end = len(text[:end_char].encode("utf-8"))
        facets.append(
            {
                "index": {"byteStart": byte_start, "byteEnd": byte_end},
                "features": [{"$type": "app.bsky.richtext.facet#link", "uri": raw_url}],
            }
        )
    for match in _HASHTAG_RE.finditer(text):
        byte_start = len(text[: match.start()].encode("utf-8"))
        byte_end = len(text[: match.end()].encode("utf-8"))
        facets.append(
            {
                "index": {"byteStart": byte_start, "byteEnd": byte_end},
                "features": [{"$type": "app.bsky.richtext.facet#tag", "tag": match.group(1)}],
            }
        )
    facets.sort(key=lambda item: item["index"]["byteStart"])
    return facets


class XPublisher:
    def __init__(
        self,
        *,
        api_key: str,
        api_secret: str,
        access_token: str,
        access_token_secret: str,
        http_client: httpx.Client | None = None,
    ) -> None:
        for name, val in (
            ("api_key", api_key),
            ("api_secret", api_secret),
            ("access_token", access_token),
            ("access_token_secret", access_token_secret),
        ):
            if not val.strip():
                raise ValueError(f"XPublisher requires non-empty '{name}'.")
        self._api_key = api_key.strip()
        self._api_secret = api_secret.strip()
        self._access_token = access_token.strip()
        self._access_token_secret = access_token_secret.strip()
        self._http_client = http_client

    def publish(self, post: SocialPost) -> PublishReceipt:
        if post.channel != "x":
            raise ValueError(f"XPublisher cannot publish channel '{post.channel}'.")
        validate_http_client_policy(0)

        owns_client = self._http_client is None
        client = (
            self._http_client
            if self._http_client is not None
            else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=15.0)
        )
        ids: list[str] = []
        urls: list[str] = []
        previous_id: str | None = None
        try:
            for segment in post.segments:
                payload: dict[str, Any] = {"text": segment}
                if previous_id is not None:
                    payload["reply"] = {"in_reply_to_tweet_id": previous_id}
                auth_header = build_oauth1_header(
                    method="POST",
                    url=X_TWEETS_URL,
                    api_key=self._api_key,
                    api_secret=self._api_secret,
                    access_token=self._access_token,
                    access_token_secret=self._access_token_secret,
                )
                resp = client.post(
                    X_TWEETS_URL,
                    headers={
                        "Authorization": auth_header,
                        "Content-Type": "application/json",
                    },
                    json=payload,
                )
                validate_http_client_policy(0, resp.status_code)
                if resp.status_code < 200 or resp.status_code >= 300:
                    raise SocialPublishError(
                        f"X API v2 returned HTTP {resp.status_code}: {resp.text[:240]}"
                    )
                data = resp.json().get("data")
                tweet_id = str(data.get("id", "")).strip() if isinstance(data, dict) else ""
                if not tweet_id:
                    raise SocialPublishError("X API v2 response omitted data.id.")
                ids.append(tweet_id)
                urls.append(f"https://x.com/i/web/status/{tweet_id}")
                previous_id = tweet_id
        finally:
            if owns_client:
                client.close()

        return PublishReceipt(external_post_ids=tuple(ids), external_urls=tuple(urls))


class XOAuth2Publisher:
    def __init__(
        self,
        *,
        access_token: str | None = None,
        client_id: str | None = None,
        client_secret: str | None = None,
        refresh_token: str | None = None,
        on_token_refresh: Callable[[XOAuth2TokenBundle], None] | None = None,
        http_client: httpx.Client | None = None,
    ) -> None:
        cleaned_access = (access_token or "").strip() or None
        cleaned_client_id = (client_id or "").strip() or None
        cleaned_client_secret = (client_secret or "").strip() or None
        cleaned_refresh = (refresh_token or "").strip() or None

        if cleaned_access is None and not (cleaned_client_id and cleaned_refresh):
            raise ValueError(
                "XOAuth2Publisher requires either non-empty 'access_token' or both 'client_id' and 'refresh_token'."
            )
        self._access_token = cleaned_access
        self._client_id = cleaned_client_id
        self._client_secret = cleaned_client_secret
        self._refresh_token = cleaned_refresh
        self._on_token_refresh = on_token_refresh
        self._http_client = http_client

    def _resolve_bearer_token(self, client: httpx.Client) -> str:
        if self._access_token is not None:
            return self._access_token
        assert self._client_id is not None and self._refresh_token is not None
        bundle = refresh_x_oauth2_token(
            client_id=self._client_id,
            client_secret=self._client_secret,
            refresh_token=self._refresh_token,
            http_client=client,
        )
        if bundle.refresh_token is not None:
            self._refresh_token = bundle.refresh_token
        # Persist rotated refresh token before posting so single-use refresh tokens are never lost on partial failure.
        if self._on_token_refresh is not None:
            self._on_token_refresh(bundle)
        self._access_token = bundle.access_token
        return bundle.access_token

    def publish(self, post: SocialPost) -> PublishReceipt:
        if post.channel != "x":
            raise ValueError(f"XOAuth2Publisher cannot publish channel '{post.channel}'.")
        validate_http_client_policy(0)

        owns_client = self._http_client is None
        client = (
            self._http_client
            if self._http_client is not None
            else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=15.0)
        )
        ids: list[str] = []
        urls: list[str] = []
        previous_id: str | None = None
        try:
            bearer_token = self._resolve_bearer_token(client)
            for segment in post.segments:
                payload: dict[str, Any] = {"text": segment}
                if previous_id is not None:
                    payload["reply"] = {"in_reply_to_tweet_id": previous_id}
                resp = client.post(
                    X_TWEETS_URL,
                    headers={
                        "Authorization": f"Bearer {bearer_token}",
                        "Content-Type": "application/json",
                    },
                    json=payload,
                )
                validate_http_client_policy(0, resp.status_code)
                if resp.status_code < 200 or resp.status_code >= 300:
                    raise SocialPublishError(
                        f"X API v2 returned HTTP {resp.status_code}: {resp.text[:240]}"
                    )
                data = resp.json().get("data")
                tweet_id = str(data.get("id", "")).strip() if isinstance(data, dict) else ""
                if not tweet_id:
                    raise SocialPublishError("X API v2 response omitted data.id.")
                ids.append(tweet_id)
                urls.append(f"https://x.com/i/web/status/{tweet_id}")
                previous_id = tweet_id
        finally:
            if owns_client:
                client.close()

        return PublishReceipt(external_post_ids=tuple(ids), external_urls=tuple(urls))


class LinkedInPublisher:
    def __init__(
        self,
        *,
        access_token: str,
        organization_id: str,
        api_version: str = DEFAULT_LINKEDIN_API_VERSION,
        http_client: httpx.Client | None = None,
    ) -> None:
        if not access_token.strip():
            raise ValueError("LinkedInPublisher requires non-empty access_token.")
        cleaned_org = organization_id.strip()
        if cleaned_org.startswith("urn:li:organization:"):
            cleaned_org = cleaned_org.removeprefix("urn:li:organization:")
        if not cleaned_org.isdigit():
            raise ValueError(
                f"LinkedIn organization_id must be a numeric organization ID; got {organization_id!r}."
            )
        self._access_token = access_token.strip()
        self._author_urn = f"urn:li:organization:{cleaned_org}"
        self._api_version = api_version.strip() or DEFAULT_LINKEDIN_API_VERSION
        self._http_client = http_client

    def publish(self, post: SocialPost) -> PublishReceipt:
        if post.channel != "linkedin":
            raise ValueError(f"LinkedInPublisher cannot publish channel '{post.channel}'.")
        validate_http_client_policy(0)

        owns_client = self._http_client is None
        client = (
            self._http_client
            if self._http_client is not None
            else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=15.0)
        )
        try:
            payload = {
                "author": self._author_urn,
                "commentary": post.segments[0],
                "visibility": "PUBLIC",
                "distribution": {
                    "feedDistribution": "MAIN_FEED",
                    "targetEntities": [],
                    "thirdPartyDistributionChannels": [],
                },
                "lifecycleState": "PUBLISHED",
                "isReshareDisabledByAuthor": False,
            }
            resp = client.post(
                LINKEDIN_POSTS_URL,
                headers={
                    "Authorization": f"Bearer {self._access_token}",
                    "Content-Type": "application/json",
                    "LinkedIn-Version": self._api_version,
                    "X-Restli-Protocol-Version": "2.0.0",
                },
                json=payload,
            )
            validate_http_client_policy(0, resp.status_code)
            if resp.status_code < 200 or resp.status_code >= 300:
                raise SocialPublishError(
                    f"LinkedIn Posts API returned HTTP {resp.status_code}: {resp.text[:240]}"
                )
            post_urn = (resp.headers.get("x-restli-id") or "").strip()
            if not post_urn:
                raise SocialPublishError("LinkedIn Posts API omitted x-restli-id header.")
            return PublishReceipt(
                external_post_ids=(post_urn,),
                external_urls=(f"https://www.linkedin.com/feed/update/{post_urn}/",),
            )
        finally:
            if owns_client:
                client.close()


class BlueskyPublisher:
    def __init__(
        self,
        *,
        handle: str,
        app_password: str,
        pds_url: str = DEFAULT_BLUESKY_PDS_URL,
        http_client: httpx.Client | None = None,
    ) -> None:
        if not handle.strip():
            raise ValueError("BlueskyPublisher requires non-empty handle.")
        if not app_password.strip():
            raise ValueError("BlueskyPublisher requires non-empty app_password.")
        self._handle = handle.strip().lstrip("@")
        self._app_password = app_password.strip()
        self._pds_url = pds_url.strip().rstrip("/")
        self._http_client = http_client

    def publish(self, post: SocialPost) -> PublishReceipt:
        if post.channel != "bluesky":
            raise ValueError(f"BlueskyPublisher cannot publish channel '{post.channel}'.")
        validate_http_client_policy(0)

        owns_client = self._http_client is None
        client = (
            self._http_client
            if self._http_client is not None
            else httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=15.0)
        )
        try:
            session_resp = client.post(
                f"{self._pds_url}/xrpc/com.atproto.server.createSession",
                headers={"Content-Type": "application/json"},
                json={"identifier": self._handle, "password": self._app_password},
            )
            validate_http_client_policy(0, session_resp.status_code)
            if session_resp.status_code < 200 or session_resp.status_code >= 300:
                raise SocialPublishError(
                    f"Bluesky createSession returned HTTP {session_resp.status_code}: {session_resp.text[:240]}"
                )
            session = session_resp.json()
            did = str(session.get("did", "")).strip()
            access_jwt = str(session.get("accessJwt", "")).strip()
            resolved_handle = str(session.get("handle", self._handle)).strip() or self._handle
            if not did or not access_jwt:
                raise SocialPublishError("Bluesky createSession omitted did or accessJwt.")

            ids: list[str] = []
            urls: list[str] = []
            root_ref: dict[str, str] | None = None
            parent_ref: dict[str, str] | None = None

            for segment in post.segments:
                record: dict[str, Any] = {
                    "$type": "app.bsky.feed.post",
                    "text": segment,
                    "createdAt": utc_now_iso(),
                    "langs": ["en"],
                }
                facets = build_bluesky_facets(segment)
                if facets:
                    record["facets"] = facets
                if root_ref is not None and parent_ref is not None:
                    record["reply"] = {"root": root_ref, "parent": parent_ref}

                rec_resp = client.post(
                    f"{self._pds_url}/xrpc/com.atproto.repo.createRecord",
                    headers={
                        "Authorization": f"Bearer {access_jwt}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "repo": did,
                        "collection": "app.bsky.feed.post",
                        "record": record,
                    },
                )
                validate_http_client_policy(0, rec_resp.status_code)
                if rec_resp.status_code < 200 or rec_resp.status_code >= 300:
                    raise SocialPublishError(
                        f"Bluesky createRecord returned HTTP {rec_resp.status_code}: {rec_resp.text[:240]}"
                    )
                rec_json = rec_resp.json()
                uri = str(rec_json.get("uri", "")).strip()
                cid = str(rec_json.get("cid", "")).strip()
                if not uri or not cid:
                    raise SocialPublishError("Bluesky createRecord omitted uri or cid.")
                ref = {"uri": uri, "cid": cid}
                if root_ref is None:
                    root_ref = ref
                parent_ref = ref
                rkey = uri.rsplit("/", 1)[-1]
                ids.append(uri)
                urls.append(f"https://bsky.app/profile/{resolved_handle}/post/{rkey}")

            return PublishReceipt(external_post_ids=tuple(ids), external_urls=tuple(urls))
        finally:
            if owns_client:
                client.close()


def publish_approved_post(
    post_id: str,
    *,
    store: SocialPostStore,
    publishers: Mapping[SocialChannel, SocialPublisher],
) -> SocialPost:
    post = store.get(post_id)
    if post.status == PostStatus.PUBLISHED:
        raise SocialAlreadyPublishedError(
            f"Social post '{post.post_id}' was already published at {post.published_at_utc}."
        )
    if post.status != PostStatus.APPROVED or not post.approved_by or not post.approved_at_utc:
        raise SocialApprovalGateError(
            f"Hard approval gate blocked publishing '{post.post_id}' (status={post.status.value}). "
            f"Run 'python -m supervisor.social approve {post.post_id} --approver <name>' first."
        )
    publisher = publishers.get(post.channel)
    if publisher is None:
        raise SocialPublishError(
            f"No publisher configured for channel '{post.channel}'. "
            f"Configure its credentials before publishing."
        )

    try:
        receipt = publisher.publish(post)
    except Exception as exc:
        store.mark_failed(post.post_id, f"{type(exc).__name__}: {exc}")
        raise

    return store.mark_published(
        post.post_id,
        external_post_ids=receipt.external_post_ids,
        external_urls=receipt.external_urls,
    )
