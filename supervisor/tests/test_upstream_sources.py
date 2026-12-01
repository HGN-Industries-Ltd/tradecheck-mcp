from __future__ import annotations

import sqlite3
from pathlib import Path

import httpx
import pytest
import respx

from supervisor.circuit_breakers import FatalHttpStatusError
from supervisor.snapshot_builder import build_snapshot
from supervisor.upstream_sources import (
    UK_CBAM_SECTOR_SOURCES,
    UK_FCDO_SANCTIONS_URL,
    UK_TRADE_TARIFF_URL_TEMPLATE,
    US_OFAC_ALT_URL,
    US_OFAC_SDN_URL,
    USITC_HTS_URL_TEMPLATE,
    UpstreamFetchError,
    collect_upstream_snapshot_data,
    create_strict_http_client,
    fetch_uk_fcdo_sanctions,
    fetch_uk_trade_tariff,
    fetch_us_ofac_sdn,
    fetch_usitc_hts,
    load_gpdo_statutory_rules,
    load_openapi_and_ukcore_rules,
)


def _mock_sample_cbam_pages() -> None:
    sector_specs = {
        "ALUMINIUM": (76010000, 58, "Aluminium slab"),
        "CEMENT": (25230000, 6, "Cement clinker"),
        "FERTILISERS": (28080000, 27, "Nitric acid"),
        "HYDROGEN": (28041000, 1, "Hydrogen"),
        "IRON_AND_STEEL": (72010000, 478, "Iron and steel"),
    }
    for url, sector, _markup, _eu_scope in UK_CBAM_SECTOR_SOURCES:
        base_code, count, label = sector_specs[sector]
        rows = "".join(
            f"<tr><td>{base_code + i:08d}</td><td>{label} {i}</td><td>1.500 tCO2e per tonne</td></tr>"
            for i in range(count)
        )
        respx.get(url).mock(
            return_value=httpx.Response(200, text=f"<html><body><table>{rows}</table></body></html>")
        )


def _sample_uk_tariff_json(code: str = "3209100000") -> dict[str, object]:
    return {
        "data": {
            "id": code,
            "type": "commodity",
            "attributes": {
                "goods_nomenclature_item_id": code,
                "description": "Acrylic polymer paints in aqueous medium",
                "validity_start_date": "2026-01-01T00:00:00.000Z",
                "supplementary_unit": "kg",
            },
        },
        "included": [
            {
                "id": "m1",
                "type": "duty_expression",
                "attributes": {"measure_type": "third_country_duty", "base": "6.00 %"},
            },
            {
                "id": "m2",
                "type": "duty_expression",
                "attributes": {"measure_type": "vat", "base": "20.00 %"},
            },
            {
                "id": "m3",
                "type": "duty_expression",
                "attributes": {"measure_type": "preferential:eu", "base": "0.00 %"},
            },
        ],
    }


def _sample_us_hts_json(code: str = "8517.13.00.00") -> list[dict[str, object]]:
    return [
        {
            "htsno": code,
            "description": "Smartphones for cellular networks",
            "general": "Free",
            "special": "Free (A+,AU,BH,CL,CO,USMCA)",
            "other": "35%",
            "units": ["No."],
        }
    ]


SAMPLE_FCDO_CSV = (
    "Report Date,29/11/2026\n"
    "Unique ID,Name 6,Name 1,Alias Type,Regime Name,Type,Date Designated,Country\n"
    "RUS0196,Sberbank of Russia,,Primary name,Russia Sanctions 2019,Entity,2022-03-01,RU\n"
    "RUS0196,Sberbank PAO,,AKA,Russia Sanctions 2019,Entity,2022-03-01,RU\n"
    "DPR0041,Kim,Chol Sam,Primary name,DPRK Sanctions 2019,Individual,2016-03-02,KP\n"
)

SAMPLE_OFAC_SDN_CSV = (
    '15036,"BANCO NACIONAL DE CUBA","-0-","CUBA","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"\n'
    '36510,"MV LANA","vessel","RUSSIA-EO14024","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"\n'
)

SAMPLE_OFAC_ALT_CSV = '15036,1001,"a.k.a.","NATIONAL BANK OF CUBA","-0-"\n'


@respx.mock
def test_collect_upstream_data_builds_verified_production_snapshot(tmp_path: Path) -> None:
    uk_code = "3209100000"
    us_code = "8517.13.00.00"
    respx.get(UK_TRADE_TARIFF_URL_TEMPLATE.format(code=uk_code)).mock(
        return_value=httpx.Response(200, json=_sample_uk_tariff_json(uk_code))
    )
    respx.get(USITC_HTS_URL_TEMPLATE.format(code=us_code)).mock(
        return_value=httpx.Response(200, json=_sample_us_hts_json(us_code))
    )
    respx.get(UK_FCDO_SANCTIONS_URL).mock(
        return_value=httpx.Response(200, text=SAMPLE_FCDO_CSV)
    )
    respx.get(US_OFAC_SDN_URL).mock(
        return_value=httpx.Response(200, text=SAMPLE_OFAC_SDN_CSV)
    )
    respx.get(US_OFAC_ALT_URL).mock(
        return_value=httpx.Response(200, text=SAMPLE_OFAC_ALT_CSV)
    )
    _mock_sample_cbam_pages()

    with create_strict_http_client() as client:
        report = collect_upstream_snapshot_data(
            client=client,
            uk_commodity_codes=(uk_code,),
            us_hts_codes=(us_code,),
            include_ofac_alt=True,
        )

    assert report.status == "DATA_REFRESH_READY"
    assert report.drifts == ()
    assert report.production_payload is not None
    assert len(report.production_payload["uk_tariff_commodities"]) == 1
    assert len(report.production_payload["us_hts_commodities"]) == 1
    assert len(report.production_payload["sanctions_entries"]) == 4
    assert len(report.production_payload["sanctions_aliases"]) == 2

    sqlite_out = tmp_path / "prod.sqlite"
    manifest_out = tmp_path / "prod.manifest.json"
    manifest = build_snapshot(
        sqlite_out,
        manifest_out,
        mode="production",
        production_payload=report.production_payload,
    )
    assert manifest["rowCounts"]["uk_tariff_commodities"] == 1
    assert manifest["rowCounts"]["sanctions_entries"] == 4
    assert manifest["rowCounts"]["sanctions_aliases"] == 2

    conn = sqlite3.connect(sqlite_out)
    try:
        row = conn.execute(
            "SELECT code, third_country_duty_pct, vat_rate_pct FROM uk_tariff_commodities"
        ).fetchone()
    finally:
        conn.close()
    assert row == ("3209100000", 6.0, 20.0)

    with create_strict_http_client() as client:
        no_drift = collect_upstream_snapshot_data(
            client=client,
            uk_commodity_codes=(uk_code,),
            us_hts_codes=(us_code,),
            include_ofac_alt=True,
            previous_digests=report.source_digests,
        )
    assert no_drift.status == "NO_DRIFT"
    assert no_drift.production_payload is None


@respx.mock
def test_fcdo_renamed_columns_trigger_schema_drift_detected() -> None:
    uk_code = "3209100000"
    us_code = "8517.13.00.00"
    respx.get(UK_TRADE_TARIFF_URL_TEMPLATE.format(code=uk_code)).mock(
        return_value=httpx.Response(200, json=_sample_uk_tariff_json(uk_code))
    )
    respx.get(USITC_HTS_URL_TEMPLATE.format(code=us_code)).mock(
        return_value=httpx.Response(200, json=_sample_us_hts_json(us_code))
    )
    drifted_csv = "RefID,EntityLabel,Program\nRUS0196,Sberbank,Russia\n"
    respx.get(UK_FCDO_SANCTIONS_URL).mock(return_value=httpx.Response(200, text=drifted_csv))
    respx.get(US_OFAC_SDN_URL).mock(
        return_value=httpx.Response(200, text=SAMPLE_OFAC_SDN_CSV)
    )
    _mock_sample_cbam_pages()

    with create_strict_http_client() as client:
        report = collect_upstream_snapshot_data(
            client=client,
            uk_commodity_codes=(uk_code,),
            us_hts_codes=(us_code,),
        )

    assert report.status == "SCHEMA_DRIFT_DETECTED"
    assert report.production_payload is None
    assert len(report.drifts) == 1
    assert report.drifts[0].pack_id == "sanctions"
    assert report.drifts[0].source == "uk_fcdo_sanctions"
    assert "Missing required UK FCDO CSV columns" in report.drifts[0].error_signature


@respx.mock
@pytest.mark.parametrize("status_code", [400, 401, 403])
def test_fatal_http_status_halts_immediately_with_zero_retries(status_code: int) -> None:
    route = respx.get(UK_TRADE_TARIFF_URL_TEMPLATE.format(code="3209100000")).mock(
        return_value=httpx.Response(status_code, text="forbidden")
    )
    with create_strict_http_client() as client:
        with pytest.raises(FatalHttpStatusError, match=str(status_code)):
            fetch_uk_trade_tariff(("3209100000",), client)
    assert route.call_count == 1


@respx.mock
def test_upstream_500_raises_fetch_error_without_retries() -> None:
    route = respx.get(UK_FCDO_SANCTIONS_URL).mock(
        return_value=httpx.Response(503, text="service unavailable")
    )
    with create_strict_http_client() as client:
        with pytest.raises(UpstreamFetchError, match="HTTP 503"):
            fetch_uk_fcdo_sanctions(client)
    assert route.call_count == 1


@respx.mock
def test_tariff_and_ofac_schema_drift_variants() -> None:
    respx.get(UK_TRADE_TARIFF_URL_TEMPLATE.format(code="3209100000")).mock(
        return_value=httpx.Response(200, json={"data": {"attributes": {"description": "x"}}, "included": []})
    )
    respx.get(USITC_HTS_URL_TEMPLATE.format(code="8517.13.00.00")).mock(
        return_value=httpx.Response(200, json=[{"htsno": "8517.13.00.00"}])
    )
    respx.get(UK_FCDO_SANCTIONS_URL).mock(return_value=httpx.Response(200, text=""))
    respx.get(US_OFAC_SDN_URL).mock(
        return_value=httpx.Response(200, text="not_a_number,name,type,prog,1,2,3,4,5,6,7,8\n")
    )
    _mock_sample_cbam_pages()

    with create_strict_http_client() as client:
        report = collect_upstream_snapshot_data(
            client=client,
            uk_commodity_codes=("3209100000",),
            us_hts_codes=("8517.13.00.00",),
        )

    assert report.status == "SCHEMA_DRIFT_DETECTED"
    sources = {d.source for d in report.drifts}
    assert sources == {"uk_trade_tariff", "usitc_hts", "uk_fcdo_sanctions", "us_ofac_sdn"}


@respx.mock
def test_uk_tariff_fallback_attribute_rates_and_validation_helpers() -> None:
    respx.get(UK_TRADE_TARIFF_URL_TEMPLATE.format(code="8517130000")).mock(
        return_value=httpx.Response(
            200,
            json={
                "data": {
                    "attributes": {
                        "goods_nomenclature_item_id": "8517130000",
                        "description": "Smartphones",
                        "basic_duty_rate": "Free",
                        "vat_rate_pct": 20.0,
                    }
                },
                "included": [],
            },
        )
    )
    respx.get(USITC_HTS_URL_TEMPLATE.format(code="3209.10.00.00")).mock(
        return_value=httpx.Response(
            200,
            json={
                "htsno": "3209.10.00.00",
                "description": "Paints",
                "general": "5.1%",
                "special": "Free (AU, SG)",
                "other": "25%",
                "units": "liters",
            },
        )
    )
    with create_strict_http_client() as client:
        uk_rows, _ = fetch_uk_trade_tariff(("8517130000",), client)
        us_rows, _ = fetch_usitc_hts(("3209.10.00.00",), client)
    assert uk_rows[0][2] == 0.0
    assert uk_rows[0][4] == 20.0
    assert us_rows[0][2] == 5.1
    assert us_rows[0][5] == 25.0
    assert us_rows[0][6] == "liters"

    rule_digests = load_openapi_and_ukcore_rules()
    assert len(rule_digests["openapi_31"]) == 64
    assert len(rule_digests["ukcore_fhir_r4"]) == 64
    assert len(load_gpdo_statutory_rules()) == 64

    with create_strict_http_client() as client:
        with pytest.raises(ValueError, match="commodity_codes"):
            fetch_uk_trade_tariff((), client)
        with pytest.raises(ValueError, match="hts_codes"):
            fetch_usitc_hts((), client)


@respx.mock
def test_ofac_short_rows_and_header_row_handling() -> None:
    ofac_with_header = (
        "ent_num,SDN_Name,SDN_Type,Program,Title,Call_Sign,Vess_type,Tonnage,GRT,Vess_flag,Vess_owner,Remarks\n"
        '15036,"BANCO NACIONAL DE CUBA","entity","CUBA","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"\n'
    )
    respx.get(US_OFAC_SDN_URL).mock(return_value=httpx.Response(200, text=ofac_with_header))
    with create_strict_http_client() as client:
        entries, aliases, digest = fetch_us_ofac_sdn(client, include_alt=False)
    assert len(entries) == 1
    assert aliases == []
    assert len(digest) == 64


@respx.mock
def test_strict_http_client_blocks_redirects_and_ssrf_targets() -> None:
    with create_strict_http_client() as client:
        assert client.follow_redirects is False

        metadata_route = respx.get("http://169.254.169.254/computeMetadata/v1/").mock(
            return_value=httpx.Response(200, text="stolen-token")
        )
        respx.get(UK_FCDO_SANCTIONS_URL).mock(
            return_value=httpx.Response(
                302,
                headers={"Location": "http://169.254.169.254/computeMetadata/v1/"},
            )
        )
        with pytest.raises(UpstreamFetchError, match="HTTP 302"):
            fetch_uk_fcdo_sanctions(client)
        assert metadata_route.call_count == 0

        for blocked_url in (
            "http://example.com/plain",
            "https://127.0.0.1/local",
            "https://169.254.169.254/metadata",
            "https://metadata.google.internal/computeMetadata/v1/",
        ):
            with pytest.raises(UpstreamFetchError):
                client.get(blocked_url)


@respx.mock
def test_strict_get_enforces_response_size_limit() -> None:
    from supervisor.upstream_sources import MAX_UPSTREAM_RESPONSE_BYTES, _strict_get

    assert MAX_UPSTREAM_RESPONSE_BYTES == 50 * 1024 * 1024

    respx.get(UK_FCDO_SANCTIONS_URL).mock(
        return_value=httpx.Response(
            200,
            headers={"Content-Length": str(1024 * 1024)},
            content=b"x" * 100,
        )
    )
    with create_strict_http_client() as client:
        with pytest.raises(UpstreamFetchError, match="exceeds limit"):
            _strict_get(client, UK_FCDO_SANCTIONS_URL, max_bytes=512)

    respx.get(US_OFAC_SDN_URL).mock(
        return_value=httpx.Response(200, content=b"A" * 2048)
    )
    with create_strict_http_client() as client:
        with pytest.raises(UpstreamFetchError, match="exceed"):
            _strict_get(client, US_OFAC_SDN_URL, max_bytes=512)


@respx.mock
def test_upstream_parsers_handle_malformed_parent_json_sec232_rels_and_truncate_sigs() -> None:
    from supervisor.upstream_sources import SchemaDriftError

    # 1. USITC HTS parent fallback returning invalid JSON -> SchemaDriftError
    child_code = "8517.13.00.00"
    parent_code = "8517.13.00"
    respx.get(USITC_HTS_URL_TEMPLATE.format(code=child_code)).mock(
        return_value=httpx.Response(200, json=[{"htsno": child_code, "description": "Phones", "general": ""}])
    )
    respx.get(USITC_HTS_URL_TEMPLATE.format(code=parent_code)).mock(
        return_value=httpx.Response(200, text="<html>upstream maintenance</html>")
    )
    with create_strict_http_client() as client:
        with pytest.raises(SchemaDriftError, match="Invalid JSON"):
            fetch_usitc_hts((child_code,), client)

    # 2. USITC HTS non-numeric section_232_rate_pct -> SchemaDriftError
    respx.get(USITC_HTS_URL_TEMPLATE.format(code="3209.10.00.00")).mock(
        return_value=httpx.Response(
            200,
            json={
                "htsno": "3209.10.00.00",
                "description": "Paints",
                "general": "5.1%",
                "section_232_rate_pct": "not-a-float",
            },
        )
    )
    with create_strict_http_client() as client:
        with pytest.raises(SchemaDriftError, match="section_232_rate_pct"):
            fetch_usitc_hts(("3209.10.00.00",), client)

    # 3. UK Trade Tariff non-dict relationship value -> SchemaDriftError (not AttributeError)
    respx.get(UK_TRADE_TARIFF_URL_TEMPLATE.format(code="3209100000")).mock(
        return_value=httpx.Response(
            200,
            json={
                "data": {
                    "attributes": {
                        "goods_nomenclature_item_id": "3209100000",
                        "description": "Paints",
                    }
                },
                "included": [
                    {
                        "id": "m1",
                        "type": "measure",
                        "relationships": {"measure_type": "unexpected-string"},
                    }
                ],
            },
        )
    )
    with create_strict_http_client() as client:
        with pytest.raises(SchemaDriftError, match="measure_type"):
            fetch_uk_trade_tariff(("3209100000",), client)

    # 4. Oversized untrusted strings in error_signature are truncated
    huge_rate = "X" * 500
    respx.get(UK_TRADE_TARIFF_URL_TEMPLATE.format(code="8517130000")).mock(
        return_value=httpx.Response(
            200,
            json={
                "data": {
                    "attributes": {
                        "goods_nomenclature_item_id": "8517130000",
                        "description": "Phones",
                        "basic_duty_rate": huge_rate,
                        "vat_rate_pct": 20.0,
                    }
                },
                "included": [],
            },
        )
    )
    with create_strict_http_client() as client:
        with pytest.raises(SchemaDriftError) as exc_info:
            fetch_uk_trade_tariff(("8517130000",), client)
    assert len(exc_info.value.detail.error_signature) <= 200

    huge_ent = "BAD" * 200
    respx.get(US_OFAC_SDN_URL).mock(
        return_value=httpx.Response(200, text=f"{huge_ent},n,t,p,1,2,3,4,5,6,7,8\n")
    )
    with create_strict_http_client() as client:
        with pytest.raises(SchemaDriftError) as ofac_exc:
            fetch_us_ofac_sdn(client)
    assert len(ofac_exc.value.detail.error_signature) <= 200


@respx.mock
def test_ofac_follows_allowlisted_redirects_and_blocks_disallowed_or_excessive_hops() -> None:
    hop1_sdn = "https://sanctionslistservice.ofac.treas.gov/api/publicationpreview/exports/sdn.csv"
    hop2_sdn = "https://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/sdn.csv?sig=1"
    hop1_alt = "https://sanctionslistservice.ofac.treas.gov/api/publicationpreview/exports/alt.csv"
    hop2_alt = "https://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/alt.csv?sig=1"

    respx.get(US_OFAC_SDN_URL).mock(return_value=httpx.Response(302, headers={"Location": hop1_sdn}))
    respx.get(hop1_sdn).mock(return_value=httpx.Response(302, headers={"Location": hop2_sdn}))
    respx.get(hop2_sdn).mock(return_value=httpx.Response(200, text=SAMPLE_OFAC_SDN_CSV))

    respx.get(US_OFAC_ALT_URL).mock(return_value=httpx.Response(302, headers={"Location": hop1_alt}))
    respx.get(hop1_alt).mock(return_value=httpx.Response(302, headers={"Location": hop2_alt}))
    respx.get(hop2_alt).mock(return_value=httpx.Response(200, text=SAMPLE_OFAC_ALT_CSV))

    with create_strict_http_client() as client:
        entries, aliases, digest = fetch_us_ofac_sdn(client, include_alt=True)
    assert len(entries) == 2
    assert len(aliases) == 1
    assert len(digest) == 64

    evil_route = respx.get("https://evil.example/sdn.csv").mock(
        return_value=httpx.Response(200, text=SAMPLE_OFAC_SDN_CSV)
    )
    respx.get(US_OFAC_SDN_URL).mock(
        return_value=httpx.Response(302, headers={"Location": "https://evil.example/sdn.csv"})
    )
    with create_strict_http_client() as client:
        with pytest.raises(UpstreamFetchError, match="disallowed host"):
            fetch_us_ofac_sdn(client, include_alt=False)
    assert evil_route.call_count == 0

    respx.get(US_OFAC_SDN_URL).mock(
        return_value=httpx.Response(302, headers={"Location": hop1_sdn})
    )
    respx.get(hop1_sdn).mock(
        return_value=httpx.Response(302, headers={"Location": US_OFAC_SDN_URL})
    )
    with create_strict_http_client() as client:
        with pytest.raises(UpstreamFetchError, match="redirect limit"):
            fetch_us_ofac_sdn(client, include_alt=False)
