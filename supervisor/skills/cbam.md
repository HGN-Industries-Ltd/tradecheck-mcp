# CBAM Upstream Drift Repair Skill (`cbam`)

## Scope
Use ONLY when `uk_cbam_defaults` (the five official GOV.UK UK CBAM default-values HTML pages under `gov.uk/government/publications/check-the-default-values-for-the-carbon-border-adjustment-mechanism-cbam/*`) returns a `SchemaDriftError` in `supervisor/upstream_sources.py`.

## Hard Invariants
1. **Test Immutability:** NEVER edit, delete, skip, or weaken any file under `tests/` or `supervisor/tests/`.
2. **Zero-Token Plane 1:** NEVER add LLM SDKs or outbound network calls inside `src/packs/cbam/`.
3. **Zero Implicit HTTP Retries:** Keep `retries=0` and invoke `validate_http_client_policy(0, resp.status_code)` on every GOV.UK response.
4. **Zero False Data Mandate:** NEVER fabricate EU or UK CBAM emission default factors. Always preserve EU-only electricity CN `27160000` with `uk_cbam_in_scope = 0` and `uk_default_tco2e_per_tonne = NULL`.

## Repair Procedure
1. Inspect `error_signature` and `sample_payload_excerpt` to identify the GOV.UK HTML table markup change (e.g., column reorder, new `<abbr>` wrapper, unit phrasing change).
2. Update `_CbamHtmlTableParser` or `fetch_uk_cbam_defaults` strictly inside `supervisor/upstream_sources.py` to emit canonical 10-column `cbam_cn_rules` tuples across all five UK CBAM sectors plus EU-only `27160000`, maintaining `>= 550` UK CN rows.
3. Let the verification gate run `npm run typecheck`, `npm test`, and `pytest supervisor/tests`.
