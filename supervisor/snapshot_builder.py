from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import tempfile
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
SCHEMA_SQL_PATH = REPO_ROOT / "src" / "storage" / "schema.sql"
SNAPSHOT_SCHEMA_VERSION = "1.0.0"

_NON_ALNUM_RE = re.compile(r"[^a-z0-9\s]+")
_MULTI_SPACE_RE = re.compile(r"\s+")


def normalize_entity_text(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    lowered = ascii_only.lower()
    cleaned = _NON_ALNUM_RE.sub(" ", lowered)
    return _MULTI_SPACE_RE.sub(" ", cleaned).strip()


def _openapi_31_schema_pack() -> dict[str, Any]:
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "OpenAPI 3.1.0 Structural Validation Schema",
        "type": "object",
        "required": ["openapi", "info"],
        "anyOf": [
            {"required": ["paths"]},
            {"required": ["components"]},
            {"required": ["webhooks"]},
        ],
        "properties": {
            "openapi": {"type": "string", "pattern": "^3\\.1\\.\\d+(-.+)?$"},
            "jsonSchemaDialect": {"type": "string", "format": "uri"},
            "info": {
                "type": "object",
                "required": ["title", "version"],
                "properties": {
                    "title": {"type": "string", "minLength": 1},
                    "summary": {"type": "string"},
                    "description": {"type": "string"},
                    "termsOfService": {"type": "string", "format": "uri"},
                    "version": {"type": "string", "minLength": 1},
                    "license": {
                        "type": "object",
                        "required": ["name"],
                        "properties": {
                            "name": {"type": "string", "minLength": 1},
                            "identifier": {"type": "string"},
                            "url": {"type": "string", "format": "uri"},
                        },
                        "not": {"required": ["identifier", "url"]},
                    },
                },
            },
            "servers": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["url"],
                    "properties": {
                        "url": {"type": "string", "minLength": 1},
                        "description": {"type": "string"},
                    },
                },
            },
            "paths": {
                "type": "object",
                "patternProperties": {
                    "^/": {
                        "type": "object",
                        "properties": {
                            "get": {"$ref": "#/$defs/operation"},
                            "post": {"$ref": "#/$defs/operation"},
                            "put": {"$ref": "#/$defs/operation"},
                            "patch": {"$ref": "#/$defs/operation"},
                            "delete": {"$ref": "#/$defs/operation"},
                            "head": {"$ref": "#/$defs/operation"},
                            "options": {"$ref": "#/$defs/operation"},
                            "trace": {"$ref": "#/$defs/operation"},
                        },
                    }
                },
                "additionalProperties": False,
            },
            "webhooks": {"type": "object"},
            "components": {
                "type": "object",
                "properties": {
                    "schemas": {"type": "object"},
                    "securitySchemes": {
                        "type": "object",
                        "additionalProperties": {
                            "type": "object",
                            "required": ["type"],
                            "properties": {
                                "type": {
                                    "type": "string",
                                    "enum": [
                                        "apiKey",
                                        "http",
                                        "mutualTLS",
                                        "oauth2",
                                        "openIdConnect",
                                    ],
                                }
                            },
                        },
                    },
                },
            },
            "security": {
                "type": "array",
                "items": {"type": "object"},
            },
        },
        "$defs": {
            "operation": {
                "type": "object",
                "required": ["responses"],
                "properties": {
                    "operationId": {"type": "string", "minLength": 1},
                    "summary": {"type": "string"},
                    "description": {"type": "string"},
                    "deprecated": {"type": "boolean"},
                    "security": {"type": "array", "items": {"type": "object"}},
                    "responses": {
                        "type": "object",
                        "minProperties": 1,
                        "patternProperties": {
                            "^(default|[1-5][0-9X]{2})$": {
                                "type": "object",
                                "anyOf": [
                                    {"required": ["description"]},
                                    {"required": ["$ref"]},
                                ],
                            }
                        },
                        "additionalProperties": False,
                    },
                },
            }
        },
    }


def _ukcore_fhir_r4_rules() -> dict[str, Any]:
    return {
        "fhirVersion": "4.0.1",
        "ukCoreRelease": "STU3",
        "nhsNumberSystem": "https://fhir.nhs.uk/Id/nhs-number",
        "odsOrganizationSystem": "https://fhir.nhs.uk/Id/ods-organization-code",
        "sdsUserIdSystem": "https://fhir.nhs.uk/Id/sds-user-id",
        "snomedSystem": "http://snomed.info/sct",
        "dmdSystem": "https://dmd.nhs.uk",
        "odsCodePattern": "^[A-Z0-9]{3,8}$",
        "profiles": {
            "UKCore-Patient": {
                "resourceType": "Patient",
                "requiredFields": ["identifier", "name"],
                "requireNhsNumber": True,
                "allowedGender": ["male", "female", "other", "unknown"],
            },
            "UKCore-Organization": {
                "resourceType": "Organization",
                "requiredFields": ["identifier", "name"],
                "requireOdsCode": True,
            },
            "UKCore-Practitioner": {
                "resourceType": "Practitioner",
                "requiredFields": ["identifier", "name"],
                "requireSdsOrGmc": True,
            },
            "FHIR-R4-Base": {
                "resourceType": None,
                "requiredFields": ["resourceType"],
            },
        },
    }


def _gpdo_statutory_rules() -> list[tuple[str, str, str, dict[str, Any], str]]:
    return [
        (
            "GPDO_2015_PART1_CLASS_A",
            "SI 2015/596 Schedule 2, Part 1, Class A",
            "CLASS_A",
            {
                "maxCurtilageCoveragePct": 50.0,
                "singleStoreyMaxHeightM": 4.0,
                "eavesWithin2mMaxHeightM": 3.0,
                "boundaryThresholdM": 2.0,
                "rearProjectionSinglePdM": {
                    "DETACHED": 4.0,
                    "SEMI_DETACHED": 3.0,
                    "TERRACED": 3.0,
                },
                "rearProjectionSinglePriorApprovalM": {
                    "DETACHED": 8.0,
                    "SEMI_DETACHED": 6.0,
                    "TERRACED": 6.0,
                },
                "twoStoreyMaxRearProjectionM": 3.0,
                "twoStoreyMinRearBoundaryDistanceM": 7.0,
                "sideExtensionMaxHeightM": 4.0,
                "sideExtensionMaxWidthRatio": 0.5,
            },
            "2015-04-15",
        ),
        (
            "GPDO_2015_PART1_CLASS_E",
            "SI 2015/596 Schedule 2, Part 1, Class E",
            "CLASS_E",
            {
                "maxCurtilageCoveragePct": 50.0,
                "maxEavesHeightM": 2.5,
                "boundaryThresholdM": 2.0,
                "within2mMaxHeightM": 2.5,
                "dualPitchedMaxHeightM": 4.0,
                "otherRoofMaxHeightM": 3.0,
            },
            "2015-04-15",
        ),
        (
            "GPDO_2015_PART1_CLASS_B",
            "SI 2015/596 Schedule 2, Part 1, Class B",
            "CLASS_B",
            {
                "maxAdditionalVolumeCubicM": {
                    "TERRACED": 40.0,
                    "SEMI_DETACHED": 50.0,
                    "DETACHED": 50.0,
                },
                "minEavesSetbackCm": 20.0,
                "prohibitedOnArticle23Land": True,
            },
            "2015-04-15",
        ),
    ]


def _seed_fixture_data(conn: sqlite3.Connection, built_at_utc: str) -> None:
    uk_commodities = [
        (
            "3209100000",
            "Paints and varnishes based on acrylic or vinyl polymers, dispersed or dissolved in an aqueous medium",
            6.0,
            None,
            20.0,
            json.dumps({"EU": 0.0, "CA": 0.0, "JP": 0.0, "AU": 0.0, "NZ": 0.0}),
            None,
            "2026-01-01",
        ),
        (
            "8517130000",
            "Smartphones for cellular networks or for other wireless networks",
            0.0,
            None,
            20.0,
            json.dumps({"EU": 0.0, "US": 0.0, "CN": 0.0}),
            "p/st",
            "2026-01-01",
        ),
        (
            "6109100010",
            "T-shirts, singlets and other vests, knitted or crocheted, of cotton",
            12.0,
            None,
            20.0,
            json.dumps({"EU": 0.0, "TR": 0.0, "DCTS_LDC": 0.0}),
            "p/st",
            "2026-01-01",
        ),
        (
            "7606129200",
            "Aluminium alloy plates, sheets and strip, rectangular, thickness > 0.2 mm",
            6.0,
            None,
            20.0,
            json.dumps({"EU": 0.0, "NO": 0.0}),
            "kg",
            "2026-01-01",
        ),
    ]
    conn.executemany(
        """
        INSERT INTO uk_tariff_commodities
        (code, description, third_country_duty_pct, specific_duty_json, vat_rate_pct,
         preferential_rates_json, supplementary_unit, effective_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        uk_commodities,
    )

    us_hts = [
        (
            "8517.13.00.00",
            "Smartphones for cellular networks or for other wireless networks",
            0.0,
            None,
            json.dumps({"USMCA": 0.0, "AU": 0.0, "KR": 0.0}),
            35.0,
            "No.",
            "LIST_4A",
            0.0,
        ),
        (
            "7606.12.30.30",
            "Aluminum alloy plates, sheets and strip, rectangular, not clad, thickness <= 6.3 mm",
            3.0,
            None,
            json.dumps({"USMCA": 0.0, "AU": 0.0}),
            30.0,
            "kg",
            "LIST_3",
            10.0,
        ),
        (
            "6109.10.00.12",
            "Men's T-shirts, knitted or crocheted, of cotton",
            16.5,
            None,
            json.dumps({"USMCA": 0.0, "CAFTA-DR": 0.0}),
            90.0,
            "doz",
            "LIST_4A",
            0.0,
        ),
        (
            "3209.10.00.00",
            "Paints and varnishes based on acrylic or vinyl polymers, in aqueous medium",
            5.1,
            None,
            json.dumps({"USMCA": 0.0, "AU": 0.0, "SG": 0.0}),
            25.0,
            "liters",
            "LIST_3",
            0.0,
        ),
    ]
    conn.executemany(
        """
        INSERT INTO us_hts_commodities
        (hts_code, description, general_rate_pct, specific_duty_json, special_rates_json,
         col2_rate_pct, unit_of_qty, section_301_list, section_232_rate_pct)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        us_hts,
    )

    us_remedies = [
        (
            "SEC301_LIST3_CN_7606",
            "SECTION_301_LIST_3",
            "CN",
            25.0,
            "7606",
            "USTR Section 301 List 3 (9903.88.03)",
        ),
        (
            "SEC301_LIST3_CN_3209",
            "SECTION_301_LIST_3",
            "CN",
            25.0,
            "3209",
            "USTR Section 301 List 3 (9903.88.03)",
        ),
        (
            "SEC301_LIST4A_CN_6109",
            "SECTION_301_LIST_4A",
            "CN",
            7.5,
            "6109",
            "USTR Section 301 List 4A (9903.88.15)",
        ),
        (
            "SEC232_ALUM_ALL_7606",
            "SECTION_232_ALUMINUM",
            "*",
            10.0,
            "7606",
            "Proclamation 9704 Section 232 Aluminum (9903.85.01)",
        ),
    ]
    conn.executemany(
        """
        INSERT INTO us_trade_remedies
        (remedy_id, list_code, origin_iso2, additional_rate_pct, hts_prefix, legal_authority)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        us_remedies,
    )

    sanctions_rows = [
        (
            "fcdo-RUS0196",
            "UK_FCDO",
            "RUS0196",
            "ENTITY",
            "Sberbank of Russia",
            normalize_entity_text("Sberbank of Russia"),
            "The Russia (Sanctions) (EU Exit) Regulations 2019",
            "2022-03-01",
            "RU",
        ),
        (
            "fcdo-RUS0201",
            "UK_FCDO",
            "RUS0201",
            "ENTITY",
            "VTB Bank (Public Joint-Stock Company)",
            normalize_entity_text("VTB Bank (Public Joint-Stock Company)"),
            "The Russia (Sanctions) (EU Exit) Regulations 2019",
            "2022-02-24",
            "RU",
        ),
        (
            "fcdo-DPR0041",
            "UK_FCDO",
            "DPR0041",
            "INDIVIDUAL",
            "Kim Chol Sam",
            normalize_entity_text("Kim Chol Sam"),
            "The Democratic People's Republic of Korea (Sanctions) (EU Exit) Regulations 2019",
            "2016-03-02",
            "KP",
        ),
        (
            "ofac-15036",
            "US_OFAC",
            "OFAC-15036",
            "ENTITY",
            "Banco Nacional de Cuba",
            normalize_entity_text("Banco Nacional de Cuba"),
            "CUBA",
            "1994-01-01",
            "CU",
        ),
        (
            "ofac-36510",
            "US_OFAC",
            "OFAC-36510",
            "VESSEL",
            "MV Lana",
            normalize_entity_text("MV Lana"),
            "RUSSIA-EO14024",
            "2022-05-08",
            "RU",
        ),
    ]
    conn.executemany(
        """
        INSERT INTO sanctions_entries
        (id, source, unique_ref, entity_type, primary_name, normalized_name, regime, listed_on, country)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        sanctions_rows,
    )

    aliases_rows = [
        ("fcdo-RUS0196", "Sberbank PAO", normalize_entity_text("Sberbank PAO")),
        ("fcdo-RUS0196", "Sberbank Rossii", normalize_entity_text("Sberbank Rossii")),
        ("fcdo-RUS0201", "VTB Bank PJSC", normalize_entity_text("VTB Bank PJSC")),
        ("ofac-15036", "National Bank of Cuba", normalize_entity_text("National Bank of Cuba")),
        ("ofac-36510", "Pegas", normalize_entity_text("Pegas")),
    ]
    conn.executemany(
        """
        INSERT INTO sanctions_aliases (entry_id, alias_name, normalized_alias)
        VALUES (?, ?, ?)
        """,
        aliases_rows,
    )

    companies_rows = [
        (
            "00445790",
            "TESCO PLC",
            normalize_entity_text("TESCO PLC"),
            "active",
            "plc",
            "1947-11-27",
            json.dumps(["47110"]),
            0,
        ),
        (
            "02091316",
            "VODAFONE GROUP PUBLIC LIMITED COMPANY",
            normalize_entity_text("VODAFONE GROUP PUBLIC LIMITED COMPANY"),
            "active",
            "plc",
            "1984-07-17",
            json.dumps(["61200", "64209"]),
            0,
        ),
        (
            "07569031",
            "CARILLION CONSTRUCTION LIMITED",
            normalize_entity_text("CARILLION CONSTRUCTION LIMITED"),
            "liquidation",
            "ltd",
            "2011-03-17",
            json.dumps(["41201"]),
            1,
        ),
        (
            "09999999",
            "DISSOLVED EXAMPLE TRADING LTD",
            normalize_entity_text("DISSOLVED EXAMPLE TRADING LTD"),
            "dissolved",
            "ltd",
            "2016-01-15",
            json.dumps(["46900"]),
            0,
        ),
    ]
    conn.executemany(
        """
        INSERT INTO uk_companies
        (company_number, company_name, normalized_name, company_status, company_category,
         incorporation_date, sic_codes_json, insolvency_flag)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        companies_rows,
    )

    rule_packs = [
        (
            "openapi_31",
            "3.1.0",
            json.dumps(_openapi_31_schema_pack()),
            "https://spec.openapis.org/oas/3.1/schema/2022-10-07",
        ),
        (
            "ukcore_fhir_r4",
            "STU3-R4",
            json.dumps(_ukcore_fhir_r4_rules()),
            "https://simplifier.net/hl7fhirukcorer4",
        ),
    ]
    conn.executemany(
        """
        INSERT INTO validation_rule_packs (pack_key, version, schema_json, source_url)
        VALUES (?, ?, ?, ?)
        """,
        rule_packs,
    )

    gpdo_rows = [
        (rule_id, citation, class_code, json.dumps(payload), effective_from)
        for rule_id, citation, class_code, payload, effective_from in _gpdo_statutory_rules()
    ]
    conn.executemany(
        """
        INSERT INTO gpdo_statutory_rules (rule_id, si_citation, class_code, rule_json, effective_from)
        VALUES (?, ?, ?, ?, ?)
        """,
        gpdo_rows,
    )

    meta_rows = [
        ("schema_version", SNAPSHOT_SCHEMA_VERSION),
        ("built_at_utc", built_at_utc),
        (
            "source_digests_json",
            json.dumps(
                {
                    "mode": "fixture",
                    "uk_tariff": "https://www.trade-tariff.service.gov.uk/api/v2",
                    "us_hts": "https://hts.usitc.gov/reststop",
                    "uk_fcdo": "https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv",
                    "us_ofac": "https://sanctionslist.ofac.treas.gov/",
                    "gpdo": "https://www.legislation.gov.uk/uksi/2015/596/contents",
                }
            ),
        ),
    ]
    conn.executemany("INSERT INTO snapshot_meta (key, value) VALUES (?, ?)", meta_rows)


def _compute_sha256(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def _collect_row_counts(conn: sqlite3.Connection) -> dict[str, int]:
    tables = [
        "uk_tariff_commodities",
        "us_hts_commodities",
        "us_trade_remedies",
        "sanctions_entries",
        "sanctions_aliases",
        "uk_companies",
        "validation_rule_packs",
        "gpdo_statutory_rules",
    ]
    counts: dict[str, int] = {}
    for table in tables:
        cursor = conn.execute(f"SELECT COUNT(*) FROM {table}")
        counts[table] = int(cursor.fetchone()[0])
    return counts


def _verify_sqlite_integrity(conn: sqlite3.Connection) -> None:
    integrity_rows = conn.execute("PRAGMA integrity_check;").fetchall()
    if integrity_rows != [("ok",)]:
        raise RuntimeError(f"SQLite PRAGMA integrity_check failed: {integrity_rows!r}")
    fk_violations = conn.execute("PRAGMA foreign_key_check;").fetchall()
    if fk_violations:
        raise RuntimeError(
            f"SQLite PRAGMA foreign_key_check failed with {len(fk_violations)} violation(s): {fk_violations[:5]!r}"
        )


def build_snapshot(
    output_sqlite: Path,
    manifest_path: Path | None = None,
    *,
    mode: str = "fixture",
    built_at_utc: str | None = None,
    production_payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if mode not in {"fixture", "production"}:
        raise ValueError(f"Unsupported snapshot build mode: {mode}")
    if not SCHEMA_SQL_PATH.exists():
        raise FileNotFoundError(f"Missing SQLite schema DDL at {SCHEMA_SQL_PATH}")
    if mode == "production" and production_payload is None:
        raise ValueError(
            "Production snapshot build requires verified upstream production_payload."
        )

    target_manifest = manifest_path or output_sqlite.with_suffix(".manifest.json")
    output_sqlite.parent.mkdir(parents=True, exist_ok=True)
    target_manifest.parent.mkdir(parents=True, exist_ok=True)

    timestamp = built_at_utc or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    schema_sql = SCHEMA_SQL_PATH.read_text(encoding="utf-8")

    sqlite_fd, tmp_sqlite_str = tempfile.mkstemp(
        prefix=f".{output_sqlite.name}.",
        suffix=".tmp",
        dir=output_sqlite.parent,
    )
    os.close(sqlite_fd)
    tmp_sqlite = Path(tmp_sqlite_str)
    tmp_manifest: Path | None = None

    try:
        conn = sqlite3.connect(tmp_sqlite)
        try:
            conn.execute("PRAGMA journal_mode = DELETE;")
            conn.executescript(schema_sql)
            conn.execute("PRAGMA foreign_keys = ON;")
            if mode == "fixture":
                _seed_fixture_data(conn, timestamp)
            else:
                assert production_payload is not None
                _seed_production_data(conn, timestamp, production_payload)
            conn.commit()
            conn.execute("VACUUM;")
            _verify_sqlite_integrity(conn)
            row_counts = _collect_row_counts(conn)
        finally:
            conn.close()

        sqlite_sha256 = _compute_sha256(tmp_sqlite)
        manifest = {
            "schemaVersion": SNAPSHOT_SCHEMA_VERSION,
            "builtAtUtc": timestamp,
            "sqliteSha256": sqlite_sha256,
            "rowCounts": row_counts,
        }

        manifest_fd, tmp_manifest_str = tempfile.mkstemp(
            prefix=f".{target_manifest.name}.",
            suffix=".tmp",
            dir=target_manifest.parent,
        )
        os.close(manifest_fd)
        tmp_manifest = Path(tmp_manifest_str)
        tmp_manifest.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

        os.replace(tmp_sqlite, output_sqlite)
        os.replace(tmp_manifest, target_manifest)
        return manifest
    except BaseException:
        tmp_sqlite.unlink(missing_ok=True)
        if tmp_manifest is not None:
            tmp_manifest.unlink(missing_ok=True)
        raise


def _seed_production_data(
    conn: sqlite3.Connection,
    built_at_utc: str,
    payload: dict[str, Any],
) -> None:
    uk_rows = payload["uk_tariff_commodities"]
    us_rows = payload["us_hts_commodities"]
    remedy_rows = payload["us_trade_remedies"]
    sanctions_rows = payload["sanctions_entries"]
    alias_rows = payload["sanctions_aliases"]
    company_rows = payload["uk_companies"]

    if not uk_rows:
        raise ValueError(
            "Production snapshot payload must include non-empty uk_tariff_commodities."
        )
    if not us_rows:
        raise ValueError(
            "Production snapshot payload must include non-empty us_hts_commodities."
        )
    if not sanctions_rows:
        raise ValueError(
            "Production snapshot payload must include non-empty sanctions_entries."
        )
    sanctions_sources = {str(row[1]) for row in sanctions_rows if len(row) > 1}
    missing_sources = sorted({"UK_FCDO", "US_OFAC"} - sanctions_sources)
    if missing_sources:
        raise ValueError(
            f"Production snapshot sanctions_entries missing required sources: {', '.join(missing_sources)}."
        )

    conn.executemany(
        """
        INSERT INTO uk_tariff_commodities
        (code, description, third_country_duty_pct, specific_duty_json, vat_rate_pct,
         preferential_rates_json, supplementary_unit, effective_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        uk_rows,
    )
    conn.executemany(
        """
        INSERT INTO us_hts_commodities
        (hts_code, description, general_rate_pct, specific_duty_json, special_rates_json,
         col2_rate_pct, unit_of_qty, section_301_list, section_232_rate_pct)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        us_rows,
    )
    conn.executemany(
        """
        INSERT INTO us_trade_remedies
        (remedy_id, list_code, origin_iso2, additional_rate_pct, hts_prefix, legal_authority)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        remedy_rows,
    )
    conn.executemany(
        """
        INSERT INTO sanctions_entries
        (id, source, unique_ref, entity_type, primary_name, normalized_name, regime, listed_on, country)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        sanctions_rows,
    )
    conn.executemany(
        """
        INSERT INTO sanctions_aliases (entry_id, alias_name, normalized_alias)
        VALUES (?, ?, ?)
        """,
        alias_rows,
    )
    conn.executemany(
        """
        INSERT INTO uk_companies
        (company_number, company_name, normalized_name, company_status, company_category,
         incorporation_date, sic_codes_json, insolvency_flag)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        company_rows,
    )
    conn.executemany(
        """
        INSERT INTO validation_rule_packs (pack_key, version, schema_json, source_url)
        VALUES (?, ?, ?, ?)
        """,
        [
            (
                "openapi_31",
                "3.1.0",
                json.dumps(_openapi_31_schema_pack()),
                "https://spec.openapis.org/oas/3.1/schema/2022-10-07",
            ),
            (
                "ukcore_fhir_r4",
                "STU3-R4",
                json.dumps(_ukcore_fhir_r4_rules()),
                "https://simplifier.net/hl7fhirukcorer4",
            ),
        ],
    )
    conn.executemany(
        """
        INSERT INTO gpdo_statutory_rules (rule_id, si_citation, class_code, rule_json, effective_from)
        VALUES (?, ?, ?, ?, ?)
        """,
        [
            (rule_id, citation, class_code, json.dumps(rule_obj), effective_from)
            for rule_id, citation, class_code, rule_obj, effective_from in _gpdo_statutory_rules()
        ],
    )
    conn.executemany(
        "INSERT INTO snapshot_meta (key, value) VALUES (?, ?)",
        [
            ("schema_version", SNAPSHOT_SCHEMA_VERSION),
            ("built_at_utc", built_at_utc),
            ("source_digests_json", json.dumps(payload.get("source_digests", {}))),
        ],
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Build deterministic PaidMCP SQLite snapshot.")
    parser.add_argument("--mode", choices=["fixture", "production"], default="fixture")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, default=None)
    args = parser.parse_args()
    manifest = build_snapshot(args.output, args.manifest, mode=args.mode)
    print(json.dumps(manifest))


if __name__ == "__main__":
    main()
