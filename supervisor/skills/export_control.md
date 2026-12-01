# Export Control Schedule Repair Skill (`export_control`)

## Scope
Use ONLY when `export_control_schedule` fails statutory dual-use / UK Military List / TARIC CN correlation validation in `supervisor/upstream_sources.py` (`load_export_control_schedule`) or `supervisor/snapshot_builder.py`.

## Hard Invariants
1. **Test Immutability:** NEVER edit, delete, skip, or weaken any file under `tests/` or `supervisor/tests/`.
2. **Zero-Token Plane 1:** NEVER add LLM SDKs or live network calls inside `src/packs/export_control/`.
3. **Referential Integrity:** Every `control_code` in `export_control_cn_correlations` MUST exist in `export_control_entries` so SQLite `PRAGMA foreign_key_check` passes cleanly.
4. **Zero False Data Mandate:** Only include verified Regulation (EU) 2021/821 Annex I (Categories 0–9), UK Export Control Order 2008 Schedule 2 (UK Military List, `category = 99`), and indicative TARIC CN correlations.

## Repair Procedure
1. Inspect the missing categories, insufficient coverage, or orphaned CN correlations in `error_signature`.
2. Patch `_export_control_entries_rows` / `_export_control_cn_correlations_rows` in `supervisor/snapshot_builder.py` and keep `load_export_control_schedule` in `supervisor/upstream_sources.py` consistent.
3. Let the verification gate run `npm run typecheck`, `npm test`, and `pytest supervisor/tests`.
