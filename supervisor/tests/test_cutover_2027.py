from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
import respx

from supervisor.cutover_2027 import verify_2027_cutover_readiness
from supervisor.snapshot_builder import build_snapshot
from supervisor.upstream_sources import (
    UK_CBAM_STATUTORY_COMMENCEMENT_DATE,
    UK_TRADE_TARIFF_URL_TEMPLATE,
    create_strict_http_client,
    fetch_uk_trade_tariff,
)


@respx.mock
def test_fetch_uk_trade_tariff_captures_validity_end_date() -> None:
    code = "3209100000"
    respx.get(UK_TRADE_TARIFF_URL_TEMPLATE.format(code=code)).mock(
        return_value=httpx.Response(
            200,
            json={
                "data": {
                    "attributes": {
                        "goods_nomenclature_item_id": code,
                        "description": "Paints and varnishes",
                        "validity_start_date": "2026-01-01T00:00:00.000Z",
                        "validity_end_date": "2026-12-31T23:59:59.000Z",
                        "basic_duty_rate": "6%",
                        "vat_rate_pct": 20.0,
                    }
                },
                "included": [],
            },
        )
    )
    with create_strict_http_client() as client:
        rows, _ = fetch_uk_trade_tariff((code,), client)

    assert len(rows) == 1
    assert len(rows[0]) == 9
    assert rows[0][7] == "2026-01-01"
    assert rows[0][8] == "2026-12-31"


def test_cutover_readiness_detects_pre_cutover_and_2027_live_cutover(tmp_path: Path) -> None:
    assert UK_CBAM_STATUTORY_COMMENCEMENT_DATE == "2027-01-01"

    pre_sqlite = tmp_path / "pre.sqlite"
    pre_manifest = tmp_path / "pre.manifest.json"
    build_snapshot(
        pre_sqlite,
        pre_manifest,
        mode="fixture",
        built_at_utc="2026-12-16T00:00:00Z",
    )

    pre_report = verify_2027_cutover_readiness(
        pre_sqlite, pre_manifest, as_of_date="2026-12-16"
    )
    assert pre_report.status == "PRE_CUTOVER_READY"
    assert pre_report.uk_cbam_commencement_date == "2027-01-01"

    # On 2027-01-01, a 2026 snapshot must fail cutover verification
    stale_report = verify_2027_cutover_readiness(
        pre_sqlite, pre_manifest, as_of_date="2027-01-01"
    )
    assert stale_report.status == "CUTOVER_FAILED"
    assert any("built before 2027-01-01" in err for err in stale_report.errors)

    # A snapshot built on/after 2027-01-01 with valid commodity rows passes CUTOVER_VERIFIED
    live_sqlite = tmp_path / "live2027.sqlite"
    live_manifest = tmp_path / "live2027.manifest.json"
    build_snapshot(
        live_sqlite,
        live_manifest,
        mode="fixture",
        built_at_utc="2027-01-01T00:05:00Z",
    )
    live_report = verify_2027_cutover_readiness(
        live_sqlite, live_manifest, as_of_date="2027-01-01"
    )
    assert live_report.status == "CUTOVER_VERIFIED"
    assert live_report.errors == ()
