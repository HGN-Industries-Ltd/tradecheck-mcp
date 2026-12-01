from __future__ import annotations

import smtplib
import ssl
from collections.abc import Callable, Mapping, Sequence
from email.message import EmailMessage
from typing import Any

from .models import (
    PostStatus,
    SocialChannel,
    SocialPost,
    deterministic_post_id,
    utc_now_iso,
)
from .store import SocialPostStore

_TRACKED_TABLES: tuple[tuple[str, str], ...] = (
    ("sanctions_entries", "UK FCDO & US OFAC sanctions entries"),
    ("cbam_cn_rules", "UK/EU CBAM 2027 CN rules"),
    ("aml_country_risk", "AML/FATF/EU tax country risk records"),
    ("export_control_entries", "UK/EU dual-use export control entries"),
    ("uk_tariff_commodities", "UK Global Tariff commodities"),
    ("us_hts_commodities", "USITC HTS commodities"),
)


def _format_delta(delta: int) -> str:
    return f"+{delta}" if delta > 0 else str(delta)


def draft_from_snapshot_diff(
    *,
    previous_row_counts: Mapping[str, int] | None,
    new_manifest: Mapping[str, Any],
    store: SocialPostStore,
    now_utc: str | None = None,
) -> tuple[SocialPost, ...]:
    if previous_row_counts is None:
        return ()

    new_counts = new_manifest.get("rowCounts")
    sha256 = str(new_manifest.get("sqliteSha256") or "").strip()
    built_at = str(new_manifest.get("builtAtUtc") or utc_now_iso()).strip()
    if not isinstance(new_counts, Mapping) or len(sha256) < 16:
        return ()

    changes: list[tuple[str, str, int, int]] = []
    for table, label in _TRACKED_TABLES:
        old_val = previous_row_counts.get(table)
        new_val = new_counts.get(table)
        if isinstance(old_val, int) and isinstance(new_val, int) and new_val != old_val:
            changes.append((table, label, new_val - old_val, new_val))

    if not changes:
        return ()

    timestamp = now_utc or utc_now_iso()
    short_sha = sha256[:12]
    day = built_at[:10]

    compact_parts = [f"{label}: {_format_delta(delta)} ({total:,})" for _, label, delta, total in changes[:3]]
    compact_summary = "; ".join(compact_parts)

    x_text = (
        f"PaidMCP regulatory snapshot updated ({day}, SHA {short_sha}): "
        f"{compact_summary}. Zero-LLM deterministic MCP (5 free calls/day): https://mcp.hgn.industries"
    )
    if len(x_text) > 280:
        shorter = "; ".join(
            f"{table}: {_format_delta(delta)}" for table, _, delta, _ in changes[:3]
        )
        x_text = (
            f"PaidMCP snapshot updated ({day}, SHA {short_sha}): {shorter}. "
            f"5 free calls/day via Bearer pmcp_trial: https://mcp.hgn.industries"
        )

    bsky_text = (
        f"PaidMCP snapshot updated ({day}, SHA {short_sha}): {compact_summary}.\n\n"
        f"Zero-LLM deterministic MCP (5 free calls/day via Bearer pmcp_trial): "
        f"https://mcp.hgn.industries #MCP #Compliance"
    )
    if len(bsky_text) > 300:
        bsky_text = x_text

    bullet_lines = "\n".join(
        f"- {label}: {_format_delta(delta)} (now {total:,} verified records)"
        for _, label, delta, total in changes
    )
    linkedin_text = (
        f"PaidMCP daily regulatory snapshot updated ({day}).\n\n"
        f"Verified upstream changes captured automatically by our Plane 2 compliance pipeline:\n"
        f"{bullet_lines}\n\n"
        f"Snapshot SHA-256: {short_sha}\n"
        f"Every tool call runs 100% deterministically (zero LLM inference) against this verified read-only SQLite snapshot in London (europe-west2).\n\n"
        f"Try 5 single-tool calls/day free with `Authorization: Bearer pmcp_trial`:\n"
        f"https://mcp.hgn.industries\n\n"
        f"#UKCBAM #RegTech #TradeCompliance #Sanctions #MCP #AIAgents"
    )

    drafts_to_create: tuple[tuple[SocialChannel, tuple[str, ...]], ...] = (
        ("x", (x_text,)),
        ("linkedin", (linkedin_text,)),
        ("bluesky", (bsky_text,)),
    )
    created: list[SocialPost] = []
    for channel, segments in drafts_to_create:
        dedupe_key = f"diff:{sha256[:16]}:{channel}"
        post = SocialPost(
            post_id=deterministic_post_id(dedupe_key),
            channel=channel,
            segments=segments,
            status=PostStatus.DRAFT,
            trigger_kind="regulatory_diff",
            dedupe_key=dedupe_key,
            source_snapshot_sha256=sha256,
            created_at_utc=timestamp,
            updated_at_utc=timestamp,
        )
        saved, is_new = store.create_draft(post)
        if is_new:
            created.append(saved)
    return tuple(created)


def seed_launch_drafts(
    store: SocialPostStore,
    *,
    now_utc: str | None = None,
) -> tuple[SocialPost, ...]:
    timestamp = now_utc or utc_now_iso()
    candidates: tuple[tuple[SocialChannel, tuple[str, ...]], ...] = (
        (
            "x",
            (
                "UK CBAM takes legal effect in 30 days (1 Jan 2027).\n\n"
                "Asking an LLM to guess an 8-digit CN default emission value or an FCDO/OFAC sanctions hit is a compliance liability.\n\n"
                "We built PaidMCP: 20 zero-LLM deterministic compliance MCP tools. Try 5 calls/day free 👇",
                "No signup, no card — paste into Claude Desktop or Cursor:\n\n"
                'url: "https://mcp.hgn.industries/mcp"\n'
                'Authorization: "Bearer pmcp_trial"\n\n'
                "Runs in <50ms on a SHA-256 verified SQLite snapshot updated daily from GOV.UK, FCDO, OFAC & USITC.",
                "Live in v0.2.0 (MCP Registry: io.github.HGN-ind/paid-mcp):\n\n"
                "• UK/EU CBAM 2027 (570 HMRC CN codes)\n"
                "• UK Global Tariff & USITC HTS\n"
                "• UK FCDO & US OFAC sanctions (26k+)\n"
                "• FATF / UK MLR AML risk\n"
                "• Dual-Use export control, FHIR & GPDO",
                "Built for developers & autonomous agent wallets:\n\n"
                "• Free sandbox: Bearer pmcp_trial (5/day)\n"
                "• Agent micropayments: x402 Base USDC ($0.03-$0.07) & Stripe MPP\n"
                "• API keys: $10 (250 calls) or $29/mo (1,500 calls)\n\n"
                "https://mcp.hgn.industries\n"
                "https://github.com/HGN-ind/PaidMCP",
            ),
        ),
        (
            "linkedin",
            (
                "30 days until UK CBAM takes legal effect (1 January 2027).\n\n"
                "If your team or AI agents process imports across iron & steel, aluminium, cement, fertilisers, "
                "or hydrogen above HMRC's £50,000 rolling threshold, you cannot afford an LLM hallucinating an 8-digit CN code or default tCO2e/tonne factor.\n\n"
                "We just launched PaidMCP v0.2.0 (https://mcp.hgn.industries) — a 100% deterministic, zero-LLM "
                "Model Context Protocol (MCP) server hosted in London (europe-west2):\n\n"
                "- UK & EU CBAM: All 570 official HMRC UK CBAM 2027 Force-of-Law default values ingested live from GOV.UK + EU Reg (EU) 2023/956 scope & carbon price relief math\n"
                "- Customs Tariffs: UK Global Online Tariff + USITC HTS MFN/preferential rates & Section 301/232 remedies\n"
                "- Sanctions & AML: 26,000+ live UK FCDO & US OFAC SDN records + Oct 2026 FATF Black/Grey, UK MLR 2017 & EU Tax lists\n"
                "- Strategic Export Control: UK Consolidated List / EU Dual-Use Reg (EU) 2021/821 Annex I (Categories 0-9)\n"
                "- NHS FHIR UK Core, OpenAPI 3.1 & England GPDO 2015 planning checks\n\n"
                "Try 5 live calls/day free right now using `Authorization: Bearer pmcp_trial` in Claude Desktop, Cursor, OpenAI Agents SDK, or curl.\n\n"
                "Catalog & /llms.txt: https://mcp.hgn.industries\n"
                "Open-source repo & examples: https://github.com/HGN-ind/PaidMCP\n\n"
                "#UKCBAM #TradeCompliance #RegTech #MCP #AIAgents #FinTech #SupplyChain #AML",
            ),
        ),
        (
            "bluesky",
            (
                "UK CBAM goes live in 30 days (1 Jan 2027). We shipped PaidMCP v0.2.0: 20 deterministic, zero-LLM MCP compliance tools (570 live HMRC CBAM CN codes, UK/US tariffs, 26k+ FCDO/OFAC sanctions, FATF AML, Dual-Use & GPDO).\n\n"
                "https://mcp.hgn.industries #MCP #UKCBAM #RegTech",
                "Try 5 calls/day free with zero signup:\n"
                "URL: https://mcp.hgn.industries/mcp\n"
                "Header: Authorization: Bearer pmcp_trial\n\n"
                "Paid rails: x402 Base USDC ($0.03-$0.07), Stripe MPP, or $10/$29 Bearer keys.\n"
                "Repo & examples: https://github.com/HGN-ind/PaidMCP #AIAgents",
            ),
        ),
    )

    created: list[SocialPost] = []
    for channel, segments in candidates:
        dedupe_key = f"launch:v0.2.0:{channel}"
        post = SocialPost(
            post_id=deterministic_post_id(dedupe_key),
            channel=channel,
            segments=segments,
            status=PostStatus.DRAFT,
            trigger_kind="launch",
            dedupe_key=dedupe_key,
            created_at_utc=timestamp,
            updated_at_utc=timestamp,
        )
        saved, is_new = store.create_draft(post)
        if is_new:
            created.append(saved)
    return tuple(created)


def format_approval_digest(drafts: Sequence[SocialPost]) -> str:
    lines = [
        f"PaidMCP Social Approval Digest ({len(drafts)} pending draft(s))",
        "Nothing has been published. Review each draft below and approve explicitly before posting.",
        "",
    ]
    for post in drafts:
        lines.append(
            f"=== [{post.channel.upper()}] {post.post_id} (status={post.status.value}, trigger={post.trigger_kind}) ==="
        )
        for idx, segment in enumerate(post.segments, start=1):
            lines.append(f"  Part {idx}/{len(post.segments)} ({len(segment)} chars):")
            lines.append(f"  {segment}")
        lines.append(f"  Approve: python -m supervisor.social approve {post.post_id} --approver Haggi")
        lines.append(f"  Publish: python -m supervisor.social publish {post.post_id}")
        lines.append(f'  Reject:  python -m supervisor.social reject {post.post_id} --reason "not needed"')
        lines.append("")
    return "\n".join(lines)


def send_approval_digest_email(
    *,
    drafts: Sequence[SocialPost],
    smtp_host: str,
    smtp_port: int,
    smtp_username: str,
    smtp_password: str,
    from_email: str,
    to_email: str,
    smtp_factory: Callable[[str, int, float], Any] | None = None,
) -> None:
    if not drafts:
        return
    msg = EmailMessage()
    msg["From"] = from_email
    msg["To"] = to_email
    msg["Subject"] = f"[PaidMCP Social] {len(drafts)} draft(s) awaiting approval"
    msg.set_content(format_approval_digest(drafts))

    factory = smtp_factory or (
        lambda host, port, timeout: smtplib.SMTP(host, port, timeout=timeout)
    )
    tls_context = ssl.create_default_context()
    with factory(smtp_host, smtp_port, 15.0) as smtp:
        smtp.starttls(context=tls_context)
        smtp.login(smtp_username, smtp_password)
        smtp.send_message(msg)
