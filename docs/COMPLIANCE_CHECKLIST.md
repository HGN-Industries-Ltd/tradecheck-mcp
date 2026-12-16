# Tariffbench MCP (formerly TradeCheck MCP / `PaidMCP`) — Compliance Checklist

**Entity:** HGN Industries Ltd (Registered in Scotland, Company No. `SC910709`)  
**Product / Domain:** Tariffbench MCP (formerly TradeCheck MCP) — Deterministic UK & Global Trade Compliance MCP Server (`https://mcp.hgn.industries`)  
**Stack:** Cloud Run + Cloudflare Edge + x402 Base USDC (`0x626e...`) + Stripe MPP/Checkout  
**Last Updated:** 2026-12-16

**Related Existing Docs:**
- Master Company Checklist: [HGN Industries Ltd Compliance Checklist](file:///D:/Projects/HGN%20Industries%20Ltd/COMPLIANCE_CHECKLIST.md)
- [SECURITY_AUDIT_CHECKLIST.md](file:///D:/Projects/PaidMCP/docs/SECURITY_AUDIT_CHECKLIST.md)
- [LAUNCH_RUNBOOK.md](file:///D:/Projects/PaidMCP/docs/LAUNCH_RUNBOOK.md)
- [SECURITY.md](file:///D:/Projects/PaidMCP/SECURITY.md)

---

## Imminent Deadlines (Before / On 1 Jan 2027)

> [!WARNING]
> - **[COMP-TC-28]** Publish updated SHA-256 SQLite snapshots on **1 Jan 2027** (UK CBAM commencement, 2027 UK/EU commodity code revisions, expiring UK duty suspensions).
> - **[COMP-TC-32]** Replace `"Cancel anytime via billing email"` on the $29/mo Pro plan **before 1 Jan 2027** with 1-click online Stripe Billing Portal cancellation + checkout B2B attestation (UK DMCC Act / SCRs 2026).

---

## Product-Specific Compliance (Phase 6 — Tariffbench MCP)

- [x] **[COMP-TC-27] Enforce US 19 U.S.C. § 1641 Customs-Business Boundary:** Restrict `tariff_lookup` and `freight_landed_cost` strictly to deterministic lookups/math on user-supplied commodity/HTS codes (never classifying client merchandise for US entry, per CBP Ruling H290535), clearly label 4-code Preview Tariff and UK entity datasets, and state HGN is not a licensed customs broker. *(Verified across `src/compliance/attributions.ts`, `src/packs/tariff/*`, `src/packs/sanctions/*`, `/terms`, `/try`, `/llms.txt`, `README.md`, and `tests/compliance/domain_compliance.test.ts`.)*
- [ ] **[COMP-TC-28] Deploy 1 Jan 2027 UK CBAM & Tariff Code Snapshot Cutover:** Publish updated SHA-256 SQLite snapshots on 1 Jan 2027 reflecting UK CBAM commencement, 2027 UK/EU commodity code revisions, and expiring UK duty suspensions, binding accuracy disclaimers strictly to `snapshot_sha256` and build timestamps. *(Code readiness implemented & tested: `validity_end_date` schema/capture in `src/storage/schema.sql`, `snapshot_store.ts`, `supervisor/upstream_sources.py`, `snapshot_builder.py`, `supervisor/cutover_2027.py`, `supervisor/tests/test_cutover_2027.py`, and Section 5 of `docs/LAUNCH_RUNBOOK.md`. **[CALENDAR-GATED 1 JAN 2027]:** Rebuild & publish live 2027 production snapshot on 2027-01-01.)*
- [x] **[COMP-TC-29] Add Mandatory OGL & Verbatim FATF CC BY 4.0 Attributions:** Display Open Government Licence v3.0 / Crown copyright notices for HMRC, FCDO, Companies House, GPDO, and NHS datasets; omit the FATF logo; cite `[FATF (Oct 2026), title, URL (accessed date)]`; and embed FATF's mandatory verbatim adaptation disclaimer on `aml_country_risk` docs and outputs. *(Verified in `src/compliance/attributions.ts`, all 7 packs, `/terms`, `/status`, `/llms.txt`, `README.md`, and compliance tests.)*
- [x] **[COMP-TC-30] Enforce SNOMED CT Territorial Licensing & Non-Clinical Disclaimers:** Restrict `validate_fhir_ukcore` to SNOMED International Member Territories (flowing down NHS TRUD UKTC Affiliate sub-licence terms) or register via MLDS and pay Non-Member Territory / web-deployment fees, and attach an explicit non-clinical, non-medical-device syntactic validation disclaimer. *(Enforced via `isSnomedMemberTerritory` / `SnomedTerritoryLicenseError` in `src/compliance/attributions.ts`, `src/packs/validate/*`, zero-billed `middleware.ts` precheck, `/terms`, `/llms.txt`, and `README.md`.)*
- [x] **[COMP-TC-31] Add US FCRA Non-CRA Prohibition & Indemnity:** Add an explicit Fair Credit Reporting Act (`15 U.S.C. § 1681`) disclaimer, Acceptable Use prohibition, and customer indemnity barring use of `sanctions_screen_*` or `uk_entity_compliance_check` for consumer credit, employment, tenant, or insurance eligibility. *(Implemented in `src/packs/sanctions/*`, `/terms` Secs 2/4/7, `/try`, `/llms.txt`, `README.md`, and verified in tests.)*
- [x] **[COMP-TC-32] Replace Email-Only Cancellation Before 1 Jan 2027 & Align MCP OAuth 2.1:** Replace `"Cancel anytime via billing email"` on the $29/mo Pro plan before 1 Jan 2027 with 1-click online Stripe Billing Portal cancellation plus a checkout B2B attestation (complying with UK DMCC Act / SCRs 2026 rules carrying up to 10% turnover CMA fines), and align any OAuth layer with the 2026-07-28 MCP spec (RFC 9728 Protected Resource Metadata, RFC 8707 audience binding, zero token passthrough, PKCE S256, RFC 9207 `iss`, and CIMD instead of deprecated DCR). *(Implemented in `src/server/billing_pages.ts`, `http_server.ts` `/checkout`, `/billing`, `POST /billing/portal`, `src/auth/mcp_oauth.ts`, `/.well-known/oauth-protected-resource`, `tests/auth/mcp_oauth.test.ts`, and `tests/server/billing_and_checkout.test.ts`. **[DEPLOY REQUIRED BEFORE 1 JAN 2027]:** Deploy branch to Cloud Run and toggle Stripe Customer Portal + `STRIPE_BILLING_PORTAL_URL` in production.)*

---

## Product Brand, Trademark & Stablecoin Tax (Phases 2 & 3)

- [ ] **[COMP-IP-07] Resolve "TradeCheck" Software Trademark Overlap:** Obtain IP clearance or adopt a distinct brand prefix for Tariffbench MCP (formerly TradeCheck MCP) to avoid software trademark conflict with Euronext N.V.'s registered TRADECHECK mark and Singapore TM 40202117116Q. *(Code, UI, MCP metadata, headers, emails, and docs renamed to Tariffbench MCP with legacy tradecheck_trial / checkout metadata compatibility. [FOUNDER ACTION]: Run final UKIPO/USPTO Class 9 & 42 register check, then rename GitHub repo HGN-Industries-Ltd/tradecheck-mcp -> tariffbench-mcp and update MCP Registry io.github.HGN-ind/..., Glama listing, and Cloud Run Job GITHUB_REPO.)*
- [x] **[COMP-TAX-13] Automate x402 Base USDC GBP Tax Ledgers:** Record spot GBP values and timestamps for every x402 Base USDC receipt on Tariffbench MCP (`0x626e...`), accounting for chargeable cryptoasset disposals through 31 March 2027 and transitioning to UK Corporation Tax Loan Relationship accounting on 1 April 2027. *(Implemented in `src/payments/ledger.ts`, `middleware.ts`, `x402_tax_ledger.ts`, `scripts/export_x402_gbp_tax_ledger.mjs`, `docs/x402_fx_usd_gbp.example.csv`, and `tests/payments/x402_tax_ledger.test.ts`.)*

---

## Cross-Cutting Company Requirements (Tariffbench MCP Actions)

> See [HGN Industries Ltd Compliance Checklist](file:///D:/Projects/HGN%20Industries%20Ltd/COMPLIANCE_CHECKLIST.md) for full entity-level governance details.

- [x] **[COMP-CORP-03] UK Corporate Disclosures (Web & Outbound Email):** Display `"HGN Industries Ltd (Registered in Scotland, Company No. SC910709) - Office 857, 18 Young Street, Unit LGE, Edinburgh, EH2 4JB, United Kingdom"` alongside active Privacy Policy and Terms of Use links in `mcp.hgn.industries` footer and all outbound billing/transactional emails. *(Updated `src/server/site_chrome.ts`, `checkout_success_page.ts`, and `src/payments/key_email_sender.ts`; verified by tests.)*
- [ ] **[COMP-CORP-04] IP Assignment & Governing Law:** Ensure pre-1 Dec 2026 Tariffbench MCP codebases and domains are included in HGN's written Founder IP Assignment and set explicit Scots law (or English law) governing-law clauses across Tariffbench MCP Terms. *(Scots law clause active on `/terms`; **[FOUNDER SIGNATURE]:** Sign `HGN Industries Ltd/compliance/governance/FOUNDER_IP_ASSIGNMENT_DRAFT.md` after solicitor review.)*
- [x] **[COMP-IP-11] CI/CD SBOM & Copyleft License Gates:** Generate machine-readable SPDX or CycloneDX SBOMs + NOTICE files in CI/CD for this repository; block AGPLv3, SSPL, and BSL 1.1 dependencies in the SaaS/MCP backend. *(Implemented `scripts/check_sbom_and_licenses.mjs`, `.github/workflows/ci.yml` gate, and `tests/compliance/sbom_gate.test.ts` — 0 blocked dependencies across all npm & supervisor packages.)*
- [ ] **[COMP-TAX-14] Corporate IRS Form W-8BEN-E:** Verify HGN's signed Form W-8BEN-E (Corporation, Active NFFE, 10-digit HMRC Corporation Tax UTR as Foreign TIN—never Companies House SC910709—and US-UK Tax Treaty Article 7/12 LOB 0% claim) is filed with Stripe and US enterprise accounts to prevent 30% US withholding. *(**[FOUNDER ACTION]:** Submit signed W-8BEN-E once 10-digit HMRC CT UTR arrives; see `HGN Industries Ltd/compliance/tax/W8BENE_FILING_PACK.md`.)*
- [ ] **[COMP-TAX-15] US State Economic Nexus Tracking:** Configure Stripe Tax to monitor state-by-state economic and physical sales-tax nexus for Tariffbench MCP subscriptions/API usage. *(**[FOUNDER ACTION]:** Enable in Stripe Dashboard per `STRIPE_NEXUS_AND_EU_VAT_RUNBOOK.md`.)*
- [ ] **[COMP-TAX-17] EU VIES Reverse Charge & Non-Union OSS:** Validate EU B2B VAT IDs on VIES for 0% reverse-charge SaaS invoicing; register for EU Non-Union One-Stop Shop (OSS) or use a Merchant of Record prior to the first EU B2C digital subscription sale. *(**[FOUNDER ACTION]:** Operational / Stripe Tax UI prior to EU B2C subscriptions.)*
- [x] **[COMP-PRIV-19] UK DUAA 2025 Complaints Procedure:** Add the mandatory post-19 June 2026 Data Protection Complaints Procedure (30-day acknowledgment, prompt outcome response, and updated ICO Manchester head-office address) to `mcp.hgn.industries/privacy`. *(Updated `src/server/privacy_page.ts`; verified by `tests/compliance/web_compliance.test.ts`.)*
- [x] **[COMP-PRIV-20] Cookie Consent & DSAR Workflows:** Deploy zero non-essential cookies or serve strict prior opt-in banners to EU/EEA visitors (and UK visitors for any advertising/mixed-purpose tags, £17.5M / 4% PECR cap) and support DUAA stop-the-clock DSAR timelines. *(Zero cookies/trackers + DUAA stop-the-clock DSARs documented in `src/server/privacy_page.ts`.)*
- [x] **[COMP-PRIV-21] Transatlantic Subprocessor Transfers:** Verify active EU-US Data Privacy Framework + UK Extension certifications—or execute dual-regime 2021 EU SCCs + UK Addendum/IDTA backed by a UK "data protection test" transfer risk assessment—for all Tariffbench MCP US subprocessors (GCP/Cloud Run, Cloudflare, Stripe). *(DPF + UK Extension & executed DPAs for GCP, Cloudflare, Stripe, and Resend verified & archived Dec 2026; updated in `src/server/privacy_page.ts`.)*
- [ ] **[COMP-PRIV-22] EU GDPR Art. 27 Representative & RoPA:** List HGN's EU GDPR Article 27 Representative contact details in `mcp.hgn.industries/privacy` and keep Tariffbench MCP included in HGN's Article 30 RoPA before actively targeting EU customers. *(Tariffbench MCP recorded in master RoPA & honest pending Art. 27 notice published in `/privacy`; **[FOUNDER ACTION]:** Appoint EU Art. 27 Rep in writing prior to active EU consumer targeting.)*
