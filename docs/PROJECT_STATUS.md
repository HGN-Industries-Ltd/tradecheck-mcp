# TradeCheck MCP — Project Status

**Last Updated:** 2026-12-09 (UTC)
**Operator:** HGN Industries Ltd (Scotland, Company No. `SC910709`, Edinburgh, UK) · Support: `ops@hgn.industries`
**Public Origin:** `https://mcp.hgn.industries`
**Lifecycle Gate:** See [docs/phases/PHASE_GATE_LOG.md](phases/PHASE_GATE_LOG.md)

---

## 1. Live Production Topology (`europe-west2`)
- **Edge Proxy:** Cloudflare Worker `paidmcp-edge-proxy` enforcing `x-edge-secret` origin verification (`15dae45`).
- **Plane 1 (Cloud Run Service `paidmcp-api`):**
  - Active revision: `paidmcp-api-00023-fcg` (`plane1:6a96bbb`).
  - UI & Legal Release (`2026-12-09`): Added styled `/status` dashboard, unified primary top-nav + footer across all 8 HTML pages, crisp 3-button hero + dedicated Pricing cards on `/`, flush `/try` card actions, balanced 3-column `/uk-cbam-2027` form, `>= 44px` touch targets, and full UK Companies Act 2006 (`SC910709`), Scots law, UCTA 1977, and UK GDPR disclosures. Verified live across desktop (`1280x800`) and mobile (`375x812`) with `0` console/network errors and `0px` horizontal overflow.
  - Serves 20 deterministic, zero-LLM MCP compliance tools across 7 packs (`tariff`, `validate`, `sanctions`, `planning`, `cbam`, `aml`, `export_control`).
  - Public routes: `/`, `/try`, `/uk-cbam-2027`, `/status`, `/privacy`, `/terms`, `/refunds`, `/support`, `/llms.txt`, `/sitemap.xml`, `/robots.txt`, `/health`, `/ready`, `/mcp`.
  - Cross-instance replay protection backed by Firestore (`x402_replay_guard`, `stripe_spt_replay:*`).
  - Billing isolation: strict Stripe Checkout PaymentLink/Price/app metadata allowlist (`c21d8c7`) + dedicated `PAIDMCP_STRIPE_SECRET_KEY` (`af73893`).
- **Plane 2 (Cloud Run Job `paidmcp-supervisor`):**
  - Active image: `europe-west2-docker.pkg.dev/festive-courier-494116-v7/paidmcp/plane2-supervisor:37de4c4`.
  - Daily schedule: `03:00 UTC`. Verified live run `paidmcp-supervisor-cnkr7` exited `0` (`SNAPSHOT_PUBLISHED`).
  - Live verified SQLite snapshot: `builtAtUtc: 2026-12-08T07:54:46Z`, `sqliteSha256: f0f4cdb294acf894c9aed0dcc1e9f8fa3eb14d6b9fae35178bee3f2e9c5f359f` (`571` UK CBAM CN rules, `26,040` sanctions entries / `34,657` aliases, `60` AML countries, `35` export control entries, `27` CN correlations).

---

## 2. CI & Verification Baseline
- `.github/workflows/ci.yml` runs:
  - `plane1-node`: `npm run typecheck`, `npm run build`, `npm test`, `npm audit --omit=dev --audit-level=moderate`
  - `plane2-python`: `pytest supervisor/tests`
  - `docker-builds`: clean-checkout Plane 1 `/health` + `/ready` smoke test and clean-checkout Plane 2 in-container `npm run typecheck && npm test && pytest supervisor/tests` smoke test.

---

## 3. Growth & Operations State
- **GSC Sitemap:** Active (`sc-domain:hgn.industries`).
- **Open Directory PRs:** `punkpeye/awesome-remote-mcp-servers#6801`, `punkpeye/awesome-mcp-servers#21397`, `xpaysh/awesome-x402#2453`, `chatmcp/mcpso#8744`.
- **Outbound Email:** Paused from `2026-12-06` (~7-day `ops@hgn.industries` warmup window; 14 Gmail drafts retained untouched in Drafts awaiting explicit reinstatement).

---

## 4. Phase 5 Sign-Off & Open Phase 6 Milestones
- **Phase 5 (`GO`, 2026-12-08):** Live `$10` Credit Pack E2E drill passed end-to-end (`cs_live_b0HlQ4D7Zc7DR9PqYpIPpjYuHXvsFbrxsg4fJU9kNgj5pe6uK3DPMPjoKl`, `re_3UkXeG209Bk5gWYX0HqW1QQi`, post-refund `HTTP 402` key revocation verified, `0` Cloud Run errors).
1. Confirm unattended `2026-12-09 03:00 UTC` `paidmcp-supervisor` scheduled execution + `ops@hgn.industries` `SPF`/`DKIM`/`DMARC` readiness before reinstating outreach (Phase 6 canary exit).
