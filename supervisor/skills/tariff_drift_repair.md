# Tariff Upstream Drift Repair Skill (`tariff`)

## Scope
Use ONLY when `uk_trade_tariff` (`trade-tariff.service.gov.uk/api/v2`) or `usitc_hts` (`hts.usitc.gov/reststop`) returns a schema drift signature in `supervisor/upstream_sources.py`.

## Hard Invariants
1. **Test Immutability:** NEVER edit, delete, skip, or weaken any file under `tests/` or `supervisor/tests/`.
2. **Zero-Token Plane 1:** NEVER add LLM SDKs or outbound network calls inside `src/`.
3. **Zero Implicit HTTP Retries:** Keep `retries=0` on every `httpx.HTTPTransport` and invoke `validate_http_client_policy(0, resp.status_code)` on every response.
4. **Dune Fail-Fast:** Never swallow parsing errors or fabricate default duty rates (`0.0`). Raise `SchemaDriftError` when required upstream fields are absent.

## Repair Procedure
1. Inspect `error_signature` and `sample_payload_excerpt` in the drift report.
2. Update field extraction strictly inside `supervisor/upstream_sources.py` (`fetch_uk_trade_tariff` or `fetch_usitc_hts`) to map the renamed/relocated upstream fields onto the canonical `uk_tariff_commodities` / `us_hts_commodities` tuple contract expected by `supervisor/snapshot_builder.py`.
3. Keep the diff minimal and deterministic.
4. Let the verification gate execute `npm run typecheck`, `npm test`, and `pytest supervisor/tests`.
