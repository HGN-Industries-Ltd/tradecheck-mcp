# Snapshot Schema & Regulatory Rule Drift Repair Skill (`snapshot_schema`)

## Scope
Use ONLY when `validation_rule_packs` (`openapi_31`, `ukcore_fhir_r4`), `gpdo_statutory_rules`, or `src/storage/schema.sql` / `supervisor/snapshot_builder.py` fails deterministic schema verification.

## Hard Invariants
1. **Test Immutability:** NEVER edit, delete, skip, or weaken any file under `tests/` or `supervisor/tests/`.
2. **Read-Only Plane 1 Contract:** Preserve `SNAPSHOT_SCHEMA_VERSION` compatibility and SHA-256 manifest verification between `supervisor/snapshot_builder.py` and `src/storage/snapshot_store.ts`.
3. **Zero False Data Mandate:** Never fabricate statutory citations, rule thresholds, or schema definitions.

## Repair Procedure
1. Inspect the checksum or column drift in `error_signature` and `sample_payload_excerpt`.
2. Apply the minimal deterministic patch in `supervisor/snapshot_builder.py` or `supervisor/upstream_sources.py` so candidate SQLite snapshots satisfy `src/storage/schema.sql` and all existing Plane 1 and Plane 2 assertions.
3. Let the verification gate execute `npm run typecheck`, `npm test`, and `pytest supervisor/tests`.
