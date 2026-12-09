# SaaS Phase Gate Log — TradeCheck MCP (HGN Industries Ltd)

**Current Phase:** Phase 6 — Launch, Canary & Retro (STABLE — Lifecycle Complete)
**Updated:** 2026-12-09

| Phase | Owner / Mode | Artifact | Status | Gate Date & Waiver / Evidence Notes |
| :--- | :--- | :--- | :--- | :--- |
| 0. Discovery & Wedge | Strategist | [RESEARCH_BRIEF.md](../RESEARCH_BRIEF.md) | GO (Legacy Waiver — Backfilled) | 2026-12-08: Pre-ledger MVP wedge & pricing locked before formal `docs/phases/` adoption (UK/US trade compliance + UK CBAM 2027, Free sandbox / `$10` Credit Pack / `$29/mo` Pro / x402 / Stripe MPP). |
| 1. Architecture & Threat Review | Principal Eng | [AGENTS.md](../../AGENTS.md) · [SECURITY_AUDIT_CHECKLIST.md](../SECURITY_AUDIT_CHECKLIST.md) | GO (Legacy Waiver — Backfilled) | 2026-12-08: Dual-plane zero-LLM Plane 1 (`paidmcp-api`) + Cloud Run Job Plane 2 (`paidmcp-supervisor`), Cloudflare edge origin secret (`15dae45`), Firestore replay stores (`5aaacfa`), strict Stripe cross-product checkout allowlist (`c21d8c7`), dedicated `PAIDMCP_STRIPE_SECRET_KEY` (`af73893`). Verified 2026-12-09: `hgn.industries` MX `smtp.google.com`, SPF `-all`, 2048-bit `google._domainkey` DKIM, DMARC `p=reject` (Cloudflare `rua`). |
| 2. UX & Anti-Slop Design | Staff Designer | `src/server/*_page.ts` · `src/server/site_chrome.ts` · `src/server/status_page.ts` · `src/server/legal_pages.ts` | PASS (UI & Legal Hardened) | 2026-12-08: Public routes `/`, `/try`, `/uk-cbam-2027`, `/privacy`, `/terms`, `/refunds`, `/support`, `/llms.txt`, `/sitemap.xml` with zero-JS/hash-pinned CSP (`default-src 'none'`). Hardened 2026-12-09 (`6a96bbb`): `/status` dashboard, unified nav/footer across all 8 HTML routes, `>= 44px` touch targets, Companies Act 2006 (`SC910709`), Scots law, UCTA 1977, UK GDPR. |
| 3. Vertical-Slice Build | Builder + TDD | [PROJECT_STATUS.md](../PROJECT_STATUS.md) | DONE | 2026-12-08: 20 deterministic MCP tools across 7 packs; Vitest, Pytest, `tsc --noEmit`, and Plane 1 + Plane 2 Docker CI smoke tests green (`37de4c4`). |
| 4. Adversarial Code, Sec & QA | Reviewer + QA | Gate Ledger | PASS | 2026-12-08: Code/security P0–P2 audit (`5aaacfa`), cross-product webhook isolation (`c21d8c7`), and live desktop (`1280x800`) + mobile (`375x812`) browser QA across all 7 HTML routes (`/`, `/try`, `/uk-cbam-2027`, `/privacy`, `/terms`, `/refunds`, `/support`) passed with `0` console/network errors and `0px` horizontal overflow after fixing `.snippets` grid width in `ae3bf63`. |
| 5. Pre-Flight & Live `$1` Drill | Lead SaaS Eng | [LAUNCH_RUNBOOK.md](../LAUNCH_RUNBOOK.md) | GO | 2026-12-08: Pre-flight infra/CI/deploys green + live `$10` Credit Pack E2E drill passed (`session: cs_live_b0HlQ4D7Zc7DR9PqYpIPpjYuHXvsFbrxsg4fJU9kNgj5pe6uK3DPMPjoKl`, `pi_3UkXeG209Bk5gWYX07OpfIr1`, `ch_3UkXeG209Bk5gWYX093UBN2v`, `evt_1UkXeJ209Bk5gWYX9QFk174R`, settlement `ak_cf6e56fa60b6_7ab247db`, `SnapshotMissError` `X-TradeCheck-Billed: false`, one-time reveal replay non-leak `HTTP 200`, refund `re_3UkXeG209Bk5gWYX0HqW1QQi`, `evt_3UkXeG209Bk5gWYX0b4o7uG6`, post-refund `HTTP 402` revocation, `0` Cloud Run errors). |
| 6. Launch, Canary & Retro | Ops + EM | [PROJECT_STATUS.md](../PROJECT_STATUS.md) | STABLE | 2026-12-09: Canary telemetry green across 24–48h window — `paidmcp-api-00023-fcg` recorded 0 `ERROR` logs and 0 HTTP `5xx` (24h); 11/11 `POST /webhooks/stripe` returned HTTP `200` (48h); unattended daily cron `paidmcp-supervisor-4gf4v` exited `0` at `2026-12-09T03:01:26Z` (`1/1`) and Plane 1 hot-reloaded snapshot `2026-12-09T03:00:34Z` (`sqliteSha256` `ded60c928a3e7c5f788958d00ddf61083e6c7371004195fd0031fe489d2e0499`, +33 UK FCDO/US OFAC sanctions entries -> 26,073); `hgn.industries` MX/SPF (`-all`)/DKIM/DMARC (`p=reject`) verified; 0 transactional bounces since Phase 5 deploy; zero idle relational DB compute (GCS read-only SQLite + Firestore). Outbound outreach remains paused until ~2026-12-13 (14 drafts untouched). |

---

## Phase 6 Canary Retrospective (2026-12-09)

- **Bugs Caught Late (vs Early):**
  - Plane 2 Docker image omitted `infra/`, discovered on first live Cloud Run Job failure (`paidmcp-supervisor-rx4gk`) -> fixed in `37de4c4` with clean-checkout Docker CI smoke test.
  - Shared Stripe account cross-product checkout leakage caught in pre-launch audit -> fixed via strict PaymentLink/Price/app metadata allowlist (`c21d8c7`) + dedicated `PAIDMCP_STRIPE_SECRET_KEY` (`af73893`).
  - `375px` mobile horizontal overflow on `/` code snippets caught in live browser QA -> fixed (`ae3bf63`) and enforced across all 8 HTML pages (`6a96bbb`).
  - PowerShell `curl.exe` line-array `.Contains()` false negatives during live smoke verification -> standardized on `(curl.exe -sS --compressed ...) -join "`n"`.
- **What Worked Smoothly:**
  - Zero-LLM Plane 1 + GCS SHA-256 SQLite snapshot hot-reload (zero downtime, zero idle DB wakeups, clean `2026-12-09T03:00:34Z` refresh).
  - Live `$10` real-money Stripe checkout -> one-time key reveal -> unbilled `SnapshotMissError` -> refund -> webhook key revocation (`HTTP 402`) passed end-to-end on first attempt.
  - Approval-gated Plane 2 social digest surfaced `+33` sanctions entries as X/LinkedIn/Bluesky drafts without unsolicited publishing.
- **Durable Guardrails Codified:**
  - Clean-checkout Plane 1 & Plane 2 Docker CI smoke tests (`.github/workflows/ci.yml`).
  - Shared zero-JS, hash-pinned CSP chrome (`src/server/site_chrome.ts`, `LANDING_PAGE_CSS`) across all 8 HTML routes.
  - Exhaustive UK statutory legal & privacy baseline (`SC910709`, Scots law, UCTA 1977, UK GDPR Art. 6(1), on-request B2B DPA, automatic refund/chargeback key revocation).
