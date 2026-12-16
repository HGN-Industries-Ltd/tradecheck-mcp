from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import sqlite3
import tempfile
import unicodedata
from collections.abc import Mapping
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_pem_private_key, load_pem_public_key

REPO_ROOT = Path(__file__).resolve().parent.parent
SCHEMA_SQL_PATH = REPO_ROOT / "src" / "storage" / "schema.sql"
SNAPSHOT_SCHEMA_VERSION = "1.0.0"

CORE_ROW_DROP_GUARD_TABLES: tuple[str, ...] = (
    "uk_tariff_commodities",
    "us_hts_commodities",
    "us_trade_remedies",
    "sanctions_entries",
    "sanctions_aliases",
    "uk_companies",
    "validation_rule_packs",
    "gpdo_statutory_rules",
    "cbam_cn_rules",
    "aml_country_risk",
    "export_control_entries",
    "export_control_cn_correlations",
)


class SnapshotRowDropError(RuntimeError):
    """Raised when a candidate snapshot drops >5% of rows from a previously populated table."""


def canonical_manifest_signing_payload(manifest: Mapping[str, Any]) -> bytes:
    row_counts = manifest["rowCounts"]
    sorted_row_counts = {str(key): int(row_counts[key]) for key in sorted(row_counts.keys())}
    canonical_obj = {
        "builtAtUtc": str(manifest["builtAtUtc"]),
        "rowCounts": sorted_row_counts,
        "schemaVersion": str(manifest["schemaVersion"]),
        "sqliteSha256": str(manifest["sqliteSha256"]),
    }
    return json.dumps(canonical_obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sign_manifest_ed25519(
    manifest: Mapping[str, Any],
    private_key_pem: str,
    key_id: str | None = None,
) -> dict[str, Any]:
    key = load_pem_private_key(private_key_pem.encode("utf-8"), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise TypeError("Snapshot signing key must be an Ed25519 private key.")
    payload = canonical_manifest_signing_payload(manifest)
    signature_b64 = base64.b64encode(key.sign(payload)).decode("ascii")
    signed = dict(manifest)
    signed["ed25519Signature"] = signature_b64
    if key_id:
        signed["ed25519KeyId"] = key_id
    return signed


def verify_manifest_ed25519(manifest: Mapping[str, Any], public_key_pem: str) -> bool:
    sig_raw = manifest.get("ed25519Signature")
    if not isinstance(sig_raw, str) or not sig_raw.strip():
        return False
    sig_bytes = base64.b64decode(sig_raw.strip(), validate=True)
    if len(sig_bytes) != 64:
        return False
    key = load_pem_public_key(public_key_pem.encode("utf-8"))
    if not isinstance(key, Ed25519PublicKey):
        raise TypeError("Snapshot verification key must be an Ed25519 public key.")
    payload = canonical_manifest_signing_payload(manifest)
    try:
        key.verify(sig_bytes, payload)
        return True
    except InvalidSignature:
        return False


def enforce_row_drop_guard(
    new_counts: Mapping[str, int],
    previous_counts: Mapping[str, int],
    *,
    max_drop_ratio: float = 0.05,
) -> None:
    violations: list[str] = []
    for table, prev_raw in sorted(previous_counts.items()):
        prev_val = int(prev_raw)
        if prev_val <= 0:
            continue
        new_val = int(new_counts.get(table, 0))
        if new_val < prev_val:
            drop_ratio = (prev_val - new_val) / prev_val
            if drop_ratio > max_drop_ratio:
                violations.append(
                    f"{table}: {prev_val} -> {new_val} (-{drop_ratio:.1%})"
                )
    if violations:
        raise SnapshotRowDropError(
            "Candidate snapshot aborted by >5% row-drop guard: " + "; ".join(violations)
        )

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


_UK_CBAM_STATUTORY_SOURCE = (
    "UK CBAM Force of Law Notice (HMRC, 16 Oct 2026) & Regulation (EU) 2023/956 Annex I"
)

EU_CBAM_ELECTRICITY_ROW: tuple[Any, ...] = (
    "27160000",
    "ELECTRICITY",
    "Electrical energy",
    0,
    1,
    None,
    0.0,
    "DIRECT_AND_INDIRECT",
    "Regulation (EU) 2023/956 Annex I (excluded from UK CBAM 2027)",
    "2026-01-01",
)


def _cbam_fixture_rules() -> list[tuple[Any, ...]]:
    return [
        (
            "25070080",
            "CEMENT",
            "Kaolinic clays (other than kaolin)",
            1,
            1,
            0.240,
            10.0,
            "DIRECT_AND_INDIRECT",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        (
            "25231000",
            "CEMENT",
            "Cement clinkers",
            1,
            1,
            1.433,
            10.0,
            "DIRECT_AND_INDIRECT",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        (
            "25232100",
            "CEMENT",
            "White Portland cement, whether or not artificially coloured",
            1,
            1,
            1.425,
            10.0,
            "DIRECT_AND_INDIRECT",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        (
            "25232900",
            "CEMENT",
            "Portland cement (excluding white, whether or not artificially coloured)",
            1,
            1,
            1.375,
            10.0,
            "DIRECT_AND_INDIRECT",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        (
            "25233000",
            "CEMENT",
            "Aluminous cement",
            1,
            1,
            2.075,
            10.0,
            "DIRECT_AND_INDIRECT",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        (
            "25239000",
            "CEMENT",
            "Cement, whether or not coloured (excluding Portland cement and aluminous cement)",
            1,
            1,
            1.441,
            10.0,
            "DIRECT_AND_INDIRECT",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        (
            "76011010",
            "ALUMINIUM",
            "Aluminium slabs, not alloyed, unwrought",
            1,
            1,
            2.058,
            10.0,
            "DIRECT_ONLY",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        (
            "28080000",
            "FERTILISERS",
            "Nitric acid; sulphonitric acids",
            1,
            1,
            2.048,
            0.0,
            "DIRECT_AND_INDIRECT",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        (
            "26011200",
            "IRON_AND_STEEL",
            "Agglomerated iron ores and concentrates (excluding roasted iron pyrites)",
            1,
            1,
            0.494,
            10.0,
            "DIRECT_ONLY",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        (
            "28041000",
            "HYDROGEN",
            "Hydrogen",
            1,
            1,
            28.378,
            10.0,
            "DIRECT_ONLY",
            _UK_CBAM_STATUTORY_SOURCE,
            "2026-10-16",
        ),
        EU_CBAM_ELECTRICITY_ROW,
    ]


_FATF_BLACK_LIST: frozenset[str] = frozenset({"KP", "IR", "MM"})
_FATF_GREY_LIST: frozenset[str] = frozenset(
    {
        "AO",
        "BO",
        "BA",
        "CM",
        "HT",
        "IQ",
        "KE",
        "KW",
        "LA",
        "LB",
        "NP",
        "PG",
        "SS",
        "SY",
        "VE",
        "VN",
        "VG",
        "YE",
    }
)
_EU_TAX_ANNEX_I: frozenset[str] = frozenset({"AS", "AI", "GU", "PW", "RU", "TC", "VI", "VU"})
_EU_TAX_ANNEX_II: frozenset[str] = frozenset(
    {"VG", "BN", "SZ", "GL", "JO", "ME", "MA", "PA", "TR", "VN"}
)
_UK_ARMS_EMBARGO: frozenset[str] = frozenset(
    {
        "AF",
        "BY",
        "MM",
        "CF",
        "CN",
        "HK",
        "KP",
        "CD",
        "HT",
        "IR",
        "LY",
        "RU",
        "SO",
        "SS",
        "SD",
        "SY",
        "VE",
        "ZW",
    }
)
_OFAC_COMPREHENSIVE_EMBARGO: frozenset[str] = frozenset({"CU", "IR", "KP", "SY"})
_EU_RESTRICTIVE_MEASURES: frozenset[str] = frozenset(
    {
        "BY",
        "MM",
        "CF",
        "CN",
        "KP",
        "CD",
        "HT",
        "IR",
        "LY",
        "RU",
        "SO",
        "SS",
        "SD",
        "SY",
        "VE",
        "ZW",
    }
)
_CLEAN_BASELINE_COUNTRIES: frozenset[str] = frozenset(
    {"GB", "US", "DE", "FR", "IE", "NL", "JP", "SG", "CH", "CA", "AU", "NZ"}
)

_AML_COUNTRY_NAMES: dict[str, str] = {
    "AF": "Afghanistan",
    "AI": "Anguilla",
    "AO": "Angola",
    "AS": "American Samoa",
    "AU": "Australia",
    "BA": "Bosnia and Herzegovina",
    "BN": "Brunei Darussalam",
    "BO": "Bolivia",
    "BY": "Belarus",
    "CA": "Canada",
    "CD": "Democratic Republic of the Congo",
    "CF": "Central African Republic",
    "CH": "Switzerland",
    "CM": "Cameroon",
    "CN": "China",
    "CU": "Cuba",
    "DE": "Germany",
    "FR": "France",
    "GB": "United Kingdom",
    "GL": "Greenland",
    "GU": "Guam",
    "HK": "Hong Kong",
    "HT": "Haiti",
    "IE": "Ireland",
    "IQ": "Iraq",
    "IR": "Iran",
    "JO": "Jordan",
    "JP": "Japan",
    "KE": "Kenya",
    "KP": "Democratic People's Republic of Korea",
    "KW": "Kuwait",
    "LA": "Lao PDR",
    "LB": "Lebanon",
    "LY": "Libya",
    "MA": "Morocco",
    "ME": "Montenegro",
    "MM": "Myanmar",
    "NL": "Netherlands",
    "NP": "Nepal",
    "NZ": "New Zealand",
    "PA": "Panama",
    "PG": "Papua New Guinea",
    "PW": "Palau",
    "RU": "Russian Federation",
    "SD": "Sudan",
    "SG": "Singapore",
    "SO": "Somalia",
    "SS": "South Sudan",
    "SY": "Syria",
    "SZ": "Eswatini",
    "TC": "Turks and Caicos Islands",
    "TR": "Türkiye",
    "US": "United States",
    "VE": "Venezuela",
    "VG": "British Virgin Islands",
    "VI": "U.S. Virgin Islands",
    "VN": "Vietnam",
    "VU": "Vanuatu",
    "YE": "Yemen",
    "ZW": "Zimbabwe",
}


def _aml_country_risk_rows() -> list[tuple[Any, ...]]:
    all_codes = sorted(
        _FATF_BLACK_LIST
        | _FATF_GREY_LIST
        | _EU_TAX_ANNEX_I
        | _EU_TAX_ANNEX_II
        | _UK_ARMS_EMBARGO
        | _OFAC_COMPREHENSIVE_EMBARGO
        | _EU_RESTRICTIVE_MEASURES
        | _CLEAN_BASELINE_COUNTRIES
    )
    rows: list[tuple[Any, ...]] = []
    for iso2 in all_codes:
        fatf_status = (
            "BLACK_LIST"
            if iso2 in _FATF_BLACK_LIST
            else "GREY_LIST"
            if iso2 in _FATF_GREY_LIST
            else "NONE"
        )
        uk_mlr_high_risk = 1 if fatf_status in {"BLACK_LIST", "GREY_LIST"} else 0
        eu_tax_status = (
            "ANNEX_I_BLACKLIST"
            if iso2 in _EU_TAX_ANNEX_I
            else "ANNEX_II_GREYLIST"
            if iso2 in _EU_TAX_ANNEX_II
            else "NONE"
        )
        uk_arms_embargo = 1 if iso2 in _UK_ARMS_EMBARGO else 0
        ofac_embargo = 1 if iso2 in _OFAC_COMPREHENSIVE_EMBARGO else 0
        eu_restrictive = 1 if iso2 in _EU_RESTRICTIVE_MEASURES else 0

        sources: list[str] = []
        if fatf_status == "BLACK_LIST":
            sources.append("FATF High-Risk Jurisdictions Subject to a Call for Action (30 Oct 2026)")
        elif fatf_status == "GREY_LIST":
            sources.append("FATF Jurisdictions under Increased Monitoring (30 Oct 2026)")
        if uk_mlr_high_risk == 1:
            sources.append(
                "UK Money Laundering and Terrorist Financing (High-Risk Countries) (Amendment) Regulations 2024 (SI 2024/69)"
            )
        if eu_tax_status == "ANNEX_I_BLACKLIST":
            sources.append(
                "EU Council Conclusions on Non-Cooperative Jurisdictions for Tax Purposes Annex I (ECOFIN 9 Oct 2026)"
            )
        elif eu_tax_status == "ANNEX_II_GREYLIST":
            sources.append(
                "EU Council Conclusions on Non-Cooperative Jurisdictions for Tax Purposes Annex II (ECOFIN 9 Oct 2026)"
            )
        if uk_arms_embargo == 1:
            sources.append("UK Sanctions and Anti-Money Laundering Act 2018 / GOV.UK ECJU Arms Embargoes")
        if ofac_embargo == 1:
            sources.append("US OFAC Comprehensive Territorial Sanctions Programs (31 CFR Chapter V)")
        if eu_restrictive == 1:
            sources.append("EU Common Foreign and Security Policy Restrictive Measures & Arms Embargoes")
        if not sources:
            sources.append(
                "Not listed on FATF (30 Oct 2026), UK MLR 2017 HRTC, EU Tax List (9 Oct 2026), UK ECJU, EU CFSP, or US OFAC comprehensive embargo schedules"
            )

        rows.append(
            (
                iso2,
                _AML_COUNTRY_NAMES[iso2],
                fatf_status,
                uk_mlr_high_risk,
                eu_tax_status,
                uk_arms_embargo,
                ofac_embargo,
                eu_restrictive,
                json.dumps(sources),
                "2026-10-30",
            )
        )
    return rows


_DUAL_USE_CITATION = "Regulation (EU) 2021/821 Annex I & UK Retained Dual-Use List (Export Control Order 2008)"
_UK_MILITARY_CITATION = "UK Export Control Order 2008 (SI 2008/3231), Schedule 2 (UK Military List)"


def _export_control_entries_rows() -> list[tuple[Any, ...]]:
    return [
        ("0A001", 0, "A", "DUAL_USE_ANNEX_I", "Nuclear reactors and specially designed or prepared equipment and components", "Nuclear reactors capable of operation to maintain a controlled self-sustaining fission chain reaction, reactor pressure vessels, control rods, primary coolant pumps, and internal components.", _DUAL_USE_CITATION, "2026-01-01"),
        ("0B001", 0, "B", "DUAL_USE_ANNEX_I", "Plant for the separation of isotopes of natural, depleted, or special fissile uranium", "Gas centrifuges, gaseous diffusion, aerodynamic, chemical exchange, laser isotope separation, and plasma separation plants and specially designed components.", _DUAL_USE_CITATION, "2026-01-01"),
        ("0C001", 0, "C", "DUAL_USE_ANNEX_I", "Natural uranium, depleted uranium, or thorium", "Natural uranium, depleted uranium, or thorium in the form of metal, alloy, chemical compound, or concentrate.", _DUAL_USE_CITATION, "2026-01-01"),
        ("1A002", 1, "A", "DUAL_USE_ANNEX_I", "Composite structures or laminates", "Composite structures or laminates manufactured from organic matrix and fibrous or filamentary materials specified in 1C010.c, 1C010.d, or 1C010.e.", _DUAL_USE_CITATION, "2026-01-01"),
        ("1C010", 1, "C", "DUAL_USE_ANNEX_I", "Fibrous or filamentary materials (carbon, aramid, inorganic)", "Organic, carbon, or inorganic fibrous or filamentary materials exceeding statutory specific modulus and specific tensile strength thresholds for aerospace and defence composites.", _DUAL_USE_CITATION, "2026-01-01"),
        ("1C350", 1, "C", "DUAL_USE_ANNEX_I", "Chemicals usable as precursors for toxic chemical agents", "Australia Group and Chemical Weapons Convention precursor chemicals including thiodiglycol, phosphorus oxychloride, phosphorus trichloride, thionyl chloride, and organophosphorus intermediates.", _DUAL_USE_CITATION, "2026-01-01"),
        ("2B001", 2, "B", "DUAL_USE_ANNEX_I", "Machine tools for removing or cutting metals, ceramics, or composites", "Multi-axis CNC turning, milling (5 or more axes coordinated simultaneously), grinding, and electrical discharge machine tools meeting precision positioning repeatability thresholds.", _DUAL_USE_CITATION, "2026-01-01"),
        ("2B350", 2, "B", "DUAL_USE_ANNEX_I", "Chemical manufacturing facilities, equipment, and components", "Corrosion-resistant reaction vessels, reactors, storage tanks, heat exchangers, distillation columns, valves, and pumps with fluoropolymer, glass, tantalum, titanium, or nickel-alloy wetted surfaces.", _DUAL_USE_CITATION, "2026-01-01"),
        ("3A001", 3, "A", "DUAL_USE_ANNEX_I", "Electronic items (integrated circuits, FPGAs, microwave/MMIC devices)", "General purpose integrated circuits, radiation-hardened ICs, high-speed ADCs/DACs, field-programmable logic devices, microwave monolithic integrated circuits, and GaN/GaAs power amplifiers.", _DUAL_USE_CITATION, "2026-01-01"),
        ("3A002", 3, "A", "DUAL_USE_ANNEX_I", "General purpose electronic equipment and test assemblies", "High-frequency signal generators, radio-frequency spectrum and network analysers, arbitrary waveform generators, and atomic frequency standards.", _DUAL_USE_CITATION, "2026-01-01"),
        ("3B001", 3, "B", "DUAL_USE_ANNEX_I", "Equipment for the manufacturing of semiconductor devices, materials, or ICs", "Epitaxial growth equipment, ion implantation, anisotropic dry plasma etching, atomic layer deposition (ALD), and EUV/DUV optical lithography systems.", _DUAL_USE_CITATION, "2026-01-01"),
        ("3D001", 3, "D", "DUAL_USE_ANNEX_I", "Software for development or production of controlled electronics", "Software specially designed for the development or production of electronic items or semiconductor manufacturing equipment specified in 3A001.b to 3A002.h or 3B.", _DUAL_USE_CITATION, "2026-01-01"),
        ("3E001", 3, "E", "DUAL_USE_ANNEX_I", "Technology for development or production of controlled electronics", "Technology according to the General Technology Note for the development or production of equipment or materials specified in 3A, 3B, or 3C (including GAAFET structures).", _DUAL_USE_CITATION, "2026-01-01"),
        ("4A003", 4, "A", "DUAL_USE_ANNEX_I", "Digital computers, electronic assemblies, and related equipment", "High-performance digital computers and electronic assemblies exceeding statutory Adjusted Peak Performance (APP) TeraFLOPS thresholds.", _DUAL_USE_CITATION, "2026-01-01"),
        ("4D001", 4, "D", "DUAL_USE_ANNEX_I", "Software for controlled digital computers", "Software specially designed or modified for the development or production of equipment or software specified in 4A001 to 4A004 or 4D, including intrusion software interfaces.", _DUAL_USE_CITATION, "2026-01-01"),
        ("5A002", 5, "A", "DUAL_USE_ANNEX_I", "Information security systems, equipment, and cryptographic components", "Systems, equipment, and integrated circuits designed or modified to use cryptography for data confidentiality beyond mass-market note exemptions.", _DUAL_USE_CITATION, "2026-01-01"),
        ("5D002", 5, "D", "DUAL_USE_ANNEX_I", "Information security and cryptographic software", "Software specially designed or modified for the development, production, or use of equipment specified in 5A002 to 5A004 or enabling cryptographic functionality.", _DUAL_USE_CITATION, "2026-01-01"),
        ("5E002", 5, "E", "DUAL_USE_ANNEX_I", "Information security and cryptographic technology", "Technology according to the General Technology Note for the development, production, or use of cryptographic equipment in 5A002 to 5A004 or software in 5D002.", _DUAL_USE_CITATION, "2026-01-01"),
        ("6A001", 6, "A", "DUAL_USE_ANNEX_I", "Acoustic systems, marine sonar, and hydrophone arrays", "Active and passive marine acoustic systems, seabed mapping sonars, towed hydrophone arrays, and underwater acoustic positioning transponders.", _DUAL_USE_CITATION, "2026-01-01"),
        ("6A003", 6, "A", "DUAL_USE_ANNEX_I", "Cameras, thermal imaging systems, and optical sensors", "High-speed instrumentation cameras, framing cameras, and infrared/thermal imaging cameras incorporating controlled focal plane arrays.", _DUAL_USE_CITATION, "2026-01-01"),
        ("6A005", 6, "A", "DUAL_USE_ANNEX_I", "Lasers, laser components, and optical equipment", "Non-tunable and tunable continuous-wave or pulsed lasers (solid-state, fibre, semiconductor, gas) exceeding statutory wavelength, pulse energy, and average output power limits.", _DUAL_USE_CITATION, "2026-01-01"),
        ("6A008", 6, "A", "DUAL_USE_ANNEX_I", "Radar systems, equipment, and assemblies", "Airborne, marine, and ground radar systems including phased-array, synthetic aperture radar (SAR), inverse SAR, and pulse-compression radar exceeding statutory range/resolution limits.", _DUAL_USE_CITATION, "2026-01-01"),
        ("7A003", 7, "A", "DUAL_USE_ANNEX_I", "Inertial measurement equipment or systems (INS/IMU)", "Inertial navigation systems (INS), inertial measurement units (IMU), and attitude and heading reference systems meeting controlled bias/drift accuracy parameters.", _DUAL_USE_CITATION, "2026-01-01"),
        ("7A103", 7, "A", "DUAL_USE_ANNEX_I", "Instrumentation and navigation systems usable in missiles (MTCR)", "Missile-grade inertial navigation equipment, integrated flight instrument systems, and attitude control equipment controlled under the Missile Technology Control Regime.", _DUAL_USE_CITATION, "2026-01-01"),
        ("8A001", 8, "A", "DUAL_USE_ANNEX_I", "Submersible vehicles and surface vessels", "Manned tethered/untethered submersibles, autonomous underwater vehicles (AUVs), remotely operated vehicles (ROVs), and surface-effect/SWATH vessels exceeding statutory depth/speed thresholds.", _DUAL_USE_CITATION, "2026-01-01"),
        ("8A002", 8, "A", "DUAL_USE_ANNEX_I", "Marine systems, underwater vision, and propulsion equipment", "Underwater television/laser vision systems, remotely controlled articulated manipulators, air-independent power systems, and syntactic foam rated for deep-submergence use.", _DUAL_USE_CITATION, "2026-01-01"),
        ("9A001", 9, "A", "DUAL_USE_ANNEX_I", "Aero gas turbine engines", "Aero gas turbine engines incorporating any technology controlled under 9E003.a, 9E003.h, or 9E003.i, or designed to power supersonic aircraft.", _DUAL_USE_CITATION, "2026-01-01"),
        ("9A012", 9, "A", "DUAL_USE_ANNEX_I", "Non-military unmanned aerial vehicles (UAVs) and components", "Unmanned aerial vehicles, unmanned airships, associated launchers, ground control stations, and autonomous flight control/navigation payloads exceeding statutory endurance or aerosol-dispensing limits.", _DUAL_USE_CITATION, "2026-01-01"),
        ("9E003", 9, "E", "DUAL_USE_ANNEX_I", "Technology for gas turbine engines and aerospace propulsion", "Technology required for the development or production of single-crystal turbine blades, combustor liners, active tip clearance control, FADEC systems, and hollow fan blades.", _DUAL_USE_CITATION, "2026-01-01"),
        ("ML1", 99, "ML", "UK_MILITARY_LIST", "Smooth-bore weapons (<20 mm) and small arms / automatic weapons (<=12.7 mm)", "Rifles, carbines, revolvers, pistols, machine pistols, machine guns, sound suppressors, optical weapon sights, and specially designed components.", _UK_MILITARY_CITATION, "2026-01-01"),
        ("ML4", 99, "ML", "UK_MILITARY_LIST", "Bombs, torpedoes, rockets, missiles, and explosive devices", "Guided and unguided missiles, rockets, bombs, torpedoes, depth charges, mines, demolition charges, warheads, launch equipment, and countermeasure dispensers.", _UK_MILITARY_CITATION, "2026-01-01"),
        ("ML10", 99, "ML", "UK_MILITARY_LIST", "Military aircraft, military UAVs, aero-engines, and airborne equipment", "Combat and military transport aircraft, military unmanned aerial vehicles, military aero-engines, air-refuelling systems, pressurised breathing equipment, and parachutes specially designed for military use.", _UK_MILITARY_CITATION, "2026-01-01"),
        ("ML11", 99, "ML", "UK_MILITARY_LIST", "Military electronic equipment, spacecraft, and electronic warfare systems", "Electronic warfare (EW) jammers, military C4ISR communications, guidance and navigation electronics, and military spacecraft not specified elsewhere on the Military List.", _UK_MILITARY_CITATION, "2026-01-01"),
        ("ML21", 99, "ML", "UK_MILITARY_LIST", "Military software", "Software specially designed or modified for the development, production, operation, or maintenance of UK Military List equipment, materials, or weapon systems.", _UK_MILITARY_CITATION, "2026-01-01"),
        ("ML22", 99, "ML", "UK_MILITARY_LIST", "Military technology", "Technology required for the development, production, operation, installation, maintenance, repair, overhaul, or refurbishing of items specified on the UK Military List.", _UK_MILITARY_CITATION, "2026-01-01"),
    ]


def _export_control_cn_correlations_rows() -> list[tuple[str, str, str]]:
    return [
        ("8401", "0A001", "TARIC correlation: Nuclear reactors, fuel elements, and specially designed nuclear equipment"),
        ("840120", "0B001", "TARIC correlation: Machinery and apparatus for isotopic separation and parts thereof"),
        ("2844", "0C001", "TARIC correlation: Radioactive chemical elements and isotopes including natural/depleted uranium and thorium"),
        ("6815", "1C010", "TARIC correlation: Carbon fibres and articles of carbon fibres for high-modulus composite applications"),
        ("5501", "1C010", "TARIC correlation: Synthetic filament tow including aramid and high-tensile polymer fibres"),
        ("2931", "1C350", "TARIC correlation: Organo-inorganic compounds including organophosphorus chemical weapon precursors"),
        ("2812", "1C350", "TARIC correlation: Halides and halide oxides of non-metals (e.g., phosphorus trichloride, thionyl chloride)"),
        ("8457", "2B001", "TARIC correlation: Machining centres and multi-axis CNC metal-working centres"),
        ("8458", "2B001", "TARIC correlation: CNC lathes and multi-axis turning centres for removing metal"),
        ("8459", "2B001", "TARIC correlation: Machine-tools for drilling, boring, milling, or threading metal"),
        ("8419", "2B350", "TARIC correlation: Corrosion-resistant chemical heat exchangers, reactors, and distillation plant"),
        ("8542", "3A001", "TARIC correlation: Electronic integrated circuits (FPGAs, radiation-hardened ICs, MMICs)"),
        ("9030", "3A002", "TARIC correlation: Spectrum analysers, oscilloscopes, and RF electrical measurement equipment"),
        ("8486", "3B001", "TARIC correlation: Semiconductor manufacturing equipment (lithography, epitaxy, etching)"),
        ("8471", "4A003", "TARIC correlation: Automatic data-processing machines and high-performance digital computer assemblies"),
        ("8517", "5A002", "TARIC correlation: Telecommunications and network apparatus incorporating non-exempt cryptography"),
        ("8525", "5A002", "TARIC correlation: Transmission apparatus, secure radio communications, and thermal/imaging cameras"),
        ("9013", "6A005", "TARIC correlation: Lasers (other than laser diodes) and precision optical appliances"),
        ("8526", "6A008", "TARIC correlation: Radar apparatus and synthetic aperture / phased-array radar assemblies"),
        ("8526", "7A003", "TARIC correlation: Radio navigational aid apparatus and inertial navigation systems"),
        ("9014", "7A003", "TARIC correlation: Navigational instruments and inertial measurement units (INS/IMU)"),
        ("8906", "8A001", "TARIC correlation: Warships, submersible vehicles, AUVs, and specialised marine vessels"),
        ("8411", "9A001", "TARIC correlation: Turbo-jets, turbo-propellers, and aero gas turbine engines"),
        ("8806", "9A012", "TARIC correlation: Unmanned aircraft (UAVs / drones) and flight-control payloads"),
        ("9301", "ML1", "TARIC correlation: Military small arms and automatic weapons (UK Military List ML1)"),
        ("9306", "ML4", "TARIC correlation: Bombs, grenades, torpedoes, mines, missiles, and munitions of war (ML4)"),
        ("8802", "ML10", "TARIC correlation: Military aircraft, helicopters, and military airborne platforms (ML10)"),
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
    normalized_uk_commodities = [
        (*row, None) if len(row) == 8 else row for row in uk_commodities
    ]
    conn.executemany(
        """
        INSERT INTO uk_tariff_commodities
        (code, description, third_country_duty_pct, specific_duty_json, vat_rate_pct,
         preferential_rates_json, supplementary_unit, effective_from, validity_end_date)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        normalized_uk_commodities,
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

    conn.executemany(
        """
        INSERT INTO cbam_cn_rules
        (cn_code, sector, description, uk_cbam_in_scope, eu_cbam_in_scope,
         uk_default_tco2e_per_tonne, uk_markup_pct, eu_emissions_scope,
         statutory_source, effective_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        _cbam_fixture_rules(),
    )

    conn.executemany(
        """
        INSERT INTO aml_country_risk
        (iso2, country_name, fatf_status, uk_mlr_high_risk, eu_tax_status,
         uk_arms_embargo, ofac_comprehensive_embargo, eu_restrictive_measures,
         statutory_sources_json, effective_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        _aml_country_risk_rows(),
    )

    conn.executemany(
        """
        INSERT INTO export_control_entries
        (control_code, category, group_code, regime_list, title,
         technical_summary, statutory_citation, effective_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        _export_control_entries_rows(),
    )

    conn.executemany(
        """
        INSERT INTO export_control_cn_correlations (cn_prefix, control_code, match_note)
        VALUES (?, ?, ?)
        """,
        _export_control_cn_correlations_rows(),
    )

    meta_rows = [
        ("schema_version", SNAPSHOT_SCHEMA_VERSION),
        ("built_at_utc", built_at_utc),
        ("uk_cbam_commencement_date", "2027-01-01"),
        (
            "uk_tariff_cutover_2027_live",
            "true" if built_at_utc >= "2027-01-01T00:00:00Z" else "false",
        ),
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
                    "uk_cbam": "https://www.gov.uk/government/publications/check-the-default-values-for-the-carbon-border-adjustment-mechanism-cbam",
                    "aml_country_risk": "https://www.fatf-gafi.org/en/countries/black-and-grey-lists.html",
                    "export_control": "https://www.legislation.gov.uk/uksi/2008/3231/contents",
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
        "cbam_cn_rules",
        "aml_country_risk",
        "export_control_entries",
        "export_control_cn_correlations",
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
    signing_private_key_pem: str | None = None,
    signing_key_id: str | None = None,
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
        manifest: dict[str, Any] = {
            "schemaVersion": SNAPSHOT_SCHEMA_VERSION,
            "builtAtUtc": timestamp,
            "sqliteSha256": sqlite_sha256,
            "rowCounts": row_counts,
        }
        if signing_private_key_pem:
            manifest = sign_manifest_ed25519(
                manifest,
                signing_private_key_pem,
                key_id=signing_key_id,
            )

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

    normalized_uk_rows = [
        (*row, None) if len(row) == 8 else row for row in uk_rows
    ]
    conn.executemany(
        """
        INSERT INTO uk_tariff_commodities
        (code, description, third_country_duty_pct, specific_duty_json, vat_rate_pct,
         preferential_rates_json, supplementary_unit, effective_from, validity_end_date)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        normalized_uk_rows,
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

    if "cbam_cn_rules" in payload:
        cbam_rows = payload["cbam_cn_rules"]
        if not cbam_rows:
            raise ValueError("Production snapshot payload must include non-empty cbam_cn_rules.")
    else:
        cbam_rows = []
    if cbam_rows:
        conn.executemany(
            """
            INSERT INTO cbam_cn_rules
            (cn_code, sector, description, uk_cbam_in_scope, eu_cbam_in_scope,
             uk_default_tco2e_per_tonne, uk_markup_pct, eu_emissions_scope,
             statutory_source, effective_from)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            cbam_rows,
        )

    aml_rows = (
        payload["aml_country_risk"]
        if "aml_country_risk" in payload
        else _aml_country_risk_rows()
    )
    if not aml_rows:
        raise ValueError("Production snapshot payload must include non-empty aml_country_risk.")
    conn.executemany(
        """
        INSERT INTO aml_country_risk
        (iso2, country_name, fatf_status, uk_mlr_high_risk, eu_tax_status,
         uk_arms_embargo, ofac_comprehensive_embargo, eu_restrictive_measures,
         statutory_sources_json, effective_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        aml_rows,
    )

    ec_entries = (
        payload["export_control_entries"]
        if "export_control_entries" in payload
        else _export_control_entries_rows()
    )
    if not ec_entries:
        raise ValueError(
            "Production snapshot payload must include non-empty export_control_entries."
        )
    conn.executemany(
        """
        INSERT INTO export_control_entries
        (control_code, category, group_code, regime_list, title,
         technical_summary, statutory_citation, effective_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        ec_entries,
    )

    ec_correlations = (
        payload["export_control_cn_correlations"]
        if "export_control_cn_correlations" in payload
        else _export_control_cn_correlations_rows()
    )
    if ec_correlations:
        conn.executemany(
            """
            INSERT INTO export_control_cn_correlations (cn_prefix, control_code, match_note)
            VALUES (?, ?, ?)
            """,
            ec_correlations,
        )

    conn.executemany(
        "INSERT INTO snapshot_meta (key, value) VALUES (?, ?)",
        [
            ("schema_version", SNAPSHOT_SCHEMA_VERSION),
            ("built_at_utc", built_at_utc),
            ("uk_cbam_commencement_date", "2027-01-01"),
            (
                "uk_tariff_cutover_2027_live",
                "true" if built_at_utc >= "2027-01-01T00:00:00Z" else "false",
            ),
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
