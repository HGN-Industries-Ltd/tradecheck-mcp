from __future__ import annotations

import argparse
import hmac
import http.server
import json
import os
import secrets
import sys
import time
import urllib.parse
import uuid
import webbrowser

from .drafter import format_approval_digest, seed_launch_drafts, send_approval_digest_email
from .models import PostStatus, SocialChannel, SocialPost, utc_now_iso
from .publishers import (
    BlueskyPublisher,
    DEFAULT_BLUESKY_PDS_URL,
    DEFAULT_LINKEDIN_API_VERSION,
    DEFAULT_X_OAUTH2_REDIRECT_URI,
    LinkedInPublisher,
    SocialPublisher,
    XOAuth2Publisher,
    XOAuth2TokenBundle,
    XPublisher,
    add_gcp_secret_version,
    build_x_oauth2_authorize_url,
    exchange_x_oauth2_code,
    generate_pkce_pair,
    publish_approved_post,
)
from .store import FirestoreSocialStore, InMemorySocialStore, SocialPostStore

DEFAULT_GCP_PROJECT_ID = "festive-courier-494116-v7"
X_OAUTH2_REFRESH_SECRET_NAME = "X_OAUTH2_REFRESH_TOKEN"


def _resolve_project_id(args: argparse.Namespace) -> str:
    return (args.project_id or os.environ.get("GOOGLE_CLOUD_PROJECT") or DEFAULT_GCP_PROJECT_ID).strip()


def _build_store(args: argparse.Namespace) -> SocialPostStore:
    if args.store == "memory":
        return InMemorySocialStore()
    return FirestoreSocialStore(project_id=_resolve_project_id(args))


def _build_publishers_from_env(
    *,
    project_id: str | None = None,
    persist_refresh_secret: bool = True,
) -> dict[SocialChannel, SocialPublisher]:
    publishers: dict[SocialChannel, SocialPublisher] = {}

    x_oauth2_access = (os.environ.get("X_OAUTH2_ACCESS_TOKEN") or "").strip()
    x_oauth2_client_id = (os.environ.get("X_OAUTH2_CLIENT_ID") or "").strip()
    x_oauth2_client_secret = (os.environ.get("X_OAUTH2_CLIENT_SECRET") or "").strip() or None
    x_oauth2_refresh = (os.environ.get("X_OAUTH2_REFRESH_TOKEN") or "").strip()

    if x_oauth2_access or (x_oauth2_client_id and x_oauth2_refresh):
        target_project = (project_id or os.environ.get("GOOGLE_CLOUD_PROJECT") or DEFAULT_GCP_PROJECT_ID).strip()

        def _persist_rotated(bundle: XOAuth2TokenBundle) -> None:
            if not persist_refresh_secret or not bundle.refresh_token:
                return
            add_gcp_secret_version(
                project_id=target_project,
                secret_name=X_OAUTH2_REFRESH_SECRET_NAME,
                secret_value=bundle.refresh_token,
            )

        publishers["x"] = XOAuth2Publisher(
            access_token=x_oauth2_access or None,
            client_id=x_oauth2_client_id or None,
            client_secret=x_oauth2_client_secret,
            refresh_token=x_oauth2_refresh or None,
            on_token_refresh=_persist_rotated if persist_refresh_secret else None,
        )
    else:
        x_key = (os.environ.get("X_API_KEY") or "").strip()
        x_secret = (os.environ.get("X_API_SECRET") or "").strip()
        x_tok = (os.environ.get("X_ACCESS_TOKEN") or "").strip()
        x_tok_secret = (os.environ.get("X_ACCESS_TOKEN_SECRET") or "").strip()
        if x_key and x_secret and x_tok and x_tok_secret:
            publishers["x"] = XPublisher(
                api_key=x_key,
                api_secret=x_secret,
                access_token=x_tok,
                access_token_secret=x_tok_secret,
            )

    li_tok = (os.environ.get("LINKEDIN_ACCESS_TOKEN") or "").strip()
    li_org = (os.environ.get("LINKEDIN_ORG_ID") or "").strip()
    if li_tok and li_org:
        publishers["linkedin"] = LinkedInPublisher(
            access_token=li_tok,
            organization_id=li_org,
            api_version=(os.environ.get("LINKEDIN_API_VERSION") or DEFAULT_LINKEDIN_API_VERSION).strip(),
        )

    bsky_handle = (os.environ.get("BLUESKY_HANDLE") or "").strip()
    bsky_pass = (os.environ.get("BLUESKY_APP_PASSWORD") or "").strip()
    if bsky_handle and bsky_pass:
        publishers["bluesky"] = BlueskyPublisher(
            handle=bsky_handle,
            app_password=bsky_pass,
            pds_url=(os.environ.get("BLUESKY_PDS_URL") or DEFAULT_BLUESKY_PDS_URL).strip(),
        )

    return publishers


def _run_x_oauth2_auth(
    *,
    project_id: str,
    redirect_uri: str,
    open_browser: bool,
    save_secret: bool,
    timeout_seconds: int = 300,
) -> dict[str, object]:
    client_id = (os.environ.get("X_OAUTH2_CLIENT_ID") or "").strip()
    client_secret = (os.environ.get("X_OAUTH2_CLIENT_SECRET") or "").strip() or None
    if not client_id:
        raise RuntimeError("X_OAUTH2_CLIENT_ID environment variable is required for x-auth.")

    parsed = urllib.parse.urlsplit(redirect_uri)
    if parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost"} or not parsed.port:
        raise ValueError(
            f"x-auth redirect_uri must be a local HTTP callback (e.g. {DEFAULT_X_OAUTH2_REDIRECT_URI}); got {redirect_uri!r}."
        )
    expected_path = parsed.path or "/"
    verifier, challenge = generate_pkce_pair()
    expected_state = secrets.token_urlsafe(24)
    auth_url = build_x_oauth2_authorize_url(
        client_id=client_id,
        redirect_uri=redirect_uri,
        code_challenge=challenge,
        state=expected_state,
    )

    captured: dict[str, str] = {}

    class _CallbackHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            req_parsed = urllib.parse.urlsplit(self.path)
            if req_parsed.path != expected_path:
                self.send_response(404)
                self.end_headers()
                return
            qs = urllib.parse.parse_qs(req_parsed.query)
            if "error" in qs:
                captured["error"] = qs["error"][0]
                captured["error_description"] = qs.get("error_description", [""])[0]
                body = b"<html><body><h2>X authorization declined or failed.</h2><p>You may close this tab.</p></body></html>"
                self.send_response(400)
            else:
                captured["code"] = qs.get("code", [""])[0]
                captured["state"] = qs.get("state", [""])[0]
                body = b"<html><body><h2>HGN Industries X OAuth 2.0 connected.</h2><p>You may close this tab and return to your terminal.</p></body></html>"
                self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return None

    server = http.server.HTTPServer((parsed.hostname, parsed.port), _CallbackHandler)
    try:
        print(f"Open this URL in the browser signed into your X account:\n{auth_url}\n", file=sys.stderr)
        if open_browser:
            webbrowser.open(auth_url)
        deadline = time.monotonic() + timeout_seconds
        while not captured:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"Timed out after {timeout_seconds}s waiting for X OAuth callback.")
            server.timeout = remaining
            server.handle_request()
    finally:
        server.server_close()

    if "error" in captured:
        raise RuntimeError(
            f"X OAuth 2.0 authorization failed: {captured['error']} ({captured.get('error_description', '')})"
        )
    returned_state = captured.get("state", "")
    if not returned_state or not hmac.compare_digest(returned_state, expected_state):
        raise RuntimeError("X OAuth 2.0 state mismatch; aborting code exchange.")
    code = captured.get("code", "").strip()
    if not code:
        raise RuntimeError("X OAuth 2.0 callback omitted authorization code.")

    bundle = exchange_x_oauth2_code(
        client_id=client_id,
        client_secret=client_secret,
        code=code,
        redirect_uri=redirect_uri,
        code_verifier=verifier,
    )
    if not bundle.refresh_token:
        raise RuntimeError(
            "X OAuth 2.0 response omitted refresh_token. Ensure offline.access scope is granted."
        )

    saved_version: str | None = None
    if save_secret:
        saved_version = add_gcp_secret_version(
            project_id=project_id,
            secret_name=X_OAUTH2_REFRESH_SECRET_NAME,
            secret_value=bundle.refresh_token,
        )

    return {
        "status": "authorized",
        "scope": bundle.scope,
        "expiresIn": bundle.expires_in,
        "savedSecretName": X_OAUTH2_REFRESH_SECRET_NAME if save_secret else None,
        "savedSecretVersion": saved_version,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m supervisor.social",
        description="HGN Industries Human-in-the-Loop Social Publisher (X, LinkedIn Org, Bluesky)",
    )
    parser.add_argument("--store", choices=("firestore", "memory"), default="firestore")
    parser.add_argument("--project-id", default=None)
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="List social posts in queue")
    p_list.add_argument("--status", choices=[s.value for s in PostStatus], default=None)
    p_list.add_argument("--channel", choices=("x", "linkedin", "bluesky"), default=None)

    p_show = sub.add_parser("show", help="Show full details of a social post")
    p_show.add_argument("post_id")

    p_draft = sub.add_parser("draft", help="Create a new DRAFT post (never auto-published)")
    p_draft.add_argument("--channel", choices=("x", "linkedin", "bluesky"), required=True)
    p_draft.add_argument("--text", action="append", required=True, help="Repeat --text for threads")

    sub.add_parser("seed-launch", help="Seed Tariffbench MCP launch drafts into Firestore as DRAFT")

    p_approve = sub.add_parser("approve", help="Approve a DRAFT post for publishing")
    p_approve.add_argument("post_id")
    p_approve.add_argument("--approver", required=True)

    p_reject = sub.add_parser("reject", help="Reject a DRAFT or APPROVED post")
    p_reject.add_argument("post_id")
    p_reject.add_argument("--reason", required=True)

    p_pub = sub.add_parser("publish", help="Publish APPROVED post(s) via official APIs")
    p_pub.add_argument("post_id", nargs="?")
    p_pub.add_argument("--all-approved", action="store_true")

    p_digest = sub.add_parser("digest", help="Email pending DRAFT approval digest")
    p_digest.add_argument("--print-only", action="store_true")

    p_xauth = sub.add_parser("x-auth", help="Run interactive X OAuth 2.0 PKCE login and save refresh token")
    p_xauth.add_argument("--redirect-uri", default=DEFAULT_X_OAUTH2_REDIRECT_URI)
    p_xauth.add_argument("--no-browser", action="store_true")
    p_xauth.add_argument("--no-save-secret", action="store_true")

    args = parser.parse_args(argv)
    if args.command == "x-auth":
        result = _run_x_oauth2_auth(
            project_id=_resolve_project_id(args),
            redirect_uri=args.redirect_uri,
            open_browser=not args.no_browser,
            save_secret=not args.no_save_secret,
        )
        print(json.dumps(result, indent=2))
        return 0

    store = _build_store(args)

    if args.command == "list":
        status = PostStatus(args.status) if args.status else None
        posts = store.list_posts(status=status, channel=args.channel)
        print(json.dumps([p.model_dump(mode="json") for p in posts], indent=2))
        return 0

    if args.command == "show":
        print(store.get(args.post_id).model_dump_json(indent=2))
        return 0

    if args.command == "draft":
        now = utc_now_iso()
        post = SocialPost(
            post_id=f"post_{uuid.uuid4().hex[:16]}",
            channel=args.channel,
            segments=tuple(args.text),
            status=PostStatus.DRAFT,
            trigger_kind="manual",
            created_at_utc=now,
            updated_at_utc=now,
        )
        saved, _ = store.create_draft(post)
        print(saved.model_dump_json(indent=2))
        return 0

    if args.command == "seed-launch":
        created = seed_launch_drafts(store)
        print(json.dumps({"createdCount": len(created), "postIds": [p.post_id for p in created]}, indent=2))
        return 0

    if args.command == "approve":
        approved = store.approve(args.post_id, approver=args.approver)
        print(approved.model_dump_json(indent=2))
        return 0

    if args.command == "reject":
        rejected = store.reject(args.post_id, reason=args.reason)
        print(rejected.model_dump_json(indent=2))
        return 0

    if args.command == "publish":
        publishers = _build_publishers_from_env(
            project_id=_resolve_project_id(args),
            persist_refresh_secret=args.store != "memory",
        )
        if args.all_approved:
            approved_posts = store.list_posts(status=PostStatus.APPROVED)
            results = []
            for item in approved_posts:
                published = publish_approved_post(item.post_id, store=store, publishers=publishers)
                results.append(published.model_dump(mode="json"))
            print(json.dumps(results, indent=2))
            return 0
        if not args.post_id:
            parser.error("Provide <post_id> or --all-approved.")
        published = publish_approved_post(args.post_id, store=store, publishers=publishers)
        print(published.model_dump_json(indent=2))
        return 0

    if args.command == "digest":
        drafts = store.list_posts(status=PostStatus.DRAFT)
        if args.print_only:
            print(format_approval_digest(drafts))
            return 0
        smtp_host = (os.environ.get("SMTP_HOST") or "smtp.gmail.com").strip()
        smtp_port = int((os.environ.get("SMTP_PORT") or "587").strip())
        smtp_user = (os.environ.get("SMTP_USERNAME") or "ops@hgn.industries").strip()
        smtp_pass = (os.environ.get("SMTP_PASSWORD") or "").strip()
        from_email = (os.environ.get("DEAD_LETTER_FROM_EMAIL") or smtp_user).strip()
        to_email = (os.environ.get("DEAD_LETTER_EMAIL") or smtp_user).strip()
        if not smtp_pass:
            raise RuntimeError("SMTP_PASSWORD environment variable is required to send approval digest.")
        send_approval_digest_email(
            drafts=drafts,
            smtp_host=smtp_host,
            smtp_port=smtp_port,
            smtp_username=smtp_user,
            smtp_password=smtp_pass,
            from_email=from_email,
            to_email=to_email,
        )
        print(json.dumps({"sent": True, "draftCount": len(drafts), "to": to_email}))
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
