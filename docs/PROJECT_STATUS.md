# TradeCheck MCP — Project Status

**Last Updated:** 2026-12-08 (UTC)
**Operator:** HGN Industries Ltd (United Kingdom) · Support: `ops@hgn.industries`
**Public Origin:** `https://mcp.hgn.industries`
**Lifecycle Gate:** See [docs/phases/PHASE_GATE_LOG.md](phases/PHASE_GATE_LOG.md)

---

## 1. Live Production Topology (`europe-west2`)
- **Edge Proxy:** Cloudflare Worker `paidmcp-edge-proxy` enforcing `x-edge-secret` origin verification (`15dae45`).
- **Plane 1 (Cloud Run Service `paidmcp-api`):**
  - Active revision prior to legal-pages deploy: `paidmcp-api-00020-8tj` (pending update for `/terms`, `/refunds`, `/support`).
  - Serves 20 deterministic, zero-LLM MCP compliance tools across 7 packs (`tariff`, `validate`, `sanctions`, `planning`, `cbam`, `aml`, `export_control`).
  - Public routes: `/`, `/try`, `/uk-cbam-2027`, `/privacy`, `/terms`, `/refunds`, `/support`, `/llms.txt`, `/sitemap.xml`, `/robots.txt`, `/health`, `/ready`, `/mcp`.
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

## 4. Open Milestones
1. Deploy `/terms`, `/refunds`, `/support` to `paidmcp-api` and pass live desktop (`1280x800`) + mobile (`375px`) browser QA (closes Phase 4).
2. Execute live Stripe `$1` / real-money checkout-to-refund E2E drill and record Stripe event/refund IDs (closes Phase 5).
3. Confirm unattended `2026-12-09 03:00 UTC` `paidmcp-supervisor` scheduled execution + `ops@hgn.industries` `SPF`/`DKIM`/`DMARC` readiness before reinstating outreach (Phase 6 canary exit).
