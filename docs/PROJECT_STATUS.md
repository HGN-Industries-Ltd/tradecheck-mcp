# Tariffbench MCP — Project Status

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
  - Daily schedule: `03:00 UTC`. Verified unattended scheduled run `paidmcp-supervisor-4gf4v` (`2026-12-09T03:01:26Z`) exited `0` (`1/1`, `SNAPSHOT_PUBLISHED`), detecting `+33` UK FCDO/US OFAC sanctions entries and queueing 3 approval-gated social drafts.
  - Live verified SQLite snapshot: `builtAtUtc: 2026-12-09T03:00:34Z`, `sqliteSha256: ded60c928a3e7c5f788958d00ddf61083e6c7371004195fd0031fe489d2e0499` (`571` UK CBAM CN rules, `26,073` sanctions entries / `34,657` aliases, `60` AML countries, `35` export control entries, `27` CN correlations).

---

## 2. CI & Verification Baseline
- `.github/workflows/ci.yml` runs:
  - `plane1-node`: `npm run typecheck`, `npm run build`, `npm test`, `npm audit --omit=dev --audit-level=moderate`
  - `plane2-python`: `pytest supervisor/tests`
  - `docker-builds`: clean-checkout Plane 1 `/health` + `/ready` smoke test and clean-checkout Plane 2 in-container `npm run typecheck && npm test && pytest supervisor/tests` smoke test.

---

## 3. Growth & Operations State
- **GSC Sitemap:** Active (`sc-domain:hgn.industries`).
- **Email Deliverability DNS (`hgn.industries`):** Verified `2026-12-09` — `MX smtp.google.com`, `SPF v=spf1 include:_spf.google.com -all`, 2048-bit RSA `google._domainkey` DKIM, `DMARC p=reject` (Cloudflare reporting); `0` transactional bounces since Phase 5 deploy.
- **Open Directory Submissions:** `punkpeye/awesome-remote-mcp-servers#6801` (PR, OPEN — bot flagged auth marker mismatch + Glama backlink requirement), `punkpeye/awesome-mcp-servers#21397` (PR, OPEN — Glama badge check passed), `xpaysh/awesome-x402#2453` (PR, OPEN), `chatmcp/mcpso#8744` (Issue, OPEN).
- **Outbound Email:** Paused from `2026-12-06` (~7-day `ops@hgn.industries` warmup window; 14 Gmail drafts retained untouched in Drafts awaiting explicit reinstatement).

---

## 4. Lifecycle Sign-Off & Post-Canary Backlog
- **Phase 5 (`GO`, 2026-12-08):** Live `$10` Credit Pack E2E drill passed end-to-end (`cs_live_b0HlQ4D7Zc7DR9PqYpIPpjYuHXvsFbrxsg4fJU9kNgj5pe6uK3DPMPjoKl`, `re_3UkXeG209Bk5gWYX0HqW1QQi`, post-refund `HTTP 402` key revocation verified, `0` Cloud Run errors).
- **Phase 6 (`STABLE`, 2026-12-09):** 24h `paidmcp-api-00023-fcg` canary (`0` errors, `0` `5xx`), 48h Stripe webhooks (`11/11` `HTTP 200`), unattended `paidmcp-supervisor-4gf4v` (`1/1`) + hot-reload (`ded60c928a3e...`), and `hgn.industries` email DNS (`SPF -all` / `DKIM` / `DMARC p=reject`) all verified.

### Optional Post-Canary Next Steps
1. Unblock `punkpeye/awesome-remote-mcp-servers#6801` (reconcile auth marker + Glama connector backlink) when ready.
2. Review/approve the 3 `2026-12-09` `+33 sanctions` social drafts (`post_39970602634df4d1290b`, `post_e5d2f2369be6142618c4`, `post_22edd16b8f4d0eb95005`) if desired.
3. Unpause and send the 14 UK B2B pilot Gmail drafts in `ops@hgn.industries` upon explicit user approval (~`2026-12-13`).
