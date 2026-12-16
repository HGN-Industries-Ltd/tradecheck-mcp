from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

UK_CBAM_COMMENCEMENT_DATE = "2027-01-01"
CUTOVER_TIMESTAMP_UTC = "2027-01-01T00:00:00Z"


@dataclass(frozen=True)
class CutoverReadinessReport:
    status: Literal["PRE_CUTOVER_READY", "CUTOVER_VERIFIED", "CUTOVER_FAILED"]
    as_of_date: str
    snapshot_built_at_utc: str
    uk_cbam_commencement_date: str
    cbam_row_count: int
    expired_uk_tariff_codes: tuple[str, ...]
    errors: tuple[str, ...]


def verify_2027_cutover_readiness(
    sqlite_path: Path,
    manifest_path: Path,
    *,
    as_of_date: str | None = None,
) -> CutoverReadinessReport:
    effective_date = as_of_date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if not sqlite_path.exists():
        raise FileNotFoundError(f"SQLite snapshot not found: {sqlite_path}")
    if not manifest_path.exists():
        raise FileNotFoundError(f"Snapshot manifest not found: {manifest_path}")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    built_at_utc = str(manifest.get("builtAtUtc") or "")

    errors: list[str] = []
    conn = sqlite3.connect(sqlite_path)
    try:
        cbam_row = conn.execute("SELECT COUNT(*) FROM cbam_cn_rules").fetchone()
        cbam_count = int(cbam_row[0]) if cbam_row else 0
        if cbam_count <= 0:
            errors.append("Snapshot contains 0 cbam_cn_rules rows.")

        cols = {
            str(row[1])
            for row in conn.execute("PRAGMA table_info(uk_tariff_commodities)").fetchall()
        }
        expired_codes: list[str] = []
        if "validity_end_date" in cols:
            rows = conn.execute(
                """
                SELECT code, validity_end_date
                FROM uk_tariff_commodities
                WHERE validity_end_date IS NOT NULL AND validity_end_date < ?
                ORDER BY code
                """,
                (effective_date,),
            ).fetchall()
            expired_codes = [str(r[0]) for r in rows]
            if expired_codes:
                errors.append(
                    f"Found {len(expired_codes)} uk_tariff_commodities row(s) expired before {effective_date}: {', '.join(expired_codes[:10])}"
                )
    finally:
        conn.close()

    if effective_date >= UK_CBAM_COMMENCEMENT_DATE and built_at_utc < CUTOVER_TIMESTAMP_UTC:
        errors.append(
            f"Snapshot builtAtUtc ({built_at_utc}) was built before {UK_CBAM_COMMENCEMENT_DATE} statutory UK CBAM & tariff cutover."
        )

    if errors:
        status: Literal["PRE_CUTOVER_READY", "CUTOVER_VERIFIED", "CUTOVER_FAILED"] = "CUTOVER_FAILED"
    elif effective_date >= UK_CBAM_COMMENCEMENT_DATE:
        status = "CUTOVER_VERIFIED"
    else:
        status = "PRE_CUTOVER_READY"

    return CutoverReadinessReport(
        status=status,
        as_of_date=effective_date,
        snapshot_built_at_utc=built_at_utc,
        uk_cbam_commencement_date=UK_CBAM_COMMENCEMENT_DATE,
        cbam_row_count=cbam_count,
        expired_uk_tariff_codes=tuple(expired_codes),
        errors=tuple(errors),
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify 1 Jan 2027 UK CBAM commencement and tariff suspension cutover readiness."
    )
    parser.add_argument("--sqlite", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--as-of-date", type=str, default=None)
    args = parser.parse_args()

    report = verify_2027_cutover_readiness(
        args.sqlite, args.manifest, as_of_date=args.as_of_date
    )
    print(
        json.dumps(
            {
                "status": report.status,
                "asOfDate": report.as_of_date,
                "snapshotBuiltAtUtc": report.snapshot_built_at_utc,
                "ukCbamCommencementDate": report.uk_cbam_commencement_date,
                "cbamRowCount": report.cbam_row_count,
                "expiredUkTariffCodes": list(report.expired_uk_tariff_codes),
                "errors": list(report.errors),
            },
            indent=2,
        )
    )
    return 0 if report.status != "CUTOVER_FAILED" else 1


if __name__ == "__main__":
    sys.exit(main())
