# AML Country Risk Schedule Repair Skill (`aml`)

## Scope
Use ONLY when `aml_country_risk` fails statutory schedule validation in `supervisor/upstream_sources.py` (`load_aml_country_risk_schedule`) or `supervisor/snapshot_builder.py` (`_aml_country_risk_rows`).

## Hard Invariants
1. **Test Immutability:** NEVER edit, delete, skip, or weaken any file under `tests/` or `supervisor/tests/`.
2. **Zero-Token Plane 1:** NEVER add live LLM calls or runtime HTTP lookups inside `src/packs/aml/`.
3. **Statutory Parity:** Keep `uk_mlr_high_risk = 1` strictly synchronized with all FATF Black List and Grey List jurisdictions per UK MLR 2017 (SI 2024/69).
4. **Zero False Data Mandate:** Only encode verified FATF Plenary, ECOFIN EU Non-Cooperative Tax List, UK SAMLA 2018 / ECJU, EU CFSP, and US OFAC comprehensive embargo designations.

## Repair Procedure
1. Inspect the drifted count or missing ISO-2 codes in `error_signature` and `sample_payload_excerpt`.
2. Update the declarative jurisdiction sets and `_AML_COUNTRY_NAMES` inside `supervisor/snapshot_builder.py` and corresponding coverage assertions in `load_aml_country_risk_schedule` inside `supervisor/upstream_sources.py`.
3. Let the verification gate run `npm run typecheck`, `npm test`, and `pytest supervisor/tests`.
