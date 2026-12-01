from __future__ import annotations

import sqlite3
from pathlib import Path

import httpx
import pytest
import respx

from supervisor.circuit_breakers import FatalHttpStatusError
from supervisor.repair_agent import load_lazy_skill
from supervisor.snapshot_builder import build_snapshot
from supervisor.upstream_sources import (
    UK_CBAM_SECTOR_SOURCES,
    SchemaDriftError,
    create_strict_http_client,
    fetch_uk_cbam_defaults,
    load_aml_country_risk_schedule,
    load_export_control_schedule,
)


def _render_cbam_html(rows: list[tuple[str, str, str]]) -> str:
    body = "".join(
        f"<tr><td>{cn}</td><td>{desc}</td><td>{val} tCO2e per tonne</td></tr>"
        for cn, desc, val in rows
    )
    return (
        "<html><body><table><thead><tr>"
        '<th>Combined Nomenclature (<abbr title="Combined Nomenclature">CN</abbr>) code</th>'
        "<th>Description</th><th>Default value</th>"
        f"</tr></thead><tbody>{body}</tbody></table></body></html>"
    )


def _mock_valid_cbam_pages() -> None:
    counts_by_sector = {
        "ALUMINIUM": (76010000, 58, "Aluminium product"),
        "CEMENT": (25230000, 6, "Cement clinker"),
        "FERTILISERS": (28080000, 27, "Nitric acid &amp; fertiliser"),
        "HYDROGEN": (28041000, 1, "Hydrogen"),
        "IRON_AND_STEEL": (72010000, 478, "Iron &amp; steel item"),
    }
    for url, sector, _markup, _eu_scope in UK_CBAM_SECTOR_SOURCES:
        base_code, count, label = counts_by_sector[sector]
        rows = [
            (f"{base_code + idx:08d}", f"{label} #{idx}", f"{1.250 + idx * 0.001:.3f}")
            for idx in range(count)
        ]
        respx.get(url).mock(return_value=httpx.Response(200, text=_render_cbam_html(rows)))


@respx.mock
def test_fetch_uk_cbam_defaults_parses_all_five_sectors_and_appends_eu_electricity() -> None:
    _mock_valid_cbam_pages()

    with create_strict_http_client() as client:
        rows, digest = fetch_uk_cbam_defaults(client)

    assert len(digest) == 64
    assert len(rows) == 571  # 570 UK CBAM rows + 1 EU-only electricity row

    by_cn = {row[0]: row for row in rows}
    assert by_cn["28041000"][1] == "HYDROGEN"
    assert by_cn["28041000"][3] == 1
    assert by_cn["28041000"][4] == 1
    assert by_cn["28041000"][6] == 10.0
    assert by_cn["28041000"][7] == "DIRECT_ONLY"

    assert by_cn["28080000"][1] == "FERTILISERS"
    assert by_cn["28080000"][2] == "Nitric acid & fertiliser #0"
    assert by_cn["28080000"][6] == 0.0
    assert by_cn["28080000"][7] == "DIRECT_AND_INDIRECT"

    assert by_cn["27160000"][1] == "ELECTRICITY"
    assert by_cn["27160000"][3] == 0
    assert by_cn["27160000"][4] == 1
    assert by_cn["27160000"][5] is None
    assert by_cn["27160000"][7] == "DIRECT_AND_INDIRECT"
    assert "2023/956" in by_cn["27160000"][8]


@respx.mock
def test_fetch_uk_cbam_defaults_raises_schema_drift_on_low_row_count_or_missing_table() -> None:
    for url, sector, _markup, _eu_scope in UK_CBAM_SECTOR_SOURCES:
        html = _render_cbam_html([("25231000", "Cement", "1.433")]) if sector == "CEMENT" else "<html><body><p>no table</p></body></html>"
        respx.get(url).mock(return_value=httpx.Response(200, text=html))

    with create_strict_http_client() as client:
        with pytest.raises(SchemaDriftError) as exc_info:
            fetch_uk_cbam_defaults(client)
    assert exc_info.value.detail.pack_id == "cbam"
    assert exc_info.value.detail.source == "uk_cbam_defaults"


@respx.mock
@pytest.mark.parametrize("status_code", [400, 401, 403])
def test_fetch_uk_cbam_defaults_halts_immediately_on_fatal_http_status(status_code: int) -> None:
    first_url = UK_CBAM_SECTOR_SOURCES[0][0]
    route = respx.get(first_url).mock(return_value=httpx.Response(status_code, text="denied"))

    with create_strict_http_client() as client:
        with pytest.raises(FatalHttpStatusError, match=str(status_code)):
            fetch_uk_cbam_defaults(client)
    assert route.call_count == 1


def test_load_aml_country_risk_schedule_covers_authoritative_oct_2026_lists() -> None:
    rows, digest = load_aml_country_risk_schedule()
    assert len(digest) == 64

    by_iso = {row[0]: row for row in rows}
    fatf_black = {iso for iso, r in by_iso.items() if r[2] == "BLACK_LIST"}
    fatf_grey = {iso for iso, r in by_iso.items() if r[2] == "GREY_LIST"}
    uk_mlr = {iso for iso, r in by_iso.items() if r[3] == 1}
    eu_annex_i = {iso for iso, r in by_iso.items() if r[4] == "ANNEX_I_BLACKLIST"}
    eu_annex_ii = {iso for iso, r in by_iso.items() if r[4] == "ANNEX_II_GREYLIST"}
    uk_arms = {iso for iso, r in by_iso.items() if r[5] == 1}
    ofac = {iso for iso, r in by_iso.items() if r[6] == 1}
    eu_restrictive = {iso for iso, r in by_iso.items() if r[7] == 1}

    assert fatf_black == {"KP", "IR", "MM"}
    assert len(fatf_grey) == 18
    assert uk_mlr == (fatf_black | fatf_grey)
    assert eu_annex_i == {"AS", "AI", "GU", "PW", "RU", "TC", "VI", "VU"}
    assert eu_annex_ii == {"VG", "BN", "SZ", "GL", "JO", "ME", "MA", "PA", "TR", "VN"}
    assert ofac == {"CU", "IR", "KP", "SY"}
    assert {"AF", "BY", "CN", "HK", "RU", "SY", "ZW"}.issubset(uk_arms)
    assert {"BY", "CN", "RU", "SY", "ZW"}.issubset(eu_restrictive)
    assert by_iso["GB"][2] == "NONE" and by_iso["GB"][3] == 0


def test_load_export_control_schedule_covers_all_categories_military_and_cn_correlations() -> None:
    entries, correlations, digest = load_export_control_schedule()
    assert len(digest) == 64
    assert len(entries) >= 30
    assert len(correlations) >= 20

    categories = {row[1] for row in entries}
    assert set(range(10)).issubset(categories)
    assert 99 in categories

    entry_codes = {row[0] for row in entries}
    assert {"0A001", "3A001", "5A002", "9A012", "ML1", "ML10"}.issubset(entry_codes)
    for _cn_prefix, control_code, _note in correlations:
        assert control_code in entry_codes


def test_fixture_snapshot_builds_and_populates_all_four_new_compliance_tables(tmp_path: Path) -> None:
    sqlite_path = tmp_path / "compliance_fixture.sqlite"
    manifest_path = tmp_path / "compliance_fixture.manifest.json"
    manifest = build_snapshot(sqlite_path, manifest_path, mode="fixture")

    assert manifest["rowCounts"]["cbam_cn_rules"] == 11
    assert manifest["rowCounts"]["aml_country_risk"] >= 55
    assert manifest["rowCounts"]["export_control_entries"] >= 30
    assert manifest["rowCounts"]["export_control_cn_correlations"] >= 20

    conn = sqlite3.connect(sqlite_path)
    try:
        elec = conn.execute(
            "SELECT uk_cbam_in_scope, eu_cbam_in_scope, uk_default_tco2e_per_tonne FROM cbam_cn_rules WHERE cn_code = '27160000'"
        ).fetchone()
        assert elec == (0, 1, None)
    finally:
        conn.close()


def test_lazy_skills_registered_for_cbam_aml_and_export_control() -> None:
    assert "cbam" in load_lazy_skill("cbam").lower()
    assert "aml" in load_lazy_skill("aml").lower()
    assert "export_control" in load_lazy_skill("export_control").lower()
