# PaidMCP — Phased Implementation Plan

> **Execution Contract:** This specification is designed for autonomous, file-by-file execution via `/goal` without human supervision. Every task defines exact file paths, TypeScript/Zod or Python/Pydantic v2 contracts, fail-fast error handling (Dune Code Quality per [`AGENTS.md`](AGENTS.md)), Red-Green-Refactor TDD gates, and shell verification commands.

---

## 0. Locked Architecture & Design Decisions

Locked via `/grill-me` specification interview on 2026-11-29:

| Decision | Locked Specification |
| :--- | :--- |
| **Vertical Architecture** | **Modular Multi-Pack Engine** (`ACTIVE_PACKS` env var: `all` or comma-separated subset of `tariff,validate,sanctions,planning`). One codebase deploys either as a single unified MCP server (8 crisp tools total) or per-pack Cloud Run services/subdomains (`tariff.`, `validate.`, `sanctions.`, `planning.`). |
| **Pack 1 (`tariff`)** | **UK/US Harmonized Tariff & Freight Duty Engine** — UK Global Online Tariff API v2 (`trade-tariff.service.gov.uk/api/v2`, OGL v3.0) + USITC HTS REST API (`hts.usitc.gov/reststop`) + Chapter 99 Section 301/232 surcharge table. Tools: `tariff_lookup` (`$0.03`), `freight_landed_cost` (`$0.07`). |
| **Pack 2 (`validate`)** | **Strict OpenAPI 3.1 & HL7 FHIR R4 / NHS UK Core Validator** — Official OpenAPI 3.1.0 JSON Schema + HL7 FHIR R4 & NHS England UK Core R4 rules (Mod-11 NHS Number, ODS codes, SNOMED CT/dm+d coding bindings). Tools: `validate_openapi_31` (`$0.03`), `validate_fhir_ukcore` (`$0.06`). |
| **Pack 3 (`sanctions`)** | **UK FCDO Sanctions, US OFAC SDN & UK Companies House Cross-Check** — FCDO UK Sanctions List CSV (`sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv`, replacing retired OFSI list) + US OFAC SDN (`SDN.CSV`/`ALT.CSV`/`ADD.CSV`) + Companies House Basic Company Data snapshot. Tools: `sanctions_screen_entity` (`$0.03`), `uk_entity_compliance_check` (`$0.07`). |
| **Pack 4 (`planning`)** | **England GPDO 2015 Permitted Development & Setback Calculator** — Statutory SI 2015/596 Schedule 2 Part 1 (Class A enlargements, Class B roof additions, Class E outbuildings, Article 2(3) conservation constraints). Tools: `gpdo_class_a_rear_extension` (`$0.03`), `gpdo_outbuilding_and_loft_check` (`$0.06`). |
| **Hybrid Payment Rails** | **All 3 rails active in parallel:** (1) **x402** USDC on Base (`eip155:8453`) via Coinbase CDP Facilitator (`PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE`), (2) **Stripe MPP** via `mppx` + `stripe` (`WWW-Authenticate` SPT 402 challenge + `Payment-Receipt` + `Accept: text/html` 303 redirect to Stripe Checkout), (3) **MCP Marketplace** (`x-mcp-license-key`, 85% rev share, `$29/mo` for 1,500 calls/mo). |
| **Pricing Tiers** | Tier 1 standard lookups/checks: `$0.03/call`. Tier 2 multi-rule/landed-cost/cross-check engines: `$0.06–$0.07/call`. Monthly subscription: `$29/mo` (1,500 calls/mo). Discovery (`GET /health`, `GET /llms.txt`, MCP `initialize`/`ping`/`tools/list`) is unauthenticated and free; only `tools/call` triggers HTTP 402. |
| **Local Data Store** | **Read-only SQLite snapshot** opened with Node 22 built-in `node:sqlite` (`DatabaseSync`, `{ readOnly: true }`) — zero `node-gyp`/C++ build toolchain on Windows or `node:22-alpine`. Bundled at `/app/data/paidmcp.sqlite` with SHA-256 `snapshot_manifest.json`; supports verified atomic GCS hot-refresh. |
| **Settlement Ledger** | **Append-only JSONL** structured ledger written to local NDJSON sink + flushed to GCS (`GCS_LEDGER_BUCKET`) with zero PII (settlement ID, rail, tool, pack, amount USD, UTC timestamp, snapshot SHA-256, request hash). |
| **Hosting & Discovery** | **Cloud Run `europe-west2` (London)** primary (configurable via `GCP_REGION`), `PUBLIC_BASE_URL` env var, targeting all 5 directories: **Stripe Directory** (`machine-payments@stripe.com`), **Glama ("A" security grade)**, **MCP Marketplace**, **Smithery**, **PulseMCP**, and **`mcp.so`**. |
| **Plane 2 Supervisor** | Daily `03:00 UTC` Cloud Scheduler -> Cloud Run Job (`Python 3.12`), authenticated exclusively via billed `GEMINI_API_KEY` or Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=True`) behind Prune/SupraWall AI gateway (`<= $10/day`). Routine drift subagents routed to **Gemini 4 Hydrogen** (`google-antigravity>=0.1.24`). Auto-builds & verifies SQLite snapshot -> uploads to GCS; opens GitHub PR for schema/code drift; Resend/SMTP dead-letter email on 2nd verification failure or breaker trip. |

### Non-Negotiable Hard Invariants (Enforced Across All Phases)
1. **Zero-Token Plane 1:** No LLM SDK, no API call to Gemini/OpenAI/Anthropic, and no network calls inside any Plane 1 MCP tool handler. Tool execution reads exclusively from the local read-only SQLite snapshot and pure deterministic TypeScript logic.
2. **Dune Fail-Fast Quality:** Zero speculative `try/catch` blocks that swallow errors or return fallback defaults (`null`, `[]`, `0`, `false`). Unknown codes/entities return explicit typed domain errors (`SnapshotMissError`, `InvalidInputError`, etc.).
3. **Zero False Data Mandate:** Never fabricate or guess tariff rates, sanctions records, or company records. Offline test suites use genuine public regulatory fixture rows in `data/paidmcp_test_fixture.sqlite`; production snapshots are built strictly from live official government endpoints.
4. **Zero Implicit HTTP Retries:** Every outbound HTTP client (Coinbase CDP facilitator, Stripe SDK `maxNetworkRetries: 0`, MCP Marketplace verifier, GCS/GitHub/upstream Plane 2 clients) MUST enforce `max_retries = 0` and immediately halt on HTTP `400`, `401`, or `403`.
5. **Test Immutability:** Plane 2 autonomous agents MUST NEVER edit, delete, skip, or weaken any test file in `tests/` or `supervisor/tests/`.

---

## Dependency Manifest (Add Before Phase 1 / Phase 2 / Phase 3)

### Plane 1 (`package.json` — Node `22.22.1`, ESM `"type": "module"`)
Add dependencies cleanly per phase:
- **Phase 1:** `ajv` (`^8.17.1`), `ajv-formats` (`^3.0.1`) for strict JSON Schema Draft 2020-12 OpenAPI 3.1 validation (using `ajv/dist/2020.js`). SQLite uses built-in `node:sqlite` (`DatabaseSync`) — zero native addons.
- **Phase 2:** `@modelcontextprotocol/sdk` (`^1.12.0`), `zod-to-json-schema` (`^3.24.0`, if needed for explicit JSON Schema emission in `tools/list` / `llms.txt`). HTTP transport uses built-in `node:http` (zero framework bloat, minimal Glama attack surface).
- **Phase 3:** `stripe` (`^18.0.0`), `mppx` (`^0.4.0` — or exact latest 2026 semver; verify exported `mppx/server` API at install time), `@google-cloud/storage` (`^7.14.0`).
- **Phase 5 DevDeps:** `@vitest/coverage-v8` (`^2.1.4`), `supertest` (`^7.0.0`) or native Node `fetch` against ephemeral `port: 0` test server.
- **Scripts to add in `package.json`:**
  - `"start": "node dist/server/main.js"`
  - `"test:coverage": "vitest run --coverage"`
  - `"snapshot:build-fixture": "python supervisor/snapshot_builder.py --mode fixture --output data/paidmcp_test_fixture.sqlite"`

### Plane 2 (`supervisor/pyproject.toml` — Python `3.12.9`)
- Core dependencies: `pydantic>=2.7`, `httpx>=0.27`, `google-cloud-storage>=2.18`, `google-genai>=1.0`.
- Optional `[agent]`: `google-antigravity>=0.1.24`.
- Optional `[dev]`: `pytest>=8.0`, `pytest-cov>=5.0`, `respx>=0.21`.

---

## Phase 1: Deterministic Domain Engine & Typed Schemas

**Objective:** Extend config & registry contracts, establish the read-only SQLite snapshot layer (`node:sqlite`), build the deterministic fixture snapshot generator, and implement all 4 UK+Global domain packs (8 zero-LLM tools) with strict Zod schemas and Red-Green-Refactor unit tests.

### Task 1.1 — Expand Environment Config & Multi-Pack Selection
- **Target Files:**
  - `src/config.ts` (modify)
  - `config/env.template` (modify)
  - `tests/config.test.ts` (modify/extend — never weaken existing tests)
- **Contracts (`src/config.ts`):**
  - Export `PackIdSchema = z.enum(["tariff", "validate", "sanctions", "planning"])` and `type PackId = z.infer<typeof PackIdSchema>`.
  - Add to `EnvSchema`:
    - `ACTIVE_PACKS`: `z.string().default("all")` transformed into `readonly PackId[]` (`"all"` expands to all 4; comma-separated values validated strictly against `PackIdSchema`, deduplicated; empty or unknown pack throws `ZodError`).
    - `PUBLIC_BASE_URL`: `z.string().url().default("http://localhost:8080")`.
    - `SNAPSHOT_SQLITE_PATH`: `z.string().trim().min(1).default("data/paidmcp.sqlite")`.
    - `SNAPSHOT_MANIFEST_PATH`: `z.string().trim().min(1).default("data/snapshot_manifest.json")`.
    - `GCS_SNAPSHOT_BUCKET`: `z.string().trim().min(1).optional()`.
    - `GCS_LEDGER_BUCKET`: `z.string().trim().min(1).optional()`.
    - `LEDGER_LOCAL_PATH`: `z.string().trim().min(1).default("/tmp/paidmcp_ledger.jsonl")`.
    - `X402_FACILITATOR_URL`: `z.string().url().optional()` (required when `X402_RECEIVER_ADDRESS` is set in `production`).
    - `MPP_SECRET_KEY`: `z.string().trim().min(16).optional()` (required when `STRIPE_SECRET_KEY` is set in `production`).
    - `STRIPE_CHECKOUT_URL`: `z.string().url().optional()` (browser redirect target for `Accept: text/html`).
    - `MCP_MARKETPLACE_VERIFY_URL`: `z.string().url().optional()`.
    - `GCP_REGION`: `z.string().trim().min(1).default("europe-west2")`.
  - Keep existing production invariant: `NODE_ENV === "production"` MUST configure at least one complete payment rail (x402 requires `X402_RECEIVER_ADDRESS` + `X402_FACILITATOR_URL`; Stripe MPP requires `STRIPE_SECRET_KEY` + `STRIPE_PROFILE_ID` + `MPP_SECRET_KEY` + `STRIPE_CHECKOUT_URL`; MCP Marketplace requires `MCP_MARKETPLACE_API_KEY` + `MCP_MARKETPLACE_VERIFY_URL`).
  - Keep `HTTP_MAX_RETRIES === 0` strict `superRefine`.
- **TDD Gate:**
  - **RED:** Add tests in `tests/config.test.ts` asserting `ACTIVE_PACKS="tariff,planning"`, `ACTIVE_PACKS="all"`, rejection of `ACTIVE_PACKS="unknown"`, and production completeness checks for `X402_FACILITATOR_URL` & `MPP_SECRET_KEY`.
  - **GREEN:** Update `src/config.ts` and `config/env.template` until all tests pass.
- **Verification:** `npm run typecheck && npx vitest run tests/config.test.ts`

### Task 1.2 — Upgrade `DeterministicToolRegistry` for Metadata, Pack Scoping & JSON Schema Export
- **Target Files:**
  - `src/tools/registry.ts` (modify)
  - `tests/registry.test.ts` (create)
- **Contracts (`src/tools/registry.ts`):**
  - Extend `ToolDefinition<TInput, TOutput>` (backward compatible with existing `tests/config.test.ts` by making `packId` optional or updating only non-breaking fields — specifically keep `packId?: PackId`, `annotations?: { readOnlyHint: true; idempotentHint: true; openWorldHint: false }` optional on input, defaulting `annotations` to deterministic read-only hints).
  - Add exported methods on `DeterministicToolRegistry`:
    - `getTool(name: string): ToolDefinition<unknown, unknown>` (throws `ToolNotFoundError` if missing).
    - `listTools(): readonly ToolDescriptor[]` returning `{ name, description, priceUsd, packId, inputSchema, annotations }` sorted deterministically by `name`.
    - `getPriceUsd(name: string): number` (fail-fast via `getTool`).
    - `has(name: string): boolean`.
  - Enforce fail-fast invariant inside `register`: `priceUsd` MUST be finite and `> 0`; `name` MUST match `/^[a-z][a-z0-9_]{2,63}$/`; invalid definitions throw `InvalidToolDefinitionError`.
- **TDD Gate:**
  - **RED:** Write `tests/registry.test.ts` asserting `getTool`, `listTools` deterministic ordering, `getPriceUsd`, rejection of `priceUsd <= 0`, invalid tool names, and Zod strict validation failures.
  - **GREEN:** Implement in `src/tools/registry.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/config.test.ts tests/registry.test.ts`

### Task 1.3 — Read-Only SQLite Snapshot Store & Integrity Verifier (`node:sqlite`)
- **Target Files:**
  - `src/storage/snapshot_store.ts` (create)
  - `src/storage/schema.sql` (create — canonical SQLite DDL for all 4 packs)
  - `supervisor/snapshot_builder.py` (create — builds both real-source production snapshots and verified public-data test fixture `data/paidmcp_test_fixture.sqlite`)
  - `data/paidmcp_test_fixture.sqlite` & `data/paidmcp_test_fixture.manifest.json` (generated by builder)
  - `tests/snapshot_store.test.ts` (create)
- **Contracts (`src/storage/schema.sql`):**
  - `snapshot_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)` (`schema_version`, `built_at_utc`, `source_digests_json`).
  - **Tariff tables:**
    - `uk_tariff_commodities(code TEXT PRIMARY KEY, description TEXT NOT NULL, third_country_duty_pct REAL NOT NULL, specific_duty_json TEXT, vat_rate_pct REAL NOT NULL, preferential_rates_json TEXT NOT NULL, supplementary_unit TEXT, effective_from TEXT NOT NULL)`
    - `us_hts_commodities(hts_code TEXT PRIMARY KEY, description TEXT NOT NULL, general_rate_pct REAL NOT NULL, specific_duty_json TEXT, special_rates_json TEXT NOT NULL, col2_rate_pct REAL, unit_of_qty TEXT, section_301_list TEXT, section_232_rate_pct REAL NOT NULL DEFAULT 0)`
    - `us_trade_remedies(remedy_id TEXT PRIMARY KEY, list_code TEXT NOT NULL, origin_iso2 TEXT NOT NULL, additional_rate_pct REAL NOT NULL, hts_prefix TEXT NOT NULL, legal_authority TEXT NOT NULL)`
  - **Sanctions & UK Entity tables:**
    - `sanctions_entries(id TEXT PRIMARY KEY, source TEXT NOT NULL CHECK(source IN ('UK_FCDO','US_OFAC')), unique_ref TEXT NOT NULL, entity_type TEXT NOT NULL, primary_name TEXT NOT NULL, normalized_name TEXT NOT NULL, regime TEXT NOT NULL, listed_on TEXT, country TEXT)`
    - `sanctions_aliases(id INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL REFERENCES sanctions_entries(id), alias_name TEXT NOT NULL, normalized_alias TEXT NOT NULL)`
    - `uk_companies(company_number TEXT PRIMARY KEY, company_name TEXT NOT NULL, normalized_name TEXT NOT NULL, company_status TEXT NOT NULL, company_category TEXT NOT NULL, incorporation_date TEXT, sic_codes_json TEXT NOT NULL, insolvency_flag INTEGER NOT NULL CHECK(insolvency_flag IN (0,1)))`
    - Indexes on `sanctions_entries(normalized_name)`, `sanctions_aliases(normalized_alias)`, `uk_companies(normalized_name)`.
  - **Validation & Planning rule tables:**
    - `validation_rule_packs(pack_key TEXT PRIMARY KEY, version TEXT NOT NULL, schema_json TEXT NOT NULL, source_url TEXT NOT NULL)` (stores OpenAPI 3.1.0 meta-schema & NHS UK Core R4 profile definitions).
    - `gpdo_statutory_rules(rule_id TEXT PRIMARY KEY, si_citation TEXT NOT NULL, class_code TEXT NOT NULL, rule_json TEXT NOT NULL, effective_from TEXT NOT NULL)` (SI 2015/596 Schedule 2 Part 1 Class A, B, E parameters).
- **Contracts (`src/storage/snapshot_store.ts`):**
  - Export `SnapshotManifestSchema = z.object({ schemaVersion: z.literal("1.0.0"), builtAtUtc: z.string().datetime(), sqliteSha256: z.string().regex(/^[a-f0-9]{64}$/), rowCounts: z.record(z.string(), z.number().int().nonnegative()) })`.
  - Export `SnapshotIntegrityError extends Error` and `SnapshotMissError extends Error`.
  - Export `class ReadOnlySnapshotStore`:
    - `static open(sqlitePath: string, manifestPath: string): ReadOnlySnapshotStore`: Computes SHA-256 of `sqlitePath` using `node:crypto`, verifies exact match against `manifest.sqliteSha256` (fail-fast `SnapshotIntegrityError` on mismatch or missing file), opens `new DatabaseSync(sqlitePath, { readOnly: true })`, verifies `PRAGMA query_only = ON`, and exposes strictly typed prepared-statement query methods (`getUkCommodity`, `getUsHts`, `getUsRemedies`, `searchSanctionsByTokens`, `getUkCompanyByNumber`, `getUkCompanyByName`, `getValidationRulePack`, `getGpdoRules`).
    - `swapFromVerifiedFiles(newSqlitePath: string, newManifestPath: string): void`: Opens & verifies candidate first; only replaces active handle if verification passes, then closes old handle.
    - `getMetadata(): SnapshotManifest` and `close(): void`.
- **TDD Gate:**
  - **RED:** Write `tests/snapshot_store.test.ts` testing valid fixture load, SHA-256 tamper rejection (`SnapshotIntegrityError`), write-attempt rejection on read-only DB, and atomic swap failure preserving prior handle.
  - **GREEN:** Implement `schema.sql`, `supervisor/snapshot_builder.py --mode fixture` (populating genuine public records: e.g., UK commodity `3209100000` / `8517130000` / `6109100010`, US HTS `8517.13.00.00` / `7606.12.30.30` with real Section 301/232 statutory rules, genuine public UK FCDO & US OFAC sample entries, real public Companies House active/dissolved records, OpenAPI 3.1.0 schema, NHS UK Core R4 Patient/Practitioner/Organization rules, and exact SI 2015/596 GPDO Class A/B/E rules), and `src/storage/snapshot_store.ts`.
- **Verification:** `python supervisor/snapshot_builder.py --mode fixture --output data/paidmcp_test_fixture.sqlite && npm run typecheck && npx vitest run tests/snapshot_store.test.ts`

### Task 1.4 — Pack 1 (`tariff`): UK/US Harmonized Tariff & Freight Duty Engine
- **Target Files:**
  - `src/packs/tariff/schemas.ts` (create)
  - `src/packs/tariff/engine.ts` (create)
  - `src/packs/tariff/index.ts` (create — registers `tariff_lookup` `$0.03` & `freight_landed_cost` `$0.07`)
  - `tests/packs/tariff.test.ts` (create)
- **Contracts (`src/packs/tariff/schemas.ts`):**
  - `TariffLookupInputSchema`: `z.object({ jurisdiction: z.enum(["GB", "US"]), code: z.string().regex(/^[0-9.]{6,13}$/) }).strict()`.
  - `TariffLookupOutputSchema`: `{ jurisdiction, normalizedCode, description, baseDutyRatePct, vatRatePct: number | null, preferentialRates, applicableRemedies, snapshotVersion, sourceTimestampUtc }`.
  - `FreightLandedCostInputSchema`: `z.object({ originIso2: z.string().regex(/^[A-Z]{2}$/), destination: z.enum(["GB", "US"]), code: z.string().regex(/^[0-9.]{6,13}$/), customsValue: z.number().positive(), freightCost: z.number().nonnegative(), insuranceCost: z.number().nonnegative(), currency: z.enum(["GBP", "USD"]), incoterm: z.enum(["EXW", "FOB", "CIF", "DDP"]), tradeAgreementCode: z.string().trim().min(2).max(16).optional(), transportMode: z.enum(["OCEAN", "AIR", "COURIER", "ROAD"]) }).strict()`.
  - `FreightLandedCostOutputSchema`: Exact deterministic breakdown (`customsValuationBase`, `baseDutyAmount`, `remedySurchargeAmount`, `mpfAmount`, `hmfAmount`, `importVatAmount`, `totalTaxesAndDuties`, `totalLandedCost`, `deMinimisApplied: boolean`, `appliedRules: string[]`, `snapshotSha256`).
- **Domain Invariants (Zero-LLM Deterministic Math):**
  - All monetary arithmetic computed in integer minor units (pence/cents) using `Math.round` at statutory rounding boundaries, never naive floating-point drift.
  - **GB Imports:** Customs value for duty = CIF (`EXW`/`FOB` adds `freight + insurance`; `CIF`/`DDP` uses `customsValue`). UK de minimis: goods `<= £135` exempt from customs duty (VAT still applies). Import VAT = `(CIF + customsDuty) * (vatRatePct / 100)`.
  - **US Imports:** Customs value = FOB (`customsValue` excluding international freight/insurance). Base duty + stacked Section 301/232 remedies from `us_trade_remedies`. MPF = `clamp(customsValue * 0.003464, 32.71, 634.62)` for formal entries (`> $2,500`, unless exempted by trade agreement). HMF = `customsValue * 0.00125` strictly when `transportMode === "OCEAN"`. Missing code throws `SnapshotMissError` (never returns 0% silently!).
- **TDD Gate:**
  - **RED:** Write `tests/packs/tariff.test.ts` covering UK VAT+duty on CIF, UK `£135` duty de minimis boundary, US Section 301/232 stacking for `CN` origin vs `GB` origin, US MPF min/max clamp, US HMF ocean vs air, and `SnapshotMissError` on unknown commodity code.
  - **GREEN:** Implement `schemas.ts`, `engine.ts`, `index.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/packs/tariff.test.ts`

### Task 1.5 — Pack 2 (`validate`): Strict OpenAPI 3.1 & HL7 FHIR R4 / NHS UK Core Validator
- **Target Files:**
  - `src/packs/validate/schemas.ts` (create)
  - `src/packs/validate/openapi_engine.ts` (create)
  - `src/packs/validate/fhir_ukcore_engine.ts` (create)
  - `src/packs/validate/index.ts` (create — registers `validate_openapi_31` `$0.03` & `validate_fhir_ukcore` `$0.06`)
  - `tests/packs/validate.test.ts` (create)
- **Contracts:**
  - `ValidateOpenApiInputSchema`: `z.object({ document: z.record(z.unknown()), strictSecurity: z.boolean().default(true) }).strict()`.
  - `ValidationIssueSchema`: `z.object({ pointer: z.string(), severity: z.enum(["error", "warning"]), ruleId: z.string(), message: z.string() })`.
  - `ValidateOpenApiOutputSchema`: `{ valid: boolean, openApiVersion: string | null, errorCount: number, warningCount: number, issues: ValidationIssue[], snapshotSha256: string }`.
  - `ValidateFhirUkCoreInputSchema`: `z.object({ resource: z.record(z.unknown()), profile: z.enum(["UKCore-Patient", "UKCore-Organization", "UKCore-Practitioner", "FHIR-R4-Base"]).default("UKCore-Patient") }).strict()`.
  - `ValidateFhirUkCoreOutputSchema`: `{ valid: boolean, resourceType: string | null, profile: string, issues: ValidationIssue[], checksExecuted: string[], snapshotSha256: string }`.
- **Domain Invariants:**
  - OpenAPI 3.1 engine compiles the bundled Draft 2020-12 OpenAPI 3.1.0 schema once from `ReadOnlySnapshotStore` via `Ajv2020({ allErrors: true, strict: false })` + deterministic lint rules (duplicate `operationId`, unresolved local `$ref` JSON pointers, missing `4xx`/`5xx` or `2xx` responses, `strictSecurity` check requiring `securitySchemes` + global or operation-level `security`).
  - FHIR UK Core engine implements exact deterministic **NHS Number Modulus-11 check digit algorithm** (weights 10..2 on digits 1..9, remainder `11 - (sum % 11)`, `11 -> 0`, `10 -> invalid`), ODS code regex (`^[A-Z0-9]{3,8}$`), `https://fhir.nhs.uk/Id/nhs-number` system URI verification, `https://fhir.nhs.uk/Id/ods-organization-code`, SNOMED CT system URI (`http://snomed.info/sct`), and profile-required field cardinalities loaded from SQLite.
- **TDD Gate:**
  - **RED:** Write `tests/packs/validate.test.ts` testing valid OpenAPI 3.1 doc, broken `$ref`, duplicate `operationId`, missing security scheme, valid NHS Number (`9434765919` — official NHS test number), invalid Mod-11 checksum (`9434765910`), missing UK Core identifier system URI, and invalid ODS code.
  - **GREEN:** Implement `schemas.ts`, `openapi_engine.ts`, `fhir_ukcore_engine.ts`, `index.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/packs/validate.test.ts`

### Task 1.6 — Pack 3 (`sanctions`): UK FCDO Sanctions, US OFAC SDN & Companies House Cross-Check
- **Target Files:**
  - `src/packs/sanctions/schemas.ts` (create)
  - `src/packs/sanctions/matcher.ts` (create — pure deterministic Unicode NFKD folding, token normalization, Levenshtein & Jaro-Winkler similarity)
  - `src/packs/sanctions/engine.ts` (create)
  - `src/packs/sanctions/index.ts` (create — registers `sanctions_screen_entity` `$0.03` & `uk_entity_compliance_check` `$0.07`)
  - `tests/packs/sanctions.test.ts` (create)
- **Contracts:**
  - `SanctionsScreenInputSchema`: `z.object({ queryName: z.string().trim().min(2).max(200), entityType: z.enum(["INDIVIDUAL", "ENTITY", "VESSEL", "ANY"]).default("ANY"), minMatchScore: z.number().min(0.7).max(1.0).default(0.85), sources: z.array(z.enum(["UK_FCDO", "US_OFAC"])).min(1).default(["UK_FCDO", "US_OFAC"]) }).strict()`.
  - `SanctionsScreenOutputSchema`: `{ matched: boolean, highestScore: number, matches: Array<{ source: "UK_FCDO" | "US_OFAC", uniqueRef: string, primaryName: string, matchedText: string, entityType: string, regime: string, score: number, matchBasis: "EXACT" | "ALIAS_EXACT" | "FUZZY_JARO_WINKLER" }>, listSnapshotUtc: string, snapshotSha256: string }`.
  - `UkEntityComplianceInputSchema`: `z.object({ companyNumber: z.string().regex(/^[A-Z0-9]{8}$/).optional(), companyName: z.string().trim().min(2).max(200).optional(), officerNames: z.array(z.string().trim().min(2).max(200)).max(20).default([]), minMatchScore: z.number().min(0.7).max(1.0).default(0.85) }).strict().refine((v) => v.companyNumber !== undefined || v.companyName !== undefined, "Provide companyNumber or companyName")`.
  - `UkEntityComplianceOutputSchema`: `{ decision: "PASS" | "REVIEW" | "BLOCK", companyRecord: { companyNumber, companyName, companyStatus, insolvencyFlag, sicCodes } | null, companyFoundInSnapshot: boolean, sanctionsHits: Array<{ screenedSubject: string, role: "COMPANY" | "OFFICER", hit: SanctionsMatch }>, ruleTrace: string[], snapshotSha256: string }`.
- **Domain Invariants:**
  - Deterministic decision matrix: any sanctions hit `score >= 0.95` OR `insolvencyFlag === true` OR `companyStatus !== "active"` (dissolved/liquidation) -> `"BLOCK"`; sanctions hit `minMatchScore <= score < 0.95` OR `companyFoundInSnapshot === false` -> `"REVIEW"` (explicitly recorded in `ruleTrace`, never silently `"PASS"`!); active non-insolvent company with zero hits -> `"PASS"`.
- **TDD Gate:**
  - **RED:** Write `tests/packs/sanctions.test.ts` testing exact UK FCDO hit, alias fuzzy hit (diacritics + token swap), clean entity (`matched: false`), dissolved company -> `BLOCK`, active company with sanctioned officer -> `BLOCK`, unknown company number -> `REVIEW` (never false `PASS`).
  - **GREEN:** Implement `schemas.ts`, `matcher.ts`, `engine.ts`, `index.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/packs/sanctions.test.ts`

### Task 1.7 — Pack 4 (`planning`): England GPDO 2015 Permitted Development & Setback Calculator
- **Target Files:**
  - `src/packs/planning/schemas.ts` (create)
  - `src/packs/planning/engine.ts` (create)
  - `src/packs/planning/index.ts` (create — registers `gpdo_class_a_rear_extension` `$0.03` & `gpdo_outbuilding_and_loft_check` `$0.06`)
  - `tests/packs/planning.test.ts` (create)
- **Contracts:**
  - `GpdoClassAInputSchema`: `z.object({ dwellingType: z.enum(["DETACHED", "SEMI_DETACHED", "TERRACED"]), storeys: z.enum(["SINGLE", "TWO_OR_MORE"]), rearProjectionM: z.number().positive().max(50), maxHeightM: z.number().positive().max(20), eavesHeightM: z.number().positive().max(20), distanceToBoundaryM: z.number().nonnegative().max(100), existingHouseRidgeHeightM: z.number().positive().max(25), existingHouseEavesHeightM: z.number().positive().max(20), originalCurtilageAreaSqm: z.number().positive(), existingExtensionsFootprintSqm: z.number().nonnegative().default(0), proposedFootprintSqm: z.number().positive(), isArticle23Land: z.boolean().default(false), isListedBuilding: z.boolean().default(false), extendsBeyondSideWall: z.boolean().default(false), proposedWidthRatioOfOriginalHouse: z.number().positive().max(2).optional() }).strict()`.
  - `GpdoVerdictOutputSchema`: `{ verdict: "PERMITTED" | "PRIOR_APPROVAL_REQUIRED" | "FULL_PLANNING_REQUIRED", curtilageCoveragePct: number, breaches: Array<{ citation: string, ruleId: string, summary: string, measuredValue: number | boolean, statutoryLimit: number | boolean }>, allowancesRemaining: Record<string, number>, statutoryBasis: "SI 2015/596 (as amended)", snapshotSha256: string }`.
  - `GpdoOutbuildingLoftInputSchema`: `z.object({ assessmentType: z.enum(["CLASS_E_OUTBUILDING", "CLASS_B_LOFT", "BOTH"]), dwellingType: z.enum(["DETACHED", "SEMI_DETACHED", "TERRACED"]), isArticle23Land: z.boolean().default(false), isListedBuilding: z.boolean().default(false), outbuilding: z.object({ maxHeightM: z.number().positive(), eavesHeightM: z.number().positive(), roofType: z.enum(["DUAL_PITCHED", "OTHER"]), distanceToBoundaryM: z.number().nonnegative(), forwardOfPrincipalElevation: z.boolean(), proposedFootprintSqm: z.number().positive(), originalCurtilageAreaSqm: z.number().positive(), existingBuildingsCurtilageSqm: z.number().nonnegative().default(0) }).strict().optional(), loft: z.object({ additionalVolumeCubicM: z.number().positive(), existingRoofAdditionsCubicM: z.number().nonnegative().default(0), exceedsExistingRoofRidge: z.boolean(), extendsBeyondPrincipalElevationFrontingHighway: z.boolean(), eavesSetbackCm: z.number().nonnegative() }).strict().optional() }).strict()`.
- **Domain Invariants (Exact England GPDO 2015 Statutory Rules Loaded from SQLite):**
  - Listed building -> always `FULL_PLANNING_REQUIRED` (PD excluded).
  - Class A (`Schedule 2, Part 1, Class A.1`):
    - Total footprint > 50% of curtilage (`A.1(b)`) -> `FULL_PLANNING_REQUIRED`.
    - Max height > existing ridge (`A.1(c)`) or eaves > existing eaves (`A.1(d)`) -> `FULL_PLANNING_REQUIRED`.
    - Within 2m of boundary and eaves > 3.0m (`A.1(i)`) -> `FULL_PLANNING_REQUIRED`.
    - Single-storey rear: Detached max 4m PD / 8m Prior Approval (`A.1(f)/(g)`), Non-detached max 3m PD / 6m Prior Approval; Article 2(3) disables Prior Approval (>4m/>3m) and two-storey rear extensions; single-storey height > 4m (`A.1(f)(ii)`).
    - Two-storey rear: max 3m projection AND >= 7m from rear boundary (`A.1(h)`).
    - Side extension: cannot exceed 1 storey, 4m height, or 50% width of original house (`A.1(j)`), and prohibited on Article 2(3) land (`A.2(b)`).
  - Class E (`Schedule 2, Part 1, Class E.1`): Not forward of principal elevation (`E.1(c)`); eaves <= 2.5m (`E.1(f)`); within 2m of boundary max height <= 2.5m (`E.1(e)(ii)`), else dual-pitched <= 4m (`E.1(e)(i)`) / other <= 3m (`E.1(e)(iii)`); total curtilage coverage <= 50% (`E.1(b)`).
  - Class B (`Schedule 2, Part 1, Class B.1`): Prohibited on Article 2(3) land (`B.1(e)`); total cubic volume <= 40m³ terraced or <= 50m³ semi-detached/detached (`B.1(d)`); not higher than existing ridge (`B.1(b)`); not beyond principal elevation fronting highway (`B.1(c)`); eaves setback >= 20cm (`B.2(b)`).
- **TDD Gate:**
  - **RED:** Write `tests/packs/planning.test.ts` verifying every statutory boundary (3.0m vs 3.01m terraced PD -> Prior Approval, 6.01m -> Full Planning, 2.0m boundary eaves 3.0m vs 3.01m, Article 2(3) disabling Prior Approval & Class B loft, Class E 2.5m boundary rule, Class B 40m³ vs 50m³ limit).
  - **GREEN:** Implement `schemas.ts`, `engine.ts`, `index.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/packs/planning.test.ts`

### Task 1.8 — Pack Composer & Barrel Exports
- **Target Files:**
  - `src/packs/composer.ts` (create — wires `ACTIVE_PACKS` from `AppConfig` + `ReadOnlySnapshotStore` into `DeterministicToolRegistry`)
  - `src/index.ts` (modify — keep all prior exports + export `composeRegistry`, `ReadOnlySnapshotStore`, pack registrars)
  - `tests/composer.test.ts` (create)
- **TDD Gate:** Assert `ACTIVE_PACKS=["all"]` registers exactly 8 tools; `ACTIVE_PACKS=["tariff"]` registers exactly 2 tools (`tariff_lookup`, `freight_landed_cost`); zero duplicate names.
- **Verification:** `npm run typecheck && npm test`

---

## Phase 2: MCP Server Transport & `llms.txt` Discovery

**Objective:** Expose the deterministic tool registry over Streamable HTTP MCP transport (`POST /mcp`, plus clean `GET /health` and dynamic `GET /llms.txt` aligned with Stripe Directory), with strict input sanitization, payload caps, and zero framework bloat.

### Task 2.1 — Dynamic `llms.txt` Generator & Static Manifest Alignment
- **Target Files:**
  - `src/server/llms_txt.ts` (create)
  - `public/llms.txt` (update template with UK+Global PaidMCP copy & accurate endpoints)
  - `tests/server/llms_txt.test.ts` (create)
- **Contracts (`src/server/llms_txt.ts`):**
  - Export `renderLlmsTxt(config: AppConfig, registry: DeterministicToolRegistry, snapshot: SnapshotManifest): string`.
  - Output includes:
    - Service identity, active packs, `PUBLIC_BASE_URL` endpoints (`GET /health`, `POST /mcp`, `GET /llms.txt`).
    - Exact payment rails active in config (`x402` Base USDC receiver + facilitator info, `Stripe MPP` SPT + `STRIPE_PROFILE_ID` + browser Checkout URL, `MCP Marketplace` `x-mcp-license-key` `$29/mo` tier) — **strictly omitting any secret keys** (`STRIPE_SECRET_KEY`, `MPP_SECRET_KEY`, `MCP_MARKETPLACE_API_KEY`).
    - Auto-generated Markdown catalog of active tools from `registry.listTools()` showing exact tool name, price USD, pack ID, description, and required fields.
    - Snapshot integrity metadata (`schemaVersion`, `builtAtUtc`, `sqliteSha256`).
- **TDD Gate:**
  - **RED:** Assert output lists only active pack tools, includes `STRIPE_PROFILE_ID` when set, and **never** leaks `STRIPE_SECRET_KEY`, `MPP_SECRET_KEY`, or `MCP_MARKETPLACE_API_KEY`.
  - **GREEN:** Implement `src/server/llms_txt.ts` and update `public/llms.txt`.
- **Verification:** `npm run typecheck && npx vitest run tests/server/llms_txt.test.ts`

### Task 2.2 — Streamable HTTP MCP Server & Strict Request Sanitizer
- **Target Files:**
  - `src/server/mcp_adapter.ts` (create — bridges `DeterministicToolRegistry` to `@modelcontextprotocol/sdk` `Server` / `StreamableHTTPServerTransport` in stateless mode for horizontal Cloud Run scaling)
  - `src/server/security_headers.ts` (create — strict Glama "A" security headers: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Content-Security-Policy: default-src 'none'`, `Cache-Control: no-store` on `/mcp`)
  - `src/server/http_server.ts` (create — pure `node:http` server with `256 KiB` body limit, strict `Content-Type: application/json` enforcement on `POST /mcp`, JSON-RPC method inspector to identify `tools/call` + target tool name before payment gate, graceful `SIGTERM`/`SIGINT` shutdown)
  - `src/server/main.ts` (create — runtime entrypoint loading `loadConfig(process.env)`, opening `ReadOnlySnapshotStore`, composing registry, optionally starting background GCS snapshot refresh poller, and binding `PORT`)
  - `Dockerfile` (update `CMD ["node", "dist/server/main.js"]` and copy `data/` snapshot + manifest)
  - `tests/server/http_server.test.ts` (create)
- **Contracts (`src/server/http_server.ts`):**
  - Export `createPaidMcpHttpServer(deps: { config: AppConfig; registry: DeterministicToolRegistry; snapshotStore: ReadOnlySnapshotStore; paymentGate?: PaymentGateHandler }): http.Server`.
  - Routes:
    - `GET /health` -> `200 OK` `{ status: "ok", activePacks, toolCount, snapshot: { schemaVersion, builtAtUtc, sqliteSha256 } }` (unauthenticated).
    - `GET /llms.txt` -> `200 OK` `text/plain; charset=utf-8` rendered dynamically via `renderLlmsTxt` (unauthenticated).
    - `POST /mcp` ->
      - Reject body `> 262_144` bytes with `413 Payload Too Large`.
      - Reject invalid JSON with `400 Bad Request` JSON-RPC parse error (`-32700`).
      - For `initialize`, `notifications/initialized`, `ping`, `tools/list`: pass straight to stateless MCP transport (unauthenticated, zero payment required).
      - For `tools/call`: extract `params.name`, verify tool exists via `registry.getTool(name)` (unknown tool returns JSON-RPC `-32602` / `404` before charging!), then invoke `paymentGate` if configured; only execute deterministic handler when `paymentGate` returns `verified`.
      - For `GET /mcp` with `Accept: text/html` (human browser hitting MCP endpoint): delegate to payment gate browser redirect (`303 See Other` -> `STRIPE_CHECKOUT_URL`) or `llms.txt` discovery landing page when unconfigured.
  - Reject all other routes with `404 Not Found` JSON and all unsupported HTTP methods with `405 Method Not Allowed`.
- **TDD Gate:**
  - **RED:** Write `tests/server/http_server.test.ts` starting the server on ephemeral `port: 0` and verifying `/health`, `/llms.txt`, security headers, `413` oversized payload rejection, MCP `tools/list` returning active pack schemas, `tools/call` executing `tariff_lookup` & `gpdo_class_a_rear_extension` deterministically (with a pass-through test `paymentGate`), and `400`/`404`/`405` error handling.
  - **GREEN:** Implement `mcp_adapter.ts`, `security_headers.ts`, `http_server.ts`, `main.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/server/`

---

## Phase 3: Hybrid HTTP 402 Payment Middleware & Settlement Ledger

**Objective:** Implement the full 3-rail HTTP 402 payment middleware (`x402` Base USDC, `Stripe MPP` SPT + HTML browser Checkout redirect, `MCP Marketplace` license key) with strict `max_retries = 0`, fail-closed verification, and an append-only JSONL settlement ledger persisted to GCS.

### Task 3.1 — Strict Zero-Retry Outbound HTTP Client Helper
- **Target Files:**
  - `src/http/strict_fetch.ts` (create)
  - `tests/http/strict_fetch.test.ts` (create)
- **Contracts (`src/http/strict_fetch.ts`):**
  - Export `FatalUpstreamHttpError extends Error` (`statusCode`, `url`, `bodySnippet`).
  - Export `UpstreamTimeoutError extends Error`.
  - Export `strictFetchJson<T>(url: string, init: RequestInit & { timeoutMs?: number; maxRetries?: 0 }, responseSchema: z.ZodType<T>): Promise<T>`:
    - Enforces `maxRetries === 0` at runtime (throws `Error("HTTP_MAX_RETRIES must be 0")` if violated).
    - Single attempt via `AbortSignal.timeout(timeoutMs ?? 5000)` — **zero retry loops**.
    - Immediately throws `FatalUpstreamHttpError` on HTTP `400`, `401`, `403`, or any non-2xx status.
    - Parses JSON and validates strictly against `responseSchema`.
- **TDD Gate:**
  - **RED:** Assert single `fetch` call count (`toHaveBeenCalledTimes(1)`) on `400`, `401`, `403`, `500`, and network throw; assert schema mismatch fails loudly.
  - **GREEN:** Implement `src/http/strict_fetch.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/http/strict_fetch.test.ts`

### Task 3.2 — Rail 1: x402 Facilitator Verifier & Base USDC Header Codec
- **Target Files:**
  - `src/payments/x402_verifier.ts` (create)
  - `src/payments/types.ts` (extend with receipt & settlement metadata types without breaking existing exports)
  - `tests/payments/x402_verifier.test.ts` (create)
- **Contracts (`src/payments/x402_verifier.ts`):**
  - Constants: `BASE_CAIP2_NETWORK = "eip155:8453"`, `BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"`, `USDC_DECIMALS = 6`.
  - Export `buildX402ChallengeHeader(params: { amountUsd: number; receiverAddress: string; resourceUrl: string; description: string; network: "base" | "solana" }): string`:
    - Encodes x402 v2 payment requirement JSON (`scheme: "exact"`, CAIP-2 `network`, `maxAmountRequired` in atomic USDC units `Math.round(amountUsd * 1_000_000).toString()`, `asset`, `payTo`, `resource`, `maxTimeoutSeconds: 60`) as Base64 for the `PAYMENT-REQUIRED` header.
  - Export `class X402FacilitatorVerifier`:
    - `verifyAndSettle(signatureHeader: string, requirement: X402PaymentRequirement): Promise<VerificationOutcome & { responseHeader?: string }>`:
      - Decodes Base64 `PAYMENT-SIGNATURE` header (rejects malformed payload immediately without calling facilitator).
      - Calls `POST ${facilitatorUrl}/verify` via `strictFetchJson` (`maxRetries: 0`). If `{ isValid: false }`, returns `{ ok: false, rail: "x402", reason }`.
      - Calls `POST ${facilitatorUrl}/settle` via `strictFetchJson` (`maxRetries: 0`). Validates `{ success: true, transaction, network }`, returns `{ ok: true, rail: "x402", settlementId: transaction, responseHeader: base64(receipt) }` for `PAYMENT-RESPONSE`.
- **TDD Gate:**
  - **RED:** Mock `fetch` in `tests/payments/x402_verifier.test.ts` covering Base64 `PAYMENT-REQUIRED` atomic USDC calculation (`$0.03 -> "30000"`, `$0.07 -> "70000"`), valid verify+settle flow emitting `PAYMENT-RESPONSE`, invalid signature failing at `/verify` without calling `/settle`, and facilitator `401`/`403` halting immediately with zero retries.
  - **GREEN:** Implement `src/payments/x402_verifier.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/payments/x402_verifier.test.ts`

### Task 3.3 — Rail 2: Stripe MPP (`mppx` SPT Verifier + `Accept: text/html` Checkout Redirect)
- **Target Files:**
  - `src/payments/stripe_mpp_verifier.ts` (create)
  - `tests/payments/stripe_mpp_verifier.test.ts` (create)
- **Contracts (`src/payments/stripe_mpp_verifier.ts`):**
  - Initialize Stripe client strictly with `new Stripe(secretKey, { maxNetworkRetries: 0 })` (enforcing Hard Invariant #4!).
  - Wire `mppx/server` (`Mppx.create` + `stripe.create({ client: stripeClient, networkId: profileId, livemode: nodeEnv === "production" })`, `secretKey: mppSecretKey`).
  - Export `class StripeMppVerifier`:
    - `buildChallengeHeader(params: { amountUsd: number; toolName: string; requestUrl: string }): Promise<{ wwwAuthenticate: string; challenge: Extract<Http402Challenge, { rail: "stripe_mpp" }> }>`: Produces RFC-aligned `WWW-Authenticate: Payment ...` challenge carrying `amount` in minor USD cents, `currency: "usd"`, `profileId`, and signed MPP challenge token.
    - `verifySharedPaymentToken(authorizationHeader: string, params: { amountUsd: number; toolName: string }): Promise<VerificationOutcome & { paymentReceiptHeader?: string }>`: Verifies the MPP `Authorization` SPT credential via `mppx` / Stripe `PaymentIntent` confirmation (`maxNetworkRetries: 0`), returning `{ ok: true, rail: "stripe_mpp", settlementId: paymentIntentId, paymentReceiptHeader }` for the `Payment-Receipt` response header.
    - `isBrowserHtmlRequest(acceptHeader: string | undefined): boolean`: Returns `true` when `Accept` explicitly prefers `text/html` over `application/json`.
    - `getBrowserCheckoutRedirectUrl(toolName?: string): string`: Returns configured `STRIPE_CHECKOUT_URL` with safe query metadata (`?source=mcp_browser&tool=...`).
- **TDD Gate:**
  - **RED:** Write `tests/payments/stripe_mpp_verifier.test.ts` mocking Stripe/`mppx` verifying `maxNetworkRetries === 0`, HTTP 402 `WWW-Authenticate` generation, valid SPT verification emitting `Payment-Receipt`, expired/insufficient SPT returning `{ ok: false }`, and `Accept: text/html` detection triggering browser redirect URL.
  - **GREEN:** Implement `src/payments/stripe_mpp_verifier.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/payments/stripe_mpp_verifier.test.ts`

### Task 3.4 — Rail 3: MCP Marketplace License Key Verifier (`x-mcp-license-key`)
- **Target Files:**
  - `src/payments/marketplace_verifier.ts` (create)
  - `tests/payments/marketplace_verifier.test.ts` (create)
- **Contracts (`src/payments/marketplace_verifier.ts`):**
  - Export `class MarketplaceLicenseVerifier`:
    - Accepts `x-mcp-license-key` header (trimmed, length `16..128`, ASCII printable only — invalid format rejected before any network call).
    - Verifies key via `POST ${verifyUrl}` with `Authorization: Bearer ${marketplaceApiKey}` using `strictFetchJson` (`maxRetries: 0`) returning `z.object({ active: z.boolean(), keyId: z.string(), tier: z.string(), remainingCalls: z.number().int().nonnegative() })`.
    - Optional short-TTL (`60s`) in-memory LRU cache (`max 1,000` entries) keyed by SHA-256 of license key (never storing raw plaintext keys in memory or logs!) with local atomic decrement of `remainingCalls`; **always fails closed** if `remainingCalls <= 0`, `active === false`, or upstream returns error.
- **TDD Gate:**
  - **RED:** Test malformed key rejection, active key success (`settlementId: "mkt_<keyId>_<nonce>"`), exhausted quota (`remainingCalls === 0`) rejection, `60s` cache hit avoiding redundant call, and upstream `401`/`500` failing closed with zero retries.
  - **GREEN:** Implement `src/payments/marketplace_verifier.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/payments/marketplace_verifier.test.ts`

### Task 3.5 — Append-Only JSONL Settlement Ledger (Local + GCS Sink)
- **Target Files:**
  - `src/payments/ledger.ts` (create)
  - `tests/payments/ledger.test.ts` (create)
- **Contracts (`src/payments/ledger.ts`):**
  - Export `SettlementLedgerRecordSchema = z.object({ eventId: z.string().uuid(), recordedAtUtc: z.string().datetime(), rail: z.enum(["x402", "stripe_mpp", "mcp_marketplace_key"]), settlementId: z.string().min(1), packId: PackIdSchema, toolName: z.string().min(1), amountUsd: z.number().positive(), snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/), requestSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()`.
  - Notice: **Zero PII** (no raw payment signatures, no license keys, no customer emails, no tool input arguments—only `requestSha256`).
  - Export `class AppendOnlySettlementLedger`:
    - `record(entry: Omit<SettlementLedgerRecord, "eventId" | "recordedAtUtc">): Promise<SettlementLedgerRecord>`: Validates with Zod, appends single `\n`-terminated JSON line to `LEDGER_LOCAL_PATH` (`fs.promises.appendFile` with `mode: 0o600`), and when `GCS_LEDGER_BUCKET` is configured, writes immutable object `ledger/YYYY/MM/DD/${eventId}.jsonl` via `@google-cloud/storage` (`retryOptions: { autoRetry: false, maxRetries: 0 }`).
- **TDD Gate:**
  - **RED:** Assert JSONL line validity, append-only ordering across multiple calls, zero leakage of raw secrets, and mocked GCS upload invoked with immutable path + `autoRetry: false`.
  - **GREEN:** Implement `src/payments/ledger.ts`.
- **Verification:** `npm run typecheck && npx vitest run tests/payments/ledger.test.ts`

### Task 3.6 — Unified Hybrid HTTP 402 Payment Gate & Server Wiring
- **Target Files:**
  - `src/payments/middleware.ts` (create)
  - `src/server/http_server.ts` (wire `createHybridPaymentGate` into `POST /mcp` `tools/call` and `Accept: text/html` redirect)
  - `src/server/main.ts` (wire production verifiers & `AppendOnlySettlementLedger`)
  - `tests/payments/middleware.test.ts` (create)
- **Contracts (`src/payments/middleware.ts`):**
  - Proof detection priority order on `POST /mcp` `tools/call`:
    1. `PAYMENT-SIGNATURE` header -> `x402` verifier.
    2. `Authorization: Payment ...` header -> `stripe_mpp` verifier.
    3. `x-mcp-license-key` header -> `mcp_marketplace_key` verifier.
    4. None present:
       - If `Accept: text/html` and Stripe Checkout configured -> return `303 See Other` with `Location: <browserCheckoutUrl>`.
       - Otherwise -> return `HTTP 402 Payment Required` with ALL enabled rail challenge headers (`PAYMENT-REQUIRED`, `WWW-Authenticate`) plus structured JSON body `{ error: "payment_required", toolName, priceUsd, challenges: Http402Challenge[] }`.
  - On verified payment: record settlement in `AppendOnlySettlementLedger`, attach receipt headers (`PAYMENT-RESPONSE` for x402, `Payment-Receipt` for Stripe MPP, `X-MCP-Settlement-Id` for all rails), and proceed to deterministic tool execution.
  - On invalid/failed proof: return `HTTP 402 Payment Required` with `{ error: "payment_verification_failed", rail, reason, challenges }` — **never execute tool**.
- **TDD Gate:**
  - **RED:** End-to-end HTTP integration tests in `tests/payments/middleware.test.ts` covering: unpaid `tools/call` returning `402` with multi-rail headers (`PAYMENT-REQUIRED` + `WWW-Authenticate` + JSON `challenges`), `Accept: text/html` returning `303`, paid x402 call returning `200` + `PAYMENT-RESPONSE` + ledger entry, paid Stripe MPP call returning `200` + `Payment-Receipt` + ledger entry, paid Marketplace key call returning `200` + ledger entry, invalid proof returning `402` without invoking tool, and free `tools/list` bypassing payment completely.
  - **GREEN:** Implement `src/payments/middleware.ts` and wire into `http_server.ts` & `main.ts`.
- **Verification:** `npm run typecheck && npm test`

---

## Phase 4: Plane 2 Cloud Run Self-Healing Supervisor (Python 3.12)

**Objective:** Build the asynchronous daily Cloud Run Job in `supervisor/` that refreshes authoritative government snapshots deterministically, detects upstream schema/format drift, routes bounded repair subagents to **Gemini 4 Hydrogen** (`google-antigravity>=0.1.24`) behind all 4 IAL circuit breakers, enforces test immutability with max 1 targeted retry, uploads verified snapshots to GCS, opens GitHub PRs for code drift, and emits dead-letter emails on second failure.

### Task 4.1 — Plane 2 Config, Strict HTTP Fetcher & Upstream Source Watchers
- **Target Files:**
  - `supervisor/config.py` (create)
  - `supervisor/upstream_sources.py` (create)
  - `supervisor/tests/test_upstream_sources.py` (create)
- **Contracts (`supervisor/config.py`):**
  - Frozen Pydantic v2 `SupervisorConfig(BaseModel)`:
    - `auth_mode`: `Literal["gemini_api_key", "vertex_ai"]` (computed strictly from `GEMINI_API_KEY` or `GOOGLE_GENAI_USE_VERTEXAI=True`; raises `ValueError` if neither is set — **zero consumer `agy` login fallback!**).
    - `model_name`: `str = "gemini-4-hydrogen"` (post-Dec 1, 2026 cost-optimal routing: `$1.50/$7.50` flat, `$0.75/$3.75` Batch/Flex, `$0.075` cached).
    - `thinking_effort`: `Literal["low", "minimal"] = "low"`.
    - `http_max_retries`: `Literal[0] = 0` (validated through `validate_http_client_policy`).
    - `gateway`: `GatewayCapConfig` (`AI_GATEWAY_BASE_URL` HTTPS + `AI_GATEWAY_DAILY_CAP_USD <= 10.0`).
    - `budget`: `BudgetLimits = BudgetLimits(max_model_calls=20, max_total_tokens=200_000)`.
    - `gcs_snapshot_bucket`: `str`.
    - `github_repo`: `str` (`owner/repo`), `github_token`: `str | None`.
    - `dead_letter_email`: `str`, `resend_api_key`: `str | None`, `smtp_host`: `str | None`.
- **Contracts (`supervisor/upstream_sources.py`):**
  - Uses `httpx.Client(transport=httpx.HTTPTransport(retries=0), timeout=30.0)` and invokes `validate_http_client_policy(max_retries=0, status_code=resp.status_code)` on every response (immediate halt on `400/401/403`).
  - Deterministic source probes & fetchers for all 4 packs:
    1. `fetch_uk_trade_tariff(commodity_codes)` -> `https://www.trade-tariff.service.gov.uk/api/v2/commodities/{code}`
    2. `fetch_usitc_hts(hts_codes)` -> `https://hts.usitc.gov/reststop/api/details/htsnoJSON/{code}`
    3. `fetch_uk_fcdo_sanctions()` -> `https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv`
    4. `fetch_us_ofac_sdn()` -> Treasury OFAC `SDN.CSV` + `ALT.CSV`
    5. `load_openapi_and_ukcore_rules()` + `load_gpdo_statutory_rules()` -> deterministic schema checksum verification.
  - Emits typed `UpstreamDriftReport(BaseModel)` distinguishing `NO_DRIFT`, `DATA_REFRESH_READY`, and `SCHEMA_DRIFT_DETECTED(source, error_signature, sample_payload_excerpt)`.
- **TDD Gate:**
  - **RED:** Write `supervisor/tests/test_upstream_sources.py` using `respx` mocking UK Trade Tariff JSON, FCDO CSV headers, malformed/renamed CSV columns triggering `SCHEMA_DRIFT_DETECTED`, and `403` triggering `FatalHttpStatusError` with zero retries.
  - **GREEN:** Implement `supervisor/config.py` and `supervisor/upstream_sources.py`.
- **Verification:** `pytest supervisor/tests/test_circuit_breakers.py supervisor/tests/test_upstream_sources.py`

### Task 4.2 — Verification Gate, Test Immutability Guard & Dead-Letter Alerter
- **Target Files:**
  - `supervisor/verification_gate.py` (create)
  - `supervisor/dead_letter.py` (create)
  - `supervisor/tests/test_verification_gate.py` (create)
  - `supervisor/tests/test_dead_letter.py` (create)
- **Contracts (`supervisor/verification_gate.py`):**
  - Export `TestImmutabilityViolationError(RuntimeError)`.
  - Export `assert_tests_immutable(repo_root: Path) -> None`: Runs `git status --porcelain` and `git diff --name-only` and raises `TestImmutabilityViolationError` if ANY file matching `tests/**`, `supervisor/tests/**`, `*.test.ts`, or `test_*.py` was added, modified, renamed, or deleted.
  - Export `run_verification_gate(repo_root: Path, candidate_sqlite: Path | None = None) -> VerificationGateResult`:
    1. Calls `assert_tests_immutable(repo_root)` first (fail-fast).
    2. Executes `npm run typecheck`, `npm test`, and `pytest supervisor/tests` (passing `SNAPSHOT_SQLITE_PATH=candidate_sqlite` when validating a fresh snapshot).
    3. Returns frozen `VerificationGateResult(passed: bool, failed_command: str | None, stderr_excerpt: str)`.
  - Export `reset_workspace_clean(repo_root: Path) -> None`: Runs clean `git checkout -- .` / isolated branch reset at the start of every cron tick (per post-Dec 1 2026 Git-reset context directive).
- **Contracts (`supervisor/dead_letter.py`):**
  - Export `DeadLetterPayload(BaseModel)` (`run_id`, `utc_timestamp`, `reason`, `breaker_tripped`, `drift_summary`, `last_gate_stderr`, `tokens_used`, `model_calls`).
  - Export `send_dead_letter_alert(config: SupervisorConfig, payload: DeadLetterPayload) -> None`: Sends alert via Resend REST API (`https://api.resend.com/emails` using `httpx` `retries=0` + `validate_http_client_policy`) or SMTP fallback; raises loudly if delivery fails so Cloud Run Job marks the execution failed for GCP Cloud Monitoring alerting.
- **TDD Gate:**
  - **RED:** Test `assert_tests_immutable` catching a simulated edit to `tests/config.test.ts` and `supervisor/tests/test_circuit_breakers.py`, test `run_verification_gate` pass/fail parsing, and test `send_dead_letter_alert` payload & `401` fatal halt.
  - **GREEN:** Implement `verification_gate.py` and `dead_letter.py`.
- **Verification:** `pytest supervisor/tests/test_verification_gate.py supervisor/tests/test_dead_letter.py`

### Task 4.3 — Lazy `SKILL.md` Modules, Gemini 4 Hydrogen Subagent Repair Loop & Daily Runner
- **Target Files:**
  - `supervisor/skills/tariff_drift_repair.md` (create — lazy-loaded only when `tariff` probe drifts)
  - `supervisor/skills/sanctions_drift_repair.md` (create — lazy-loaded only when `sanctions` probe drifts)
  - `supervisor/skills/snapshot_schema_repair.md` (create — lazy-loaded for schema/rule updates)
  - `supervisor/repair_agent.py` (create — `google-antigravity` `v0.1.24` `types.SubagentConfig` wrapper routed to `gemini-4-hydrogen` with lowered thinking effort, wired with `BudgetTracker`, `NormalizedDoomLoopBreaker(3)`, `validate_http_client_policy(0)`, and `GatewayCapConfig`)
  - `supervisor/publishers.py` (create — verified GCS snapshot uploader + GitHub Pull Request creator with `retries=0`)
  - `supervisor/runner.py` (create — CLI entrypoint for daily `03:00 UTC` Cloud Run Job)
  - `supervisor/Dockerfile` (update to copy full `supervisor/` package + Node 22 toolchain or invoke verification container; non-root `supervisor` user; `CMD ["python", "-m", "supervisor.runner"]`)
  - `supervisor/tests/test_runner.py` (create)
- **Contracts (`supervisor/runner.py` execution state machine):**
  1. Validate `SupervisorConfig` (fail-fast if gateway > `$10/day`, `max_retries != 0`, or missing billed Gemini/Vertex credentials).
  2. Git-reset context on tick start (`reset_workspace_clean`).
  3. Run deterministic upstream fetchers & `snapshot_builder.py --mode production --output /tmp/paidmcp_candidate.sqlite`.
  4. **Fast Path (Zero LLM Tokens):** If no schema drift -> run `run_verification_gate(repo_root, candidate_sqlite)` -> if green, upload `paidmcp_<YYYYMMDD>.sqlite` + `snapshot_manifest.json` to `GCS_SNAPSHOT_BUCKET` and exit `0`.
  5. **Self-Healing Path (Bounded Gemini 4 Hydrogen Loop):** If `SCHEMA_DRIFT_DETECTED` -> load ONLY the matching lazy `supervisor/skills/<pack>_drift_repair.md`, run `repair_agent.attempt_repair(...)` under `BudgetTracker(20, 200_000)` + `NormalizedDoomLoopBreaker(3)`:
     - Attempt 1 -> `run_verification_gate` -> if green, push branch + open GitHub PR via `publishers.open_drift_pr(...)` and exit `0`.
     - If Attempt 1 fails -> max **1 targeted retry** passing exact `stderr_excerpt` -> `run_verification_gate` -> if green, open GitHub PR and exit `0`.
     - On **2nd failure**, `TestImmutabilityViolationError`, `BudgetExceededError`, `DoomLoopDetectedError`, or `FatalHttpStatusError` -> immediately halt, call `send_dead_letter_alert(...)`, and exit non-zero (`1`).
- **TDD Gate:**
  - **RED:** Write `supervisor/tests/test_runner.py` testing all 5 state-machine paths with mocked upstream/agent/GCS/GitHub/Resend: (a) clean zero-token snapshot refresh -> GCS upload & 0 model calls, (b) drift fixed on Attempt 1 -> GitHub PR opened, (c) drift fixed on 1 targeted retry -> GitHub PR opened, (d) drift failing Attempt 2 -> dead-letter email emitted & exit 1 (assert never Attempt 3!), (e) `DoomLoopDetectedError` or `TestImmutabilityViolationError` -> immediate halt + dead-letter email.
  - **GREEN:** Implement `repair_agent.py`, `publishers.py`, `runner.py`, and lazy skill files.
- **Verification:** `pytest supervisor/tests`

---

## Phase 5: Security Audit, TDD Verification (`>85%` Coverage) & Launch Runbook

**Objective:** Enforce `>=85%` test coverage across Plane 1 & Plane 2, harden the runtime for a Glama **"A" security grade**, add GCS snapshot hot-refresh to Plane 1, and publish the reproducible Cloud Run deployment & 5-directory launch runbook.

### Task 5.1 — Plane 1 Startup/Periodic GCS Snapshot Refresher & Security Hardening
- **Target Files:**
  - `src/storage/gcs_sync.ts` (create — downloads candidate SQLite + manifest from `GCS_SNAPSHOT_BUCKET` with `autoRetry: false`, verifies SHA-256 before atomic `ReadOnlySnapshotStore.swapFromVerifiedFiles`)
  - `vitest.config.ts` (create — V8 coverage thresholds: `lines: 85, functions: 85, branches: 85, statements: 85`)
  - `SECURITY.md` (create — Glama "A" security disclosure policy, deterministic non-LLM architecture guarantee, zero-PII ledger, supply-chain pinning)
  - `Dockerfile` (finalize hardened multi-stage `node:22-alpine` build: `npm ci --omit=dev`, non-root `paidmcp` UID 1001, `HEALTHCHECK` against `/health`, read-only filesystem compatible, zero build tools in runtime stage)
  - `tests/storage/gcs_sync.test.ts` (create)
- **TDD Gate:**
  - **RED:** Assert GCS sync skips download when remote SHA-256 matches local manifest, swaps atomically on valid new SHA-256, and aborts without disrupting live traffic if downloaded SQLite fails SHA-256 verification.
  - **GREEN:** Implement `src/storage/gcs_sync.ts`, `vitest.config.ts`, `SECURITY.md`, and hardened `Dockerfile`.
- **Verification:**
  ```powershell
  npm run typecheck
  npm run test:coverage
  npm audit --omit=dev --audit-level=high
  pytest supervisor/tests --cov=supervisor --cov-fail-under=85
  ```

### Task 5.2 — Glama "A" Security Audit & Automated Verification Gate
- **Target Files:**
  - `docs/SECURITY_AUDIT_CHECKLIST.md` (create)
- **Audit Gates (All Must Pass Before Deploy):**
  1. Static check: zero `eval`, `new Function`, `child_process`, or dynamic `import()` in `src/`.
  2. Zero LLM SDK imports in `src/` (`@google/genai`, `openai`, `@anthropic-ai/sdk` absent from `package.json`).
  3. Zero `max_retries > 0` or `maxNetworkRetries > 0` across `src/` and `supervisor/`.
  4. Container scans clean: non-root user, read-only rootfs compatible (`--read-only`), `/tmp` ephemeral only, no `.env` or secret files in Docker build context (`.dockerignore` verified).
  5. Live smoke test against built container: `GET /health` (`200`), `GET /llms.txt` (`200`, zero leaked secrets), `POST /mcp` `tools/list` (`200`, 8 tools with prices), `POST /mcp` unpaid `tools/call` (`402` with `PAYMENT-REQUIRED` + `WWW-Authenticate`), `GET /mcp` with `Accept: text/html` (`303` to Stripe Checkout).

### Task 5.3 — Cloud Run Deploy & 5-Directory Launch Runbook
- **Target Files:**
  - `docs/LAUNCH_RUNBOOK.md` (create)
  - `.dockerignore` (create/verify — excludes `.env`, `node_modules`, `.git`, `supervisor/`, `tests/`)
- **Runbook Contents (`docs/LAUNCH_RUNBOOK.md`):**
  1. **GCP Infrastructure Bootstrap (`europe-west2` London primary):**
     - Create GCS buckets: `gs://${PROJECT_ID}-paidmcp-snapshots` (versioned) and `gs://${PROJECT_ID}-paidmcp-ledger` (retention-locked append-only).
     - Store secrets in Secret Manager: `STRIPE_SECRET_KEY`, `MPP_SECRET_KEY`, `MCP_MARKETPLACE_API_KEY`, `GEMINI_API_KEY`, `RESEND_API_KEY`, `GITHUB_TOKEN`.
     - Deploy Plane 1 Cloud Run Service (`europe-west2`, `--min-instances=0`, `--max-instances=20`, `--concurrency=80`, `--port=8080`, `--set-env-vars=NODE_ENV=production,ACTIVE_PACKS=all,HTTP_MAX_RETRIES=0,GCP_REGION=europe-west2,PUBLIC_BASE_URL=https://api.paidmcp.dev`).
     - Optional per-pack subdomain deployment commands (`ACTIVE_PACKS=tariff`, `ACTIVE_PACKS=validate`, `ACTIVE_PACKS=sanctions`, `ACTIVE_PACKS=planning`) reusing the exact same Artifact Registry image.
     - Deploy Plane 2 Cloud Run Job (`paidmcp-supervisor`) + Cloud Scheduler (`0 3 * * *` UTC) with Prune/SupraWall `AI_GATEWAY_BASE_URL` and `AI_GATEWAY_DAILY_CAP_USD=10`.
  2. **Weekend KYC & 5-Directory Submission Checklist:**
     - **Base USDC / Coinbase CDP:** Configure non-custodial Base mainnet receiver address (`X402_RECEIVER_ADDRESS`) + CDP Facilitator credentials.
     - **Stripe UK Entity + Stripe Directory:** Enable Stripe Machine Payments Protocol (MPP / SPT), configure `$29/mo` Checkout link (`STRIPE_CHECKOUT_URL`), verify `https://<domain>/llms.txt` serves `STRIPE_PROFILE_ID`, and submit listing email to `machine-payments@stripe.com` with `STRIPE_PROFILE_ID` and `llms.txt` URL.
     - **Glama ("A" Security Grade):** Connect repo & container endpoint, run Glama inspection, verify "A" grade badge.
     - **MCP Marketplace (85% rev share):** Register `$29/mo` (1,500 calls/mo) + metered tiers, connect Stripe Connect UK payouts, wire `MCP_MARKETPLACE_API_KEY` + `MCP_MARKETPLACE_VERIFY_URL`.
     - **Secondary Directories:** Cross-list canonical MCP endpoint & `llms.txt` on **Smithery**, **PulseMCP**, and **`mcp.so`**.

---

## Final End-to-End Verification Gate (Run After Phase 5)

```powershell
# 1. Rebuild test fixture snapshot & verify Plane 1 TypeScript + >85% coverage
python supervisor/snapshot_builder.py --mode fixture --output data/paidmcp_test_fixture.sqlite
npm run typecheck
npm run build
npm run test:coverage
npm audit --omit=dev --audit-level=high

# 2. Verify Plane 2 Python supervisor + >85% coverage
pytest supervisor/tests --cov=supervisor --cov-fail-under=85

# 3. Verify Plane 1 container builds cleanly without native compiler toolchains
docker build -t paidmcp-plane1:local .
```
