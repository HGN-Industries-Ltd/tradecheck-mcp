from __future__ import annotations

from typing import Any

import httpx
import pytest
import respx

from supervisor.circuit_breakers import FatalHttpStatusError
from supervisor.social.drafter import (
    draft_from_snapshot_diff,
    seed_launch_drafts,
    send_approval_digest_email,
)
from supervisor.social.models import (
    PostStatus,
    SocialAlreadyPublishedError,
    SocialApprovalGateError,
    SocialPost,
    SocialStateTransitionError,
)
from supervisor.social.publishers import (
    BlueskyPublisher,
    LinkedInPublisher,
    PublishReceipt,
    XOAuth2Publisher,
    XOAuth2TokenBundle,
    XPublisher,
    add_gcp_secret_version,
    build_bluesky_facets,
    build_oauth1_header,
    build_x_oauth2_authorize_url,
    exchange_x_oauth2_code,
    generate_pkce_pair,
    publish_approved_post,
    refresh_x_oauth2_token,
)
from supervisor.social.store import FirestoreSocialStore, InMemorySocialStore


def test_social_post_enforces_channel_character_limits() -> None:
    with pytest.raises(ValueError, match="280"):
        SocialPost(
            post_id="p_too_long_x",
            channel="x",
            segments=("a" * 281,),
            created_at_utc="2026-12-01T22:00:00Z",
            updated_at_utc="2026-12-01T22:00:00Z",
        )

    with pytest.raises(ValueError, match="300"):
        SocialPost(
            post_id="p_too_long_bsky",
            channel="bluesky",
            segments=("b" * 301,),
            created_at_utc="2026-12-01T22:00:00Z",
            updated_at_utc="2026-12-01T22:00:00Z",
        )

    with pytest.raises(ValueError, match="3000"):
        SocialPost(
            post_id="p_too_long_li",
            channel="linkedin",
            segments=("c" * 3001,),
            created_at_utc="2026-12-01T22:00:00Z",
            updated_at_utc="2026-12-01T22:00:00Z",
        )


def test_approval_gate_blocks_unapproved_and_duplicate_publishes() -> None:
    store = InMemorySocialStore()
    draft = SocialPost(
        post_id="post_gate_1",
        channel="x",
        segments=("UK CBAM 2027 goes live in 30 days: https://mcp.hgn.industries",),
        dedupe_key="manual:gate:1",
        created_at_utc="2026-12-01T22:00:00Z",
        updated_at_utc="2026-12-01T22:00:00Z",
    )
    created, is_new = store.create_draft(draft)
    assert is_new is True
    assert created.status == PostStatus.DRAFT

    # Idempotent dedupe_key prevents duplicate draft creation
    dup, is_new_dup = store.create_draft(
        draft.model_copy(update={"post_id": "post_gate_duplicate"})
    )
    assert is_new_dup is False
    assert dup.post_id == "post_gate_1"

    published_calls: list[str] = []

    class FakePublisher:
        def publish(self, post: SocialPost) -> PublishReceipt:
            published_calls.append(post.post_id)
            return PublishReceipt(
                external_post_ids=("1890001",),
                external_urls=("https://x.com/i/web/status/1890001",),
            )

    # Hard gate: DRAFT cannot be published
    with pytest.raises(SocialApprovalGateError):
        publish_approved_post("post_gate_1", store=store, publishers={"x": FakePublisher()})
    assert published_calls == []

    # Approve -> Publish succeeds
    approved = store.approve("post_gate_1", approver="Haggi", now_utc="2026-12-01T22:05:00Z")
    assert approved.status == PostStatus.APPROVED
    assert approved.approved_by == "Haggi"

    published = publish_approved_post(
        "post_gate_1", store=store, publishers={"x": FakePublisher()}
    )
    assert published.status == PostStatus.PUBLISHED
    assert published.external_post_ids == ("1890001",)
    assert published_calls == ["post_gate_1"]

    # Double publish is refused
    with pytest.raises(SocialAlreadyPublishedError):
        publish_approved_post("post_gate_1", store=store, publishers={"x": FakePublisher()})
    assert published_calls == ["post_gate_1"]

    # Rejected post cannot be approved or published
    draft2, _ = store.create_draft(
        SocialPost(
            post_id="post_reject_1",
            channel="bluesky",
            segments=("Draft to reject",),
            created_at_utc="2026-12-01T22:00:00Z",
            updated_at_utc="2026-12-01T22:00:00Z",
        )
    )
    rejected = store.reject(draft2.post_id, reason="Off-message")
    assert rejected.status == PostStatus.REJECTED
    with pytest.raises(SocialStateTransitionError):
        store.approve(draft2.post_id, approver="Haggi")
    with pytest.raises(SocialApprovalGateError):
        publish_approved_post(draft2.post_id, store=store, publishers={"bluesky": FakePublisher()})


def test_regulatory_diff_drafter_creates_factual_deduped_drafts_and_sends_digest() -> None:
    store = InMemorySocialStore()
    prev = {
        "sanctions_entries": 26085,
        "cbam_cn_rules": 571,
        "aml_country_risk": 60,
        "export_control_entries": 35,
    }
    manifest_same = {
        "builtAtUtc": "2026-12-02T03:00:00Z",
        "sqliteSha256": "a" * 64,
        "rowCounts": dict(prev),
    }
    # Zero delta -> no noise drafts created
    assert (
        draft_from_snapshot_diff(
            previous_row_counts=prev,
            new_manifest=manifest_same,
            store=store,
        )
        == ()
    )

    manifest_changed = {
        "builtAtUtc": "2026-12-02T03:00:00Z",
        "sqliteSha256": "b" * 64,
        "rowCounts": {
            **prev,
            "sanctions_entries": 26099,
            "cbam_cn_rules": 573,
        },
    }
    created = draft_from_snapshot_diff(
        previous_row_counts=prev,
        new_manifest=manifest_changed,
        store=store,
    )
    assert len(created) == 3
    assert {p.channel for p in created} == {"x", "linkedin", "bluesky"}
    for post in created:
        assert post.status == PostStatus.DRAFT
        assert post.source_snapshot_sha256 == "b" * 64
        combined = "\n".join(post.segments)
        assert "+14" in combined
        assert "+2" in combined
        assert "Tariffbench MCP" in combined
        assert "Bearer tariffbench_trial" in combined
        assert "https://mcp.hgn.industries" in combined
        assert "PaidMCP" not in combined
        assert "pmcp_trial" not in combined
        max_chars = {"x": 280, "bluesky": 300, "linkedin": 3000}[post.channel]
        assert all(len(seg) <= max_chars for seg in post.segments)

    # Worst-case multi-table delta stays within strict channel character limits
    manifest_many_changes = {
        "builtAtUtc": "2026-12-03T03:00:00Z",
        "sqliteSha256": "d" * 64,
        "rowCounts": {
            "sanctions_entries": 26500,
            "cbam_cn_rules": 620,
            "aml_country_risk": 75,
            "export_control_entries": 140,
            "uk_tariff_commodities": 15200,
            "us_hts_commodities": 29500,
        },
    }
    prev_all = {
        **prev,
        "uk_tariff_commodities": 15000,
        "us_hts_commodities": 29000,
    }
    many_created = draft_from_snapshot_diff(
        previous_row_counts=prev_all,
        new_manifest=manifest_many_changes,
        store=store,
    )
    assert len(many_created) == 3
    for post in many_created:
        max_chars = {"x": 280, "bluesky": 300, "linkedin": 3000}[post.channel]
        assert all(len(seg) <= max_chars for seg in post.segments)
        combined = "\n".join(post.segments)
        assert "Tariffbench MCP" in combined
        assert "Bearer tariffbench_trial" in combined
        assert "https://mcp.hgn.industries" in combined

    # Re-running with same snapshot SHA is idempotent (0 new drafts)
    assert (
        draft_from_snapshot_diff(
            previous_row_counts=prev,
            new_manifest=manifest_changed,
            store=store,
        )
        == ()
    )

    # Seed launch drafts works and is idempotent
    launch_drafts = seed_launch_drafts(store)
    assert len(launch_drafts) == 3
    assert {p.channel for p in launch_drafts} == {"x", "linkedin", "bluesky"}
    assert seed_launch_drafts(store) == ()
    launch_by_channel = {p.channel: p for p in launch_drafts}
    assert len(launch_by_channel["x"].segments) == 4
    assert len(launch_by_channel["linkedin"].segments) == 1
    assert len(launch_by_channel["bluesky"].segments) == 2
    assert "HGN Industries Ltd" in launch_by_channel["linkedin"].segments[0]
    for post in launch_drafts:
        assert post.dedupe_key == f"launch:tradecheck-v0.2.1:{post.channel}"
        max_chars = {"x": 280, "bluesky": 300, "linkedin": 3000}[post.channel]
        assert all(len(seg) <= max_chars for seg in post.segments)
        combined = "\n".join(post.segments)
        assert "Tariffbench MCP" in combined
        assert "tariffbench_trial" in combined
        assert "HGN-Industries-Ltd/tradecheck-mcp" in combined
        assert "io.github.HGN-ind/tradecheck-mcp" in combined
        assert "https://github.com/HGN-Industries-Ltd/tradecheck-mcp" in combined
        assert "https://mcp.hgn.industries" in combined
        assert "PaidMCP" not in combined
        assert "pmcp_trial" not in combined

    # Approval digest email delivers clean summary via SMTP
    sent_messages: list[Any] = []

    class FakeSmtp:
        def __init__(self, host: str, port: int, timeout: float) -> None:
            self.host = host
            self.port = port

        def __enter__(self) -> FakeSmtp:
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def starttls(self, *, context: Any = None) -> None:
            return None

        def login(self, user: str, password: str) -> None:
            return None

        def send_message(self, msg: Any) -> None:
            sent_messages.append(msg)

    send_approval_digest_email(
        drafts=created,
        smtp_host="smtp.gmail.com",
        smtp_port=587,
        smtp_username="ops@hgn.industries",
        smtp_password="secret-app-password",
        from_email="ops@hgn.industries",
        to_email="ops@hgn.industries",
        smtp_factory=FakeSmtp,
    )
    assert len(sent_messages) == 1
    assert "HGN Industries Social (Tariffbench MCP)" in sent_messages[0]["Subject"]
    assert "PaidMCP Social" not in sent_messages[0]["Subject"]
    body = sent_messages[0].get_content()
    assert "HGN Industries Social (Tariffbench MCP) Approval Digest" in body
    assert "PaidMCP Social" not in body
    assert "python -m supervisor.social approve" in body
    assert "secret-app-password" not in body


@respx.mock
def test_x_publisher_chains_threads_with_oauth1_and_halts_on_401() -> None:
    hdr = build_oauth1_header(
        method="POST",
        url="https://api.x.com/2/tweets",
        api_key="ck",
        api_secret="cs",
        access_token="at",
        access_token_secret="ats",
        nonce="fixednonce",
        timestamp="1796160000",
    )
    assert hdr.startswith("OAuth ")
    assert 'oauth_signature_method="HMAC-SHA1"' in hdr
    assert 'oauth_consumer_key="ck"' in hdr
    assert 'oauth_token="at"' in hdr

    posted_bodies: list[dict[str, Any]] = []
    tweet_ids = iter(["1001", "1002"])

    def _handle_tweet(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"].startswith("OAuth ")
        import json

        posted_bodies.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(201, json={"data": {"id": next(tweet_ids), "text": "ok"}})

    respx.post("https://api.x.com/2/tweets").mock(side_effect=_handle_tweet)

    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        pub = XPublisher(
            api_key="ck",
            api_secret="cs",
            access_token="at",
            access_token_secret="ats",
            http_client=client,
        )
        post = SocialPost(
            post_id="x_thread_1",
            channel="x",
            segments=("Post 1 of thread", "Post 2 of thread"),
            status=PostStatus.APPROVED,
            approved_by="Haggi",
            approved_at_utc="2026-12-01T22:00:00Z",
            created_at_utc="2026-12-01T22:00:00Z",
            updated_at_utc="2026-12-01T22:00:00Z",
        )
        receipt = pub.publish(post)
        assert receipt.external_post_ids == ("1001", "1002")
        assert receipt.external_urls == (
            "https://x.com/i/web/status/1001",
            "https://x.com/i/web/status/1002",
        )
        assert posted_bodies[0] == {"text": "Post 1 of thread"}
        assert posted_bodies[1] == {
            "text": "Post 2 of thread",
            "reply": {"in_reply_to_tweet_id": "1001"},
        }

    # Fatal 401 halts immediately (zero retries)
    respx.post("https://api.x.com/2/tweets").mock(return_value=httpx.Response(401, text="Unauthorized"))
    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        pub = XPublisher(
            api_key="ck",
            api_secret="cs",
            access_token="at",
            access_token_secret="ats",
            http_client=client,
        )
        with pytest.raises(FatalHttpStatusError):
            pub.publish(post)


@respx.mock
def test_linkedin_org_publisher_posts_to_company_page() -> None:
    captured: list[httpx.Request] = []

    def _handle_li(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(201, headers={"x-restli-id": "urn:li:share:799999"})

    respx.post("https://api.linkedin.com/rest/posts").mock(side_effect=_handle_li)

    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        pub = LinkedInPublisher(
            access_token="li_token_123",
            organization_id="105551234",
            api_version="202601",
            http_client=client,
        )
        post = SocialPost(
            post_id="li_org_1",
            channel="linkedin",
            segments=("UK CBAM 2027 launches in 30 days. https://mcp.hgn.industries",),
            status=PostStatus.APPROVED,
            approved_by="Haggi",
            approved_at_utc="2026-12-01T22:00:00Z",
            created_at_utc="2026-12-01T22:00:00Z",
            updated_at_utc="2026-12-01T22:00:00Z",
        )
        receipt = pub.publish(post)
        assert receipt.external_post_ids == ("urn:li:share:799999",)
        assert receipt.external_urls == ("https://www.linkedin.com/feed/update/urn:li:share:799999/",)
        assert len(captured) == 1
        assert captured[0].headers["Authorization"] == "Bearer li_token_123"
        assert captured[0].headers["LinkedIn-Version"] == "202601"
        assert captured[0].headers["X-Restli-Protocol-Version"] == "2.0.0"
        import json

        body = json.loads(captured[0].content.decode("utf-8"))
        assert body["author"] == "urn:li:organization:105551234"
        assert body["visibility"] == "PUBLIC"


@respx.mock
def test_bluesky_publisher_authenticates_parses_facets_and_chains_thread() -> None:
    text = "Live UK CBAM check: https://mcp.hgn.industries #UKCBAM"
    facets = build_bluesky_facets(text)
    assert len(facets) == 2
    assert facets[0]["features"][0]["$type"] == "app.bsky.richtext.facet#link"
    assert facets[0]["features"][0]["uri"] == "https://mcp.hgn.industries"
    assert facets[1]["features"][0]["$type"] == "app.bsky.richtext.facet#tag"
    assert facets[1]["features"][0]["tag"] == "UKCBAM"

    respx.post("https://bsky.social/xrpc/com.atproto.server.createSession").mock(
        return_value=httpx.Response(
            200,
            json={"did": "did:plc:hgn123", "accessJwt": "bsky_jwt_abc", "handle": "hgn.industries"},
        )
    )
    records_posted: list[dict[str, Any]] = []
    uris = iter(
        [
            ("at://did:plc:hgn123/app.bsky.feed.post/rkey1", "cid1"),
            ("at://did:plc:hgn123/app.bsky.feed.post/rkey2", "cid2"),
        ]
    )

    def _handle_record(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer bsky_jwt_abc"
        import json

        records_posted.append(json.loads(request.content.decode("utf-8")))
        uri, cid = next(uris)
        return httpx.Response(200, json={"uri": uri, "cid": cid})

    respx.post("https://bsky.social/xrpc/com.atproto.repo.createRecord").mock(
        side_effect=_handle_record
    )

    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        pub = BlueskyPublisher(
            handle="hgn.industries",
            app_password="abcd-efgh-ijkl-mnop",
            http_client=client,
        )
        post = SocialPost(
            post_id="bsky_thread_1",
            channel="bluesky",
            segments=(text, "Part 2: 5 free calls/day via Bearer tariffbench_trial"),
            status=PostStatus.APPROVED,
            approved_by="Haggi",
            approved_at_utc="2026-12-01T22:00:00Z",
            created_at_utc="2026-12-01T22:00:00Z",
            updated_at_utc="2026-12-01T22:00:00Z",
        )
        receipt = pub.publish(post)
        assert receipt.external_post_ids == (
            "at://did:plc:hgn123/app.bsky.feed.post/rkey1",
            "at://did:plc:hgn123/app.bsky.feed.post/rkey2",
        )
        assert receipt.external_urls == (
            "https://bsky.app/profile/hgn.industries/post/rkey1",
            "https://bsky.app/profile/hgn.industries/post/rkey2",
        )
        assert "facets" in records_posted[0]["record"]
        assert records_posted[1]["record"]["reply"] == {
            "root": {"uri": "at://did:plc:hgn123/app.bsky.feed.post/rkey1", "cid": "cid1"},
            "parent": {"uri": "at://did:plc:hgn123/app.bsky.feed.post/rkey1", "cid": "cid1"},
        }


@respx.mock
def test_firestore_social_store_roundtrip_and_idempotent_create() -> None:
    base = "https://firestore.googleapis.com/v1/projects/test-proj/databases/(default)/documents/social_posts"
    saved_docs: dict[str, dict[str, Any]] = {}

    def _handle_create(request: httpx.Request) -> httpx.Response:
        import json

        doc_id = request.url.params["documentId"]
        if doc_id in saved_docs:
            return httpx.Response(409, json={"error": {"status": "ALREADY_EXISTS"}})
        body = json.loads(request.content.decode("utf-8"))
        saved_docs[doc_id] = {"name": f"projects/test-proj/databases/(default)/documents/social_posts/{doc_id}", **body}
        return httpx.Response(200, json=saved_docs[doc_id])

    def _handle_get(request: httpx.Request) -> httpx.Response:
        doc_id = request.url.path.rsplit("/", 1)[-1]
        if doc_id not in saved_docs:
            return httpx.Response(404, json={"error": {"status": "NOT_FOUND"}})
        return httpx.Response(200, json=saved_docs[doc_id])

    def _handle_patch(request: httpx.Request) -> httpx.Response:
        import json

        doc_id = request.url.path.rsplit("/", 1)[-1]
        body = json.loads(request.content.decode("utf-8"))
        saved_docs[doc_id] = {"name": f"projects/test-proj/databases/(default)/documents/social_posts/{doc_id}", **body}
        return httpx.Response(200, json=saved_docs[doc_id])

    import re

    escaped_base = re.escape(base)
    respx.post(base).mock(side_effect=_handle_create)
    respx.get(url__regex=rf"^{escaped_base}/[^/]+$").mock(side_effect=_handle_get)
    respx.patch(url__regex=rf"^{escaped_base}/[^/]+$").mock(side_effect=_handle_patch)

    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        store = FirestoreSocialStore(
            project_id="test-proj",
            token_provider=lambda: "fake_gcp_token",
            http_client=client,
        )
        post = SocialPost(
            post_id="fs_post_1",
            channel="x",
            segments=("Hello Firestore social queue",),
            dedupe_key="launch:test:x",
            created_at_utc="2026-12-01T22:00:00Z",
            updated_at_utc="2026-12-01T22:00:00Z",
        )
        created, is_new = store.create_draft(post)
        assert is_new is True
        dup, is_new_dup = store.create_draft(post)
        assert is_new_dup is False
        assert dup.post_id == created.post_id

        approved = store.approve(created.post_id, approver="Haggi", now_utc="2026-12-01T22:10:00Z")
        assert approved.status == PostStatus.APPROVED
        loaded = store.get(created.post_id)
        assert loaded.status == PostStatus.APPROVED
        assert loaded.approved_by == "Haggi"


def test_runner_auto_drafts_on_snapshot_delta_without_publishing(tmp_path: Any) -> None:
    import json
    from pathlib import Path
    from supervisor.circuit_breakers import GatewayCapConfig
    from supervisor.config import SupervisorConfig
    from supervisor.publishers import PublishedSnapshotReceipt
    from supervisor.runner import run_daily_cycle
    from supervisor.upstream_sources import UpstreamDriftReport
    from supervisor.verification_gate import VerificationGateResult

    config = SupervisorConfig(
        auth_mode="vertex_ai",
        google_cloud_project="festive-courier-494116-v7",
        gateway=GatewayCapConfig(base_url="https://gateway.example", daily_cap_usd=10.0),
        gcs_snapshot_bucket="paidmcp-test-bucket",
        github_repo="HGN-Industries-Ltd/tradecheck-mcp",
        dead_letter_email="ops@hgn.industries",
        social_auto_draft_enabled=True,
    )

    def _fake_builder(sqlite_path: Path, manifest_path: Path, **_kwargs: Any) -> dict[str, Any]:
        sqlite_path.write_bytes(b"sqlite-bytes")
        manifest = {
            "schemaVersion": "1.0.0",
            "builtAtUtc": "2026-12-02T03:00:00Z",
            "sqliteSha256": "c" * 64,
            "rowCounts": {
                "sanctions_entries": 26105,
                "cbam_cn_rules": 571,
            },
        }
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        return manifest

    class FakeGcsPublisher:
        def read_active_manifest(self) -> dict[str, Any]:
            return {
                "schemaVersion": "1.0.0",
                "builtAtUtc": "2026-12-01T20:40:57Z",
                "sqliteSha256": "a" * 64,
                "rowCounts": {
                    "sanctions_entries": 26085,
                    "cbam_cn_rules": 571,
                },
            }

        def publish_snapshot(self, sqlite_path: Path, manifest_path: Path) -> PublishedSnapshotReceipt:
            return PublishedSnapshotReceipt(
                bucket="paidmcp-test-bucket",
                dated_sqlite_uri="gs://paidmcp-test-bucket/snapshots/dated.sqlite",
                latest_sqlite_uri="gs://paidmcp-test-bucket/snapshots/paidmcp_latest.sqlite",
                manifest_uri="gs://paidmcp-test-bucket/snapshots/snapshot_manifest.json",
                sqlite_sha256="c" * 64,
            )

    social_store = InMemorySocialStore()
    outcome = run_daily_cycle(
        config,
        work_dir=tmp_path,
        workspace_reset_fn=lambda _p: None,
        upstream_collector=lambda: UpstreamDriftReport(
            status="DATA_REFRESH_READY",
            production_payload={"dummy": True},
        ),
        snapshot_builder_fn=_fake_builder,
        verification_gate_fn=lambda _r, _c: VerificationGateResult(passed=True),
        gcs_publisher=FakeGcsPublisher(),  # type: ignore[arg-type]
        social_store=social_store,
    )
    assert outcome.exit_code == 0
    assert outcome.status == "SNAPSHOT_PUBLISHED"

    drafts = social_store.list_posts(status=PostStatus.DRAFT)
    assert len(drafts) == 3
    assert {d.channel for d in drafts} == {"x", "linkedin", "bluesky"}
    # Hard invariant: zero posts may ever be auto-published by Plane 2
    assert social_store.list_posts(status=PostStatus.PUBLISHED) == ()
    assert "+20" in drafts[0].segments[0]


@respx.mock
def test_x_oauth2_pkce_helpers_and_code_exchange() -> None:
    import base64
    import hashlib
    import urllib.parse

    verifier, challenge = generate_pkce_pair()
    assert 43 <= len(verifier) <= 128
    expected_challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
        .rstrip(b"=")
        .decode("ascii")
    )
    assert challenge == expected_challenge

    auth_url = build_x_oauth2_authorize_url(
        client_id="client_abc",
        redirect_uri="http://127.0.0.1:8787/callback",
        code_challenge=challenge,
        state="state_xyz",
    )
    parsed = urllib.parse.urlsplit(auth_url)
    assert parsed.scheme == "https"
    assert parsed.netloc == "x.com"
    assert parsed.path == "/i/oauth2/authorize"
    params = urllib.parse.parse_qs(parsed.query)
    assert params["response_type"] == ["code"]
    assert params["client_id"] == ["client_abc"]
    assert params["redirect_uri"] == ["http://127.0.0.1:8787/callback"]
    assert params["code_challenge"] == [challenge]
    assert params["code_challenge_method"] == ["S256"]
    assert params["state"] == ["state_xyz"]
    scopes = set(params["scope"][0].split())
    assert {"tweet.read", "tweet.write", "users.read", "offline.access"} <= scopes

    captured: list[httpx.Request] = []

    def _handle_token(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            200,
            json={
                "token_type": "bearer",
                "expires_in": 7200,
                "access_token": "x_access_1",
                "scope": "tweet.read tweet.write users.read offline.access",
                "refresh_token": "x_refresh_1",
            },
        )

    respx.post("https://api.x.com/2/oauth2/token").mock(side_effect=_handle_token)
    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        bundle = exchange_x_oauth2_code(
            client_id="client_abc",
            client_secret="secret_def",
            code="auth_code_99",
            redirect_uri="http://127.0.0.1:8787/callback",
            code_verifier=verifier,
            http_client=client,
        )
        assert bundle.access_token == "x_access_1"
        assert bundle.refresh_token == "x_refresh_1"
        assert bundle.expires_in == 7200
        expected_basic = base64.b64encode(b"client_abc:secret_def").decode("ascii")
        assert captured[0].headers["Authorization"] == f"Basic {expected_basic}"
        form = urllib.parse.parse_qs(captured[0].content.decode("utf-8"))
        assert form["grant_type"] == ["authorization_code"]
        assert form["code"] == ["auth_code_99"]
        assert form["code_verifier"] == [verifier]

    respx.post("https://api.x.com/2/oauth2/token").mock(return_value=httpx.Response(400, text="invalid_grant"))
    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        with pytest.raises(FatalHttpStatusError):
            refresh_x_oauth2_token(
                client_id="client_abc",
                client_secret="secret_def",
                refresh_token="expired_tok",
                http_client=client,
            )


@respx.mock
def test_x_oauth2_publisher_refreshes_rotates_token_and_chains_threads() -> None:
    import json

    with pytest.raises(ValueError, match="access_token"):
        XOAuth2Publisher()

    events: list[str] = []
    rotated: list[XOAuth2TokenBundle] = []
    posted_bodies: list[dict[str, Any]] = []
    tweet_ids = iter(["2001", "2002"])

    def _handle_refresh(request: httpx.Request) -> httpx.Response:
        events.append("refresh")
        assert request.headers["Authorization"].startswith("Basic ")
        return httpx.Response(
            200,
            json={
                "token_type": "bearer",
                "expires_in": 7200,
                "access_token": "fresh_bearer_tok",
                "refresh_token": "rotated_refresh_tok_2",
            },
        )

    def _handle_tweet(request: httpx.Request) -> httpx.Response:
        events.append("tweet")
        assert request.headers["Authorization"] == "Bearer fresh_bearer_tok"
        posted_bodies.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(201, json={"data": {"id": next(tweet_ids), "text": "ok"}})

    def _on_refresh(bundle: XOAuth2TokenBundle) -> None:
        events.append("persist_refresh")
        rotated.append(bundle)

    respx.post("https://api.x.com/2/oauth2/token").mock(side_effect=_handle_refresh)
    respx.post("https://api.x.com/2/tweets").mock(side_effect=_handle_tweet)

    post = SocialPost(
        post_id="x_oauth2_thread_1",
        channel="x",
        segments=("OAuth 2.0 post 1", "OAuth 2.0 post 2"),
        status=PostStatus.APPROVED,
        approved_by="Haggi",
        approved_at_utc="2026-12-02T21:00:00Z",
        created_at_utc="2026-12-02T21:00:00Z",
        updated_at_utc="2026-12-02T21:00:00Z",
    )

    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        pub = XOAuth2Publisher(
            client_id="cid_1",
            client_secret="csec_1",
            refresh_token="initial_refresh_1",
            on_token_refresh=_on_refresh,
            http_client=client,
        )
        receipt = pub.publish(post)
        assert receipt.external_post_ids == ("2001", "2002")
        assert receipt.external_urls == (
            "https://x.com/i/web/status/2001",
            "https://x.com/i/web/status/2002",
        )
        assert events == ["refresh", "persist_refresh", "tweet", "tweet"]
        assert len(rotated) == 1
        assert rotated[0].refresh_token == "rotated_refresh_tok_2"
        assert posted_bodies == [
            {"text": "OAuth 2.0 post 1"},
            {"text": "OAuth 2.0 post 2", "reply": {"in_reply_to_tweet_id": "2001"}},
        ]

    # Direct Bearer access token without refresh call + fatal 403 halts immediately
    respx.post("https://api.x.com/2/tweets").mock(return_value=httpx.Response(403, text="Forbidden"))
    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        pub_direct = XOAuth2Publisher(access_token="direct_tok", http_client=client)
        with pytest.raises(FatalHttpStatusError):
            pub_direct.publish(post)


@respx.mock
def test_gcp_secret_manager_version_add_and_env_precedence(monkeypatch: pytest.MonkeyPatch) -> None:
    import base64
    import json
    from supervisor.social.__main__ import _build_publishers_from_env

    captured_payloads: list[dict[str, Any]] = []

    def _handle_add(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer gcp_tok_99"
        captured_payloads.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={"name": "projects/test-proj/secrets/X_OAUTH2_REFRESH_TOKEN/versions/2"},
        )

    respx.post(
        "https://secretmanager.googleapis.com/v1/projects/test-proj/secrets/X_OAUTH2_REFRESH_TOKEN:addVersion"
    ).mock(side_effect=_handle_add)

    with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as client:
        ver_name = add_gcp_secret_version(
            project_id="test-proj",
            secret_name="X_OAUTH2_REFRESH_TOKEN",
            secret_value="new_refresh_token_xyz",
            token_provider=lambda: "gcp_tok_99",
            http_client=client,
        )
        assert ver_name.endswith("/versions/2")
        decoded = base64.b64decode(captured_payloads[0]["payload"]["data"]).decode("utf-8")
        assert decoded == "new_refresh_token_xyz"

    monkeypatch.setenv("X_OAUTH2_CLIENT_ID", "cid_env")
    monkeypatch.setenv("X_OAUTH2_CLIENT_SECRET", "csec_env")
    monkeypatch.setenv("X_OAUTH2_REFRESH_TOKEN", "ref_env")
    monkeypatch.setenv("X_API_KEY", "legacy_k")
    monkeypatch.setenv("X_API_SECRET", "legacy_s")
    monkeypatch.setenv("X_ACCESS_TOKEN", "legacy_t")
    monkeypatch.setenv("X_ACCESS_TOKEN_SECRET", "legacy_ts")
    pubs = _build_publishers_from_env(project_id="test-proj", persist_refresh_secret=False)
    assert isinstance(pubs["x"], XOAuth2Publisher)


