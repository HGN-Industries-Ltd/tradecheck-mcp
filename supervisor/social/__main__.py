from __future__ import annotations

import argparse
import json
import os
import sys
import uuid

from .drafter import format_approval_digest, seed_launch_drafts, send_approval_digest_email
from .models import PostStatus, SocialChannel, SocialPost, utc_now_iso
from .publishers import (
    BlueskyPublisher,
    DEFAULT_BLUESKY_PDS_URL,
    DEFAULT_LINKEDIN_API_VERSION,
    LinkedInPublisher,
    SocialPublisher,
    XPublisher,
    publish_approved_post,
)
from .store import FirestoreSocialStore, InMemorySocialStore, SocialPostStore


def _build_store(args: argparse.Namespace) -> SocialPostStore:
    if args.store == "memory":
        return InMemorySocialStore()
    project_id = args.project_id or os.environ.get("GOOGLE_CLOUD_PROJECT") or "festive-courier-494116-v7"
    return FirestoreSocialStore(project_id=project_id)


def _build_publishers_from_env() -> dict[SocialChannel, SocialPublisher]:
    publishers: dict[SocialChannel, SocialPublisher] = {}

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


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m supervisor.social",
        description="PaidMCP Human-in-the-Loop Social Publisher (X, LinkedIn Org, Bluesky)",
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

    sub.add_parser("seed-launch", help="Seed v0.2.0 launch drafts into Firestore as DRAFT")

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

    args = parser.parse_args(argv)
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
        publishers = _build_publishers_from_env()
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
