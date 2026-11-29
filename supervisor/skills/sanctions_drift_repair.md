# Sanctions Upstream Drift Repair Skill (`sanctions`)

## Scope
Use ONLY when `uk_fcdo_sanctions` (`UK-Sanctions-List.csv`) or `us_ofac_sdn` (`SDN.CSV`) returns a schema drift signature in `supervisor/upstream_sources.py`.

## Hard Invariants
1. **Test Immutability:** NEVER edit, delete, skip, or weaken any file under `tests/` or `supervisor/tests/`.
2. **Zero-Token Plane 1:** NEVER introduce live LLM calls or runtime network fetches into `src/packs/sanctions/`.
3. **Zero Implicit HTTP Retries:** Preserve `retries=0` and immediate halt on HTTP `400`, `401`, or `403`.
4. **Dune Fail-Fast:** Never silently drop sanctions records or return empty lists when upstream CSV columns change.

## Repair Procedure
1. Inspect the drifted CSV headers or column layout in `sample_payload_excerpt`.
2. Update header/column mapping in `fetch_uk_fcdo_sanctions` or `fetch_us_ofac_sdn` inside `supervisor/upstream_sources.py`, preserving `normalize_entity_text` normalization and exact tuple ordering for `sanctions_entries` and `sanctions_aliases`.
3. Keep the diff minimal; do not alter unrelated modules.
4. Let the verification gate execute `npm run typecheck`, `npm test`, and `pytest supervisor/tests`.
