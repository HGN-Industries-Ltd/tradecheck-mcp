from __future__ import annotations

import csv
import hashlib
import io
import ipaddress
import json
import re
from collections.abc import Mapping, Sequence
from html.parser import HTMLParser
from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field

from .circuit_breakers import validate_http_client_policy
from .snapshot_builder import (
    EU_CBAM_ELECTRICITY_ROW,
    _UK_CBAM_STATUTORY_SOURCE,
    _aml_country_risk_rows,
    _export_control_cn_correlations_rows,
    _export_control_entries_rows,
    _gpdo_statutory_rules,
    _openapi_31_schema_pack,
    _ukcore_fhir_r4_rules,
    normalize_entity_text,
)

UK_CBAM_STATUTORY_COMMENCEMENT_DATE = "2027-01-01"
_UK_SUSPENSION_MEASURE_TYPES = frozenset({"112", "115", "117", "119"})

UK_TRADE_TARIFF_URL_TEMPLATE = "https://www.trade-tariff.service.gov.uk/api/v2/commodities/{code}"
USITC_HTS_URL_TEMPLATE = "https://hts.usitc.gov/reststop/search?keyword={code}"
UK_FCDO_SANCTIONS_URL = "https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv"
US_OFAC_SDN_URL = "https://www.treasury.gov/ofac/downloads/sdn.csv"
US_OFAC_ALT_URL = "https://www.treasury.gov/ofac/downloads/alt.csv"

UK_CBAM_SECTOR_SOURCES: tuple[tuple[str, str, float, str], ...] = (
    (
        "https://www.gov.uk/government/publications/check-the-default-values-for-the-carbon-border-adjustment-mechanism-cbam/aluminium-default-values",
        "ALUMINIUM",
        10.0,
        "DIRECT_ONLY",
    ),
    (
        "https://www.gov.uk/government/publications/check-the-default-values-for-the-carbon-border-adjustment-mechanism-cbam/cement-default-values",
        "CEMENT",
        10.0,
        "DIRECT_AND_INDIRECT",
    ),
    (
        "https://www.gov.uk/government/publications/check-the-default-values-for-the-carbon-border-adjustment-mechanism-cbam/fertilisers-default-values",
        "FERTILISERS",
        0.0,
        "DIRECT_AND_INDIRECT",
    ),
    (
        "https://www.gov.uk/government/publications/check-the-default-values-for-the-carbon-border-adjustment-mechanism-cbam/hydrogen-default-values",
        "HYDROGEN",
        10.0,
        "DIRECT_ONLY",
    ),
    (
        "https://www.gov.uk/government/publications/check-the-default-values-for-the-carbon-border-adjustment-mechanism-cbam/iron-and-steel-default-values",
        "IRON_AND_STEEL",
        10.0,
        "DIRECT_ONLY",
    ),
)
MIN_UK_CBAM_CN_ROWS = 550

DEFAULT_UK_COMMODITY_CODES: tuple[str, ...] = (
    "3209100000",
    "8517130000",
    "6109100010",
    "7606129225",
)
DEFAULT_US_HTS_CODES: tuple[str, ...] = (
    "8517.13.00.00",
    "7606.12.30.30",
    "6109.10.00.12",
    "3209.10.00.00",
)

DEFAULT_US_TRADE_REMEDIES: tuple[tuple[Any, ...], ...] = (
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
)

DEFAULT_UK_COMPANIES: tuple[tuple[Any, ...], ...] = (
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
)

_REQUIRED_FCDO_BASE_HEADERS = frozenset({"Unique ID", "Name 6", "Regime Name"})
_FCDO_TYPE_HEADERS = frozenset({"Designation Type", "Type"})
_PERCENT_RE = re.compile(r"(\d+(?:\.\d+)?)\s*%")

PackName = Literal[
    "tariff",
    "sanctions",
    "validate",
    "planning",
    "cbam",
    "aml",
    "export_control",
    "snapshot_schema",
]
DriftStatus = Literal["NO_DRIFT", "DATA_REFRESH_READY", "SCHEMA_DRIFT_DETECTED"]


class UpstreamFetchError(RuntimeError):
    """Raised when an upstream endpoint fails with a non-2xx HTTP status outside 400/401/403."""


class SchemaDriftDetail(BaseModel, frozen=True):
    pack_id: PackName
    source: str
    error_signature: str
    sample_payload_excerpt: str


class SchemaDriftError(RuntimeError):
    def __init__(self, detail: SchemaDriftDetail) -> None:
        super().__init__(f"[{detail.source}] {detail.error_signature}")
        self.detail = detail


class UpstreamDriftReport(BaseModel, frozen=True):
    status: DriftStatus
    drifts: tuple[SchemaDriftDetail, ...] = ()
    source_digests: dict[str, str] = Field(default_factory=dict)
    production_payload: dict[str, Any] | None = None


MAX_UPSTREAM_RESPONSE_BYTES = 50 * 1024 * 1024
_MAX_SIGNATURE_TOKEN_CHARS = 80
_REDIRECT_STATUS_CODES: frozenset[int] = frozenset({301, 302, 303, 307, 308})
OFAC_ALLOWED_REDIRECT_HOSTS: tuple[str, ...] = (
    "www.treasury.gov",
    "ofac.treasury.gov",
    "sanctionslistservice.ofac.treas.gov",
    ".s3.us-gov-west-1.amazonaws.com",
)


def _host_matches_allowlist(host: str, allowlist: Sequence[str]) -> bool:
    normalized = host.strip().lower().rstrip(".")
    if not normalized:
        return False
    for entry in allowlist:
        rule = entry.strip().lower().rstrip(".")
        if rule.startswith("."):
            if normalized.endswith(rule) and len(normalized) > len(rule):
                return True
        elif normalized == rule:
            return True
    return False


def _validate_outbound_request_url(request: httpx.Request) -> None:
    url = request.url
    if url.scheme.lower() != "https":
        raise UpstreamFetchError(
            f"Blocked non-HTTPS upstream request scheme: {url.scheme!r}"
        )
    host = (url.host or "").strip().lower().rstrip(".")
    if not host:
        raise UpstreamFetchError("Blocked upstream request with empty host.")
    if (
        host == "localhost"
        or host.endswith(".localhost")
        or host.endswith(".local")
        or host.endswith(".internal")
    ):
        raise UpstreamFetchError(f"Blocked private or internal upstream host: {host!r}")
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return
    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        raise UpstreamFetchError(f"Blocked non-public upstream IP address: {host!r}")


def create_strict_http_client(timeout_seconds: float = 30.0) -> httpx.Client:
    validate_http_client_policy(0)
    return httpx.Client(
        transport=httpx.HTTPTransport(retries=0),
        timeout=timeout_seconds,
        follow_redirects=False,
        event_hooks={"request": [_validate_outbound_request_url]},
    )


def _strict_get(
    client: httpx.Client,
    url: str,
    *,
    max_bytes: int = MAX_UPSTREAM_RESPONSE_BYTES,
    allowed_redirect_hosts: Sequence[str] = (),
    max_redirects: int = 3,
) -> httpx.Response:
    validate_http_client_policy(0)
    current_url = url
    for hop in range(max_redirects + 1):
        with client.stream("GET", current_url) as resp:
            validate_http_client_policy(0, resp.status_code)
            if (
                resp.status_code in _REDIRECT_STATUS_CODES
                and allowed_redirect_hosts
                and resp.headers.get("location")
            ):
                if hop >= max_redirects:
                    raise UpstreamFetchError(
                        f"Upstream GET {url} exceeded redirect limit ({max_redirects})"
                    )
                location = resp.headers["location"].strip()
                resolved = httpx.URL(current_url).join(location)
                next_url = str(resolved)
                _validate_outbound_request_url(httpx.Request("GET", next_url))
                next_host = (resolved.host or "").strip().lower().rstrip(".")
                if not _host_matches_allowlist(next_host, allowed_redirect_hosts):
                    raise UpstreamFetchError(
                        f"Blocked redirect from {current_url} to disallowed host {next_host!r}"
                    )
                current_url = next_url
                continue

            if resp.status_code < 200 or resp.status_code >= 300:
                preview_chunks: list[bytes] = []
                preview_len = 0
                for chunk in resp.iter_bytes():
                    need = 1024 - preview_len
                    if need <= 0:
                        break
                    preview_chunks.append(chunk[:need])
                    preview_len += min(len(chunk), need)
                preview_text = b"".join(preview_chunks).decode("utf-8", errors="replace")[:240]
                raise UpstreamFetchError(
                    f"Upstream GET {current_url} returned HTTP {resp.status_code}: {preview_text}"
                )

            content_length_raw = resp.headers.get("content-length")
            if content_length_raw is not None:
                try:
                    declared_length = int(content_length_raw.strip())
                except ValueError as exc:
                    raise UpstreamFetchError(
                        f"Upstream GET {current_url} returned invalid Content-Length header: {content_length_raw!r}"
                    ) from exc
                if declared_length > max_bytes:
                    raise UpstreamFetchError(
                        f"Upstream GET {current_url} Content-Length {declared_length} exceeds limit of {max_bytes} bytes"
                    )

            chunks: list[bytes] = []
            total_bytes = 0
            for chunk in resp.iter_bytes():
                total_bytes += len(chunk)
                if total_bytes > max_bytes:
                    raise UpstreamFetchError(
                        f"Upstream GET {current_url} response body exceeded limit of {max_bytes} bytes"
                    )
                chunks.append(chunk)

            clean_headers = httpx.Headers(
                [
                    (k, v)
                    for k, v in resp.headers.multi_items()
                    if k.lower() not in {"content-encoding", "content-length", "transfer-encoding"}
                ]
            )
            return httpx.Response(
                status_code=resp.status_code,
                headers=clean_headers,
                content=b"".join(chunks),
                request=resp.request,
            )

    raise UpstreamFetchError(f"Upstream GET {url} exceeded redirect limit ({max_redirects})")


def _excerpt(raw: str, limit: int = 320) -> str:
    return raw[:limit]


def _truncate_token(raw: str, limit: int = _MAX_SIGNATURE_TOKEN_CHARS) -> str:
    return raw if len(raw) <= limit else f"{raw[:limit]}..."


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _parse_rate_percent(raw_rate: Any, *, source: str, raw_excerpt: str, pack_id: PackName) -> float:
    if isinstance(raw_rate, int | float):
        return float(raw_rate)
    if not isinstance(raw_rate, str):
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id=pack_id,
                source=source,
                error_signature=f"Expected rate string or number, got {type(raw_rate).__name__}",
                sample_payload_excerpt=raw_excerpt,
            )
        )
    cleaned = raw_rate.strip()
    if cleaned.lower() == "free":
        return 0.0
    match = _PERCENT_RE.search(cleaned)
    if match:
        return float(match.group(1))
    raise SchemaDriftError(
        SchemaDriftDetail(
            pack_id=pack_id,
            source=source,
            error_signature=f"Unparseable duty rate expression: {_truncate_token(cleaned)!r}",
            sample_payload_excerpt=raw_excerpt,
        )
    )


def _extract_rel_data(rels: dict[str, Any], key: str, *, raw_text: str) -> Any:
    rel_obj = rels.get(key)
    if rel_obj is None:
        return None
    if not isinstance(rel_obj, dict):
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="tariff",
                source="uk_trade_tariff",
                error_signature=(
                    f"Expected dict for UK Trade Tariff measure relationship '{key}', "
                    f"got {type(rel_obj).__name__}"
                ),
                sample_payload_excerpt=_excerpt(raw_text),
            )
        )
    return rel_obj.get("data")


def fetch_uk_trade_tariff(
    commodity_codes: Sequence[str],
    client: httpx.Client,
) -> tuple[list[tuple[Any, ...]], str]:
    if not commodity_codes:
        raise ValueError("commodity_codes must not be empty.")

    rows: list[tuple[Any, ...]] = []
    digest_hasher = hashlib.sha256()

    for code in commodity_codes:
        url = UK_TRADE_TARIFF_URL_TEMPLATE.format(code=code)
        resp = _strict_get(client, url)
        raw_text = resp.text
        digest_hasher.update(raw_text.encode("utf-8"))

        try:
            payload = resp.json()
        except json.JSONDecodeError as exc:
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="tariff",
                    source="uk_trade_tariff",
                    error_signature=f"Invalid JSON from UK Trade Tariff API: {exc.msg}",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            ) from exc

        data = payload.get("data") if isinstance(payload, dict) else None
        attributes = data.get("attributes") if isinstance(data, dict) else None
        if not isinstance(attributes, dict):
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="tariff",
                    source="uk_trade_tariff",
                    error_signature="Missing required 'data.attributes' object in UK Trade Tariff response",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            )

        nomenclature_id = attributes.get("goods_nomenclature_item_id")
        description = attributes.get("description")
        if not isinstance(nomenclature_id, str) or not nomenclature_id.strip():
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="tariff",
                    source="uk_trade_tariff",
                    error_signature="Missing required 'data.attributes.goods_nomenclature_item_id'",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            )
        if not isinstance(description, str) or not description.strip():
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="tariff",
                    source="uk_trade_tariff",
                    error_signature="Missing required 'data.attributes.description'",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            )

        included = payload.get("included")
        if not isinstance(included, list):
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="tariff",
                    source="uk_trade_tariff",
                    error_signature="Missing required top-level 'included' array in UK Trade Tariff response",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            )

        third_country_duty: float | None = None
        vat_rate: float | None = None
        preferential_rates: dict[str, float] = {}
        suspension_end_dates: list[str] = []

        duty_expr_by_id: dict[str, dict[str, Any]] = {}
        geo_area_by_id: dict[str, str] = {}
        for item in included:
            if not isinstance(item, dict):
                continue
            item_type = item.get("type")
            item_id = str(item.get("id", ""))
            item_attrs = item.get("attributes")
            if not isinstance(item_attrs, dict):
                continue
            if item_type == "duty_expression":
                duty_expr_by_id[item_id] = item_attrs
                expr_kind = str(item_attrs.get("measure_type", "")).strip().lower()
                base_expr = item_attrs.get("base")
                if not expr_kind or base_expr is None or (isinstance(base_expr, str) and not base_expr.strip()):
                    continue
                parsed_pct = _parse_rate_percent(
                    base_expr,
                    source="uk_trade_tariff",
                    raw_excerpt=_excerpt(raw_text),
                    pack_id="tariff",
                )
                if expr_kind == "third_country_duty":
                    third_country_duty = parsed_pct
                elif expr_kind == "vat":
                    vat_rate = parsed_pct
                elif expr_kind.startswith("preferential:"):
                    geo_code = expr_kind.split(":", 1)[1].upper()
                    if geo_code:
                        preferential_rates[geo_code] = parsed_pct
            elif item_type == "geographical_area":
                geo_id = str(item_attrs.get("id") or item_id).strip().upper()
                if geo_id:
                    geo_area_by_id[item_id] = geo_id

        # Follow HMRC JSON:API measure -> duty_expression relationships (103=MFN, 305=VAT, 142=Pref).
        for item in included:
            if not isinstance(item, dict) or item.get("type") != "measure":
                continue
            rels = item.get("relationships")
            if not isinstance(rels, dict):
                continue
            mt_data = _extract_rel_data(rels, "measure_type", raw_text=raw_text)
            de_data = _extract_rel_data(rels, "duty_expression", raw_text=raw_text)
            if not isinstance(mt_data, dict) or not isinstance(de_data, dict):
                continue
            mt_id = str(mt_data.get("id", ""))
            measure_attrs = item.get("attributes")
            if mt_id in _UK_SUSPENSION_MEASURE_TYPES and isinstance(measure_attrs, dict):
                raw_suspension_end = measure_attrs.get("validity_end_date")
                if raw_suspension_end:
                    suspension_end_dates.append(str(raw_suspension_end)[:10])
            de_attrs = duty_expr_by_id.get(str(de_data.get("id", "")))
            if not de_attrs:
                continue
            base_expr = de_attrs.get("base")
            if base_expr is None or (isinstance(base_expr, str) and not base_expr.strip()):
                continue
            if mt_id == "103" and third_country_duty is None:
                third_country_duty = _parse_rate_percent(
                    base_expr,
                    source="uk_trade_tariff",
                    raw_excerpt=_excerpt(raw_text),
                    pack_id="tariff",
                )
            elif mt_id == "305" and vat_rate is None:
                vat_rate = _parse_rate_percent(
                    base_expr,
                    source="uk_trade_tariff",
                    raw_excerpt=_excerpt(raw_text),
                    pack_id="tariff",
                )
            elif mt_id == "142":
                geo_data = _extract_rel_data(rels, "geographical_area", raw_text=raw_text)
                geo_key = geo_area_by_id.get(str(geo_data.get("id", ""))) if isinstance(geo_data, dict) else None
                if geo_key and geo_key not in preferential_rates:
                    try:
                        preferential_rates[geo_key] = _parse_rate_percent(
                            base_expr,
                            source="uk_trade_tariff",
                            raw_excerpt=_excerpt(raw_text),
                            pack_id="tariff",
                        )
                    except SchemaDriftError:
                        continue

        if third_country_duty is None:
            raw_basic = attributes.get("basic_duty_rate")
            if raw_basic is None:
                raise SchemaDriftError(
                    SchemaDriftDetail(
                        pack_id="tariff",
                        source="uk_trade_tariff",
                        error_signature="Missing third-country duty expression or 'basic_duty_rate'",
                        sample_payload_excerpt=_excerpt(raw_text),
                    )
                )
            third_country_duty = _parse_rate_percent(
                raw_basic,
                source="uk_trade_tariff",
                raw_excerpt=_excerpt(raw_text),
                pack_id="tariff",
            )

        if vat_rate is None:
            raw_vat = attributes.get("vat_rate_pct")
            if raw_vat is None:
                raise SchemaDriftError(
                    SchemaDriftDetail(
                        pack_id="tariff",
                        source="uk_trade_tariff",
                        error_signature="Missing VAT duty expression or 'vat_rate_pct'",
                        sample_payload_excerpt=_excerpt(raw_text),
                    )
                )
            vat_rate = _parse_rate_percent(
                raw_vat,
                source="uk_trade_tariff",
                raw_excerpt=_excerpt(raw_text),
                pack_id="tariff",
            )

        effective_from = str(attributes.get("validity_start_date") or "2026-01-01")[:10]
        raw_commodity_end = attributes.get("validity_end_date")
        candidate_ends = [*suspension_end_dates]
        if raw_commodity_end:
            candidate_ends.append(str(raw_commodity_end)[:10])
        validity_end_date = min(candidate_ends) if candidate_ends else None
        supplementary_unit = attributes.get("supplementary_unit")
        rows.append(
            (
                nomenclature_id.strip(),
                description.strip(),
                third_country_duty,
                None,
                vat_rate,
                json.dumps(preferential_rates, sort_keys=True),
                str(supplementary_unit).strip() if supplementary_unit else None,
                effective_from,
                validity_end_date,
            )
        )

    return rows, digest_hasher.hexdigest()


def fetch_usitc_hts(
    hts_codes: Sequence[str],
    client: httpx.Client,
) -> tuple[list[tuple[Any, ...]], str]:
    if not hts_codes:
        raise ValueError("hts_codes must not be empty.")

    rows: list[tuple[Any, ...]] = []
    digest_hasher = hashlib.sha256()

    for code in hts_codes:
        url = USITC_HTS_URL_TEMPLATE.format(code=code)
        resp = _strict_get(client, url)
        raw_text = resp.text
        digest_hasher.update(raw_text.encode("utf-8"))

        try:
            payload = resp.json()
        except json.JSONDecodeError as exc:
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="tariff",
                    source="usitc_hts",
                    error_signature=f"Invalid JSON from USITC HTS REST API: {exc.msg}",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            ) from exc

        # Fall back to 8-digit parent subheading when 10-digit suffix inherits parent duty rates.
        parent_code = code[:10] if len(code) > 10 and code.count(".") >= 3 else None
        if isinstance(payload, list) and (
            not payload
            or (
                isinstance(payload[0], dict)
                and isinstance(payload[0].get("general"), str)
                and not payload[0]["general"].strip()
            )
        ) and parent_code:
            parent_resp = _strict_get(client, USITC_HTS_URL_TEMPLATE.format(code=parent_code))
            parent_text = parent_resp.text
            digest_hasher.update(parent_text.encode("utf-8"))
            try:
                parent_payload = parent_resp.json()
            except json.JSONDecodeError as exc:
                raise SchemaDriftError(
                    SchemaDriftDetail(
                        pack_id="tariff",
                        source="usitc_hts",
                        error_signature=f"Invalid JSON from USITC HTS parent REST API: {_truncate_token(exc.msg, 120)}",
                        sample_payload_excerpt=_excerpt(parent_text),
                    )
                ) from exc
            if isinstance(parent_payload, list) and parent_payload and isinstance(parent_payload[0], dict):
                base_rec = next(
                    (it for it in parent_payload if isinstance(it, dict) and it.get("htsno") == parent_code),
                    parent_payload[0],
                )
                child_desc = (
                    payload[0].get("description")
                    if payload and isinstance(payload[0], dict) and payload[0].get("description")
                    else base_rec.get("description", "")
                )
                payload = [{**base_rec, "htsno": code, "description": child_desc}]
                raw_text = parent_text

        record: Any
        if isinstance(payload, list):
            if not payload or not isinstance(payload[0], dict):
                raise SchemaDriftError(
                    SchemaDriftDetail(
                        pack_id="tariff",
                        source="usitc_hts",
                        error_signature="USITC HTS response list is empty or malformed",
                        sample_payload_excerpt=_excerpt(raw_text),
                    )
                )
            record = next(
                (item for item in payload if isinstance(item, dict) and item.get("htsno") == code),
                payload[0],
            )
        elif isinstance(payload, dict):
            record = payload
        else:
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="tariff",
                    source="usitc_hts",
                    error_signature=f"Unexpected USITC HTS top-level type: {type(payload).__name__}",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            )

        for required_key in ("htsno", "description", "general"):
            if required_key not in record or not isinstance(record[required_key], str):
                raise SchemaDriftError(
                    SchemaDriftDetail(
                        pack_id="tariff",
                        source="usitc_hts",
                        error_signature=f"Missing required USITC HTS field '{required_key}'",
                        sample_payload_excerpt=_excerpt(raw_text),
                    )
                )

        general_pct = _parse_rate_percent(
            record["general"],
            source="usitc_hts",
            raw_excerpt=_excerpt(raw_text),
            pack_id="tariff",
        )
        col2_pct: float | None = None
        if isinstance(record.get("other"), str) and record["other"].strip():
            col2_pct = _parse_rate_percent(
                record["other"],
                source="usitc_hts",
                raw_excerpt=_excerpt(raw_text),
                pack_id="tariff",
            )

        special_rates: dict[str, float] = {}
        raw_special = record.get("special")
        if isinstance(raw_special, str) and "free" in raw_special.lower():
            paren_start = raw_special.find("(")
            paren_end = raw_special.find(")")
            if paren_start != -1 and paren_end > paren_start:
                for token in raw_special[paren_start + 1 : paren_end].split(","):
                    cleaned = token.strip().upper()
                    if cleaned:
                        special_rates[cleaned] = 0.0

        units = record.get("units")
        unit_of_qty: str | None = None
        if isinstance(units, list) and units:
            unit_of_qty = str(units[0]).strip() or None
        elif isinstance(units, str) and units.strip():
            unit_of_qty = units.strip()

        raw_sec232 = record.get("section_232_rate_pct", 0.0)
        try:
            section_232_rate_pct = float(raw_sec232)
        except (TypeError, ValueError) as exc:
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="tariff",
                    source="usitc_hts",
                    error_signature=f"Invalid section_232_rate_pct value: {_truncate_token(repr(raw_sec232))}",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            ) from exc

        rows.append(
            (
                record["htsno"].strip(),
                record["description"].strip(),
                general_pct,
                None,
                json.dumps(special_rates, sort_keys=True),
                col2_pct,
                unit_of_qty,
                record.get("section_301_list"),
                section_232_rate_pct,
            )
        )

    return rows, digest_hasher.hexdigest()


def _normalize_sanctions_entity_type(raw_type: str) -> str:
    lowered = raw_type.strip().lower()
    if "individual" in lowered:
        return "INDIVIDUAL"
    if "ship" in lowered or "vessel" in lowered:
        return "VESSEL"
    return "ENTITY"


def fetch_uk_fcdo_sanctions(
    client: httpx.Client,
) -> tuple[list[tuple[Any, ...]], list[tuple[Any, ...]], str]:
    resp = _strict_get(client, UK_FCDO_SANCTIONS_URL)
    raw_text = resp.text.lstrip("\ufeff")
    digest = _sha256_text(raw_text)

    lines = [line for line in raw_text.splitlines() if line.strip()]
    if not lines:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="sanctions",
                source="uk_fcdo_sanctions",
                error_signature="Empty UK FCDO sanctions CSV response",
                sample_payload_excerpt="",
            )
        )

    # FCDO CSV files optionally start with a "Report Date,..." preamble line before column headers.
    start_idx = 1 if lines[0].lower().startswith("report date") and len(lines) > 1 else 0
    reader = csv.DictReader(io.StringIO("\n".join(lines[start_idx:])))
    headers = set(reader.fieldnames or [])
    missing = sorted(_REQUIRED_FCDO_BASE_HEADERS - headers)
    if not (headers & _FCDO_TYPE_HEADERS):
        missing.append("Designation Type|Type")
    if missing:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="sanctions",
                source="uk_fcdo_sanctions",
                error_signature=f"Missing required UK FCDO CSV columns: {', '.join(missing)}",
                sample_payload_excerpt=_excerpt(raw_text),
            )
        )

    entries_by_id: dict[str, tuple[Any, ...]] = {}
    aliases: list[tuple[Any, ...]] = []

    for row in reader:
        unique_ref = (row.get("Unique ID") or "").strip()
        surname_or_entity = (row.get("Name 6") or "").strip()
        if not unique_ref or not surname_or_entity:
            continue

        given_name = (row.get("Name 1") or "").strip()
        full_name = f"{given_name} {surname_or_entity}".strip() if given_name else surname_or_entity
        entry_id = f"fcdo-{unique_ref}"
        alias_type = (row.get("Name type") or row.get("Alias Type") or "").strip().lower()
        is_primary = not alias_type or "primary" in alias_type
        raw_entity_type = (row.get("Designation Type") or row.get("Type") or "").strip()
        raw_country = (row.get("Address Country") or row.get("Country") or "").strip()

        if is_primary or entry_id not in entries_by_id:
            entries_by_id[entry_id] = (
                entry_id,
                "UK_FCDO",
                unique_ref,
                _normalize_sanctions_entity_type(raw_entity_type),
                full_name,
                normalize_entity_text(full_name),
                (row.get("Regime Name") or "").strip(),
                (row.get("Date Designated") or "").strip() or None,
                raw_country or None,
            )
        if not is_primary:
            aliases.append((entry_id, full_name, normalize_entity_text(full_name)))

    if not entries_by_id:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="sanctions",
                source="uk_fcdo_sanctions",
                error_signature="Parsed zero valid entries from UK FCDO sanctions CSV",
                sample_payload_excerpt=_excerpt(raw_text),
            )
        )

    return list(entries_by_id.values()), aliases, digest


def fetch_us_ofac_sdn(
    client: httpx.Client,
    *,
    include_alt: bool = False,
) -> tuple[list[tuple[Any, ...]], list[tuple[Any, ...]], str]:
    resp = _strict_get(
        client,
        US_OFAC_SDN_URL,
        allowed_redirect_hosts=OFAC_ALLOWED_REDIRECT_HOSTS,
    )
    raw_text = resp.text.lstrip("\ufeff")
    digest_hasher = hashlib.sha256(raw_text.encode("utf-8"))

    entries: list[tuple[Any, ...]] = []
    valid_ids: set[str] = set()
    reader = csv.reader(io.StringIO(raw_text))

    for row_idx, row in enumerate(reader):
        if not row or (len(row) == 1 and row[0].strip() in {"", "\x1a"}):
            continue
        if len(row) < 12:
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="sanctions",
                    source="us_ofac_sdn",
                    error_signature=f"OFAC SDN CSV row {row_idx} has {len(row)} columns; expected >= 12",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            )
        raw_ent_num = row[0].strip()
        if row_idx == 0 and raw_ent_num.lower() == "ent_num":
            continue
        if not raw_ent_num.isdigit():
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="sanctions",
                    source="us_ofac_sdn",
                    error_signature=f"Non-numeric OFAC ent_num at row {row_idx}: {_truncate_token(raw_ent_num)!r}",
                    sample_payload_excerpt=_excerpt(raw_text),
                )
            )

        primary_name = row[1].strip()
        if not primary_name or primary_name == "-0-":
            continue
        sdn_type = row[2].strip()
        program = row[3].strip()
        entry_id = f"ofac-{raw_ent_num}"
        valid_ids.add(entry_id)
        entries.append(
            (
                entry_id,
                "US_OFAC",
                f"OFAC-{raw_ent_num}",
                _normalize_sanctions_entity_type(sdn_type),
                primary_name,
                normalize_entity_text(primary_name),
                "" if program == "-0-" else program,
                None,
                None,
            )
        )

    if not entries:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="sanctions",
                source="us_ofac_sdn",
                error_signature="Parsed zero valid entries from US OFAC SDN CSV",
                sample_payload_excerpt=_excerpt(raw_text),
            )
        )

    aliases: list[tuple[Any, ...]] = []
    if include_alt:
        alt_resp = _strict_get(
            client,
            US_OFAC_ALT_URL,
            allowed_redirect_hosts=OFAC_ALLOWED_REDIRECT_HOSTS,
        )
        alt_text = alt_resp.text.lstrip("\ufeff")
        digest_hasher.update(alt_text.encode("utf-8"))
        for row_idx, row in enumerate(csv.reader(io.StringIO(alt_text))):
            if not row or (len(row) == 1 and row[0].strip() in {"", "\x1a"}):
                continue
            if len(row) < 4:
                raise SchemaDriftError(
                    SchemaDriftDetail(
                        pack_id="sanctions",
                        source="us_ofac_sdn",
                        error_signature=f"OFAC ALT CSV row {row_idx} has {len(row)} columns; expected >= 4",
                        sample_payload_excerpt=_excerpt(alt_text),
                    )
                )
            raw_ent_num = row[0].strip()
            if row_idx == 0 and raw_ent_num.lower() == "ent_num":
                continue
            entry_id = f"ofac-{raw_ent_num}"
            alias_name = row[3].strip()
            if entry_id in valid_ids and alias_name and alias_name != "-0-":
                aliases.append((entry_id, alias_name, normalize_entity_text(alias_name)))

    return entries, aliases, digest_hasher.hexdigest()


def load_openapi_and_ukcore_rules() -> dict[str, str]:
    openapi_pack = _openapi_31_schema_pack()
    ukcore_pack = _ukcore_fhir_r4_rules()
    if "$schema" not in openapi_pack or "profiles" not in ukcore_pack:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="validate",
                source="validation_rule_packs",
                error_signature="Bundled OpenAPI 3.1 or NHS UK Core R4 rules missing required keys",
                sample_payload_excerpt=json.dumps(list(openapi_pack.keys())),
            )
        )
    return {
        "openapi_31": _sha256_text(json.dumps(openapi_pack, sort_keys=True)),
        "ukcore_fhir_r4": _sha256_text(json.dumps(ukcore_pack, sort_keys=True)),
    }


def load_gpdo_statutory_rules() -> str:
    rules = _gpdo_statutory_rules()
    class_codes = {item[2] for item in rules}
    if not {"CLASS_A", "CLASS_B", "CLASS_E"}.issubset(class_codes):
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="planning",
                source="gpdo_statutory_rules",
                error_signature="Missing required GPDO 2015 classes (CLASS_A, CLASS_B, CLASS_E)",
                sample_payload_excerpt=json.dumps(sorted(class_codes)),
            )
        )
    return _sha256_text(json.dumps(rules, sort_keys=True))


_CBAM_CN_RE = re.compile(r"^\d{8}$")
_CBAM_VALUE_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)?)\s*tCO2e\s+per\s+tonne$", re.IGNORECASE)


class _CbamHtmlTableParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._in_tr = False
        self._in_td = False
        self._current_row: list[str] = []
        self._current_cell: list[str] = []
        self.rows: list[list[str]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        lower = tag.lower()
        if lower == "tr":
            self._in_tr = True
            self._current_row = []
        elif lower == "td" and self._in_tr:
            self._in_td = True
            self._current_cell = []

    def handle_endtag(self, tag: str) -> None:
        lower = tag.lower()
        if lower == "td" and self._in_td:
            self._in_td = False
            text = " ".join("".join(self._current_cell).split())
            self._current_row.append(text)
        elif lower == "tr" and self._in_tr:
            self._in_tr = False
            if self._current_row:
                self.rows.append(self._current_row)

    def handle_data(self, data: str) -> None:
        if self._in_td:
            self._current_cell.append(data)


def fetch_uk_cbam_defaults(
    client: httpx.Client,
) -> tuple[list[tuple[Any, ...]], str]:
    rows: list[tuple[Any, ...]] = []
    seen_cn: set[str] = set()
    digest_hasher = hashlib.sha256()

    for url, sector, uk_markup_pct, eu_emissions_scope in UK_CBAM_SECTOR_SOURCES:
        resp = _strict_get(client, url)
        raw_html = resp.text
        digest_hasher.update(raw_html.encode("utf-8"))

        parser = _CbamHtmlTableParser()
        parser.feed(raw_html)
        parser.close()

        sector_count = 0
        for cells in parser.rows:
            if len(cells) < 3:
                continue
            cn_code = cells[0].replace(" ", "").replace(".", "")
            description = cells[1].strip()
            value_match = _CBAM_VALUE_RE.match(cells[2].strip())
            if not _CBAM_CN_RE.match(cn_code) or not description or value_match is None:
                continue
            if cn_code in seen_cn:
                raise SchemaDriftError(
                    SchemaDriftDetail(
                        pack_id="cbam",
                        source="uk_cbam_defaults",
                        error_signature=f"Duplicate UK CBAM CN code '{cn_code}' across sector pages",
                        sample_payload_excerpt=_excerpt(raw_html),
                    )
                )
            seen_cn.add(cn_code)
            sector_count += 1
            rows.append(
                (
                    cn_code,
                    sector,
                    description,
                    1,
                    1,
                    float(value_match.group(1)),
                    uk_markup_pct,
                    eu_emissions_scope,
                    _UK_CBAM_STATUTORY_SOURCE,
                    "2026-10-16",
                )
            )

        if sector_count == 0:
            raise SchemaDriftError(
                SchemaDriftDetail(
                    pack_id="cbam",
                    source="uk_cbam_defaults",
                    error_signature=f"Parsed zero UK CBAM rows for sector '{sector}' from GOV.UK HTML",
                    sample_payload_excerpt=_excerpt(raw_html),
                )
            )

    if len(rows) < MIN_UK_CBAM_CN_ROWS:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="cbam",
                source="uk_cbam_defaults",
                error_signature=(
                    f"Parsed only {len(rows)} UK CBAM CN rows across 5 sectors; "
                    f"expected >= {MIN_UK_CBAM_CN_ROWS}"
                ),
                sample_payload_excerpt=json.dumps({"parsedUkRows": len(rows)}),
            )
        )

    rows.append(EU_CBAM_ELECTRICITY_ROW)
    digest_hasher.update(json.dumps(EU_CBAM_ELECTRICITY_ROW).encode("utf-8"))
    return rows, digest_hasher.hexdigest()


def load_aml_country_risk_schedule() -> tuple[list[tuple[Any, ...]], str]:
    rows = _aml_country_risk_rows()
    by_iso = {str(row[0]): row for row in rows}

    fatf_black = {iso for iso, row in by_iso.items() if row[2] == "BLACK_LIST"}
    fatf_grey = {iso for iso, row in by_iso.items() if row[2] == "GREY_LIST"}
    uk_mlr = {iso for iso, row in by_iso.items() if row[3] == 1}
    eu_annex_i = {iso for iso, row in by_iso.items() if row[4] == "ANNEX_I_BLACKLIST"}
    eu_annex_ii = {iso for iso, row in by_iso.items() if row[4] == "ANNEX_II_GREYLIST"}
    ofac_embargo = {iso for iso, row in by_iso.items() if row[6] == 1}
    uk_arms = {iso for iso, row in by_iso.items() if row[5] == 1}

    if not {"KP", "IR", "MM"}.issubset(fatf_black):
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="aml",
                source="aml_country_risk",
                error_signature="AML schedule missing mandatory FATF Black List jurisdictions (KP, IR, MM)",
                sample_payload_excerpt=json.dumps(sorted(fatf_black)),
            )
        )
    if len(fatf_grey) < 18:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="aml",
                source="aml_country_risk",
                error_signature=f"AML schedule FATF Grey List has {len(fatf_grey)} entries; expected >= 18",
                sample_payload_excerpt=json.dumps(sorted(fatf_grey)),
            )
        )
    if uk_mlr != (fatf_black | fatf_grey):
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="aml",
                source="aml_country_risk",
                error_signature="UK MLR 2017 HRTC flags out of sync with FATF Black/Grey lists",
                sample_payload_excerpt=json.dumps(sorted(uk_mlr ^ (fatf_black | fatf_grey))),
            )
        )
    if len(eu_annex_i) < 8 or len(eu_annex_ii) < 10:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="aml",
                source="aml_country_risk",
                error_signature=(
                    f"EU non-cooperative tax list incomplete (Annex I={len(eu_annex_i)}, Annex II={len(eu_annex_ii)})"
                ),
                sample_payload_excerpt=json.dumps({"annex_i": len(eu_annex_i), "annex_ii": len(eu_annex_ii)}),
            )
        )
    if not {"CU", "IR", "KP", "SY"}.issubset(ofac_embargo) or not {"RU", "BY", "CN"}.issubset(uk_arms):
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="aml",
                source="aml_country_risk",
                error_signature="AML schedule missing mandatory OFAC comprehensive or UK arms embargo jurisdictions",
                sample_payload_excerpt=json.dumps({"ofac": sorted(ofac_embargo), "uk_arms": sorted(uk_arms)}),
            )
        )

    return rows, _sha256_text(json.dumps(rows, sort_keys=True))


def load_export_control_schedule() -> tuple[list[tuple[Any, ...]], list[tuple[str, str, str]], str]:
    entries = _export_control_entries_rows()
    correlations = _export_control_cn_correlations_rows()

    categories = {int(row[1]) for row in entries}
    missing_cats = sorted(set(range(10)) - categories)
    if missing_cats or 99 not in categories:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="export_control",
                source="export_control_schedule",
                error_signature=(
                    f"Export control schedule missing Dual-Use categories {missing_cats} or Military List (99)"
                ),
                sample_payload_excerpt=json.dumps(sorted(categories)),
            )
        )
    if len(entries) < 30 or len(correlations) < 20:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="export_control",
                source="export_control_schedule",
                error_signature=(
                    f"Export control schedule below minimum coverage (entries={len(entries)}, correlations={len(correlations)})"
                ),
                sample_payload_excerpt=json.dumps(
                    {"entries": len(entries), "correlations": len(correlations)}
                ),
            )
        )

    valid_codes = {str(row[0]) for row in entries}
    orphaned = [code for _prefix, code, _note in correlations if code not in valid_codes]
    if orphaned:
        raise SchemaDriftError(
            SchemaDriftDetail(
                pack_id="export_control",
                source="export_control_schedule",
                error_signature=f"Orphaned CN correlations referencing unknown control codes: {orphaned[:5]}",
                sample_payload_excerpt=json.dumps(orphaned[:5]),
            )
        )

    digest = _sha256_text(
        json.dumps({"entries": entries, "correlations": correlations}, sort_keys=True)
    )
    return entries, correlations, digest


def collect_upstream_snapshot_data(
    *,
    client: httpx.Client | None = None,
    uk_commodity_codes: Sequence[str] = DEFAULT_UK_COMMODITY_CODES,
    us_hts_codes: Sequence[str] = DEFAULT_US_HTS_CODES,
    include_ofac_alt: bool = False,
    previous_digests: Mapping[str, str] | None = None,
) -> UpstreamDriftReport:
    owns_client = client is None
    active_client = client if client is not None else create_strict_http_client()

    drifts: list[SchemaDriftDetail] = []
    source_digests: dict[str, str] = {}

    uk_rows: list[tuple[Any, ...]] = []
    us_rows: list[tuple[Any, ...]] = []
    sanctions_rows: list[tuple[Any, ...]] = []
    alias_rows: list[tuple[Any, ...]] = []
    cbam_rows: list[tuple[Any, ...]] = []
    aml_rows: list[tuple[Any, ...]] = []
    ec_entries: list[tuple[Any, ...]] = []
    ec_correlations: list[tuple[str, str, str]] = []

    try:
        try:
            uk_rows, source_digests["uk_trade_tariff"] = fetch_uk_trade_tariff(
                uk_commodity_codes, active_client
            )
        except SchemaDriftError as exc:
            drifts.append(exc.detail)

        try:
            us_rows, source_digests["usitc_hts"] = fetch_usitc_hts(us_hts_codes, active_client)
        except SchemaDriftError as exc:
            drifts.append(exc.detail)

        try:
            fcdo_entries, fcdo_aliases, source_digests["uk_fcdo_sanctions"] = (
                fetch_uk_fcdo_sanctions(active_client)
            )
            sanctions_rows.extend(fcdo_entries)
            alias_rows.extend(fcdo_aliases)
        except SchemaDriftError as exc:
            drifts.append(exc.detail)

        try:
            ofac_entries, ofac_aliases, source_digests["us_ofac_sdn"] = fetch_us_ofac_sdn(
                active_client, include_alt=include_ofac_alt
            )
            sanctions_rows.extend(ofac_entries)
            alias_rows.extend(ofac_aliases)
        except SchemaDriftError as exc:
            drifts.append(exc.detail)

        try:
            source_digests.update(load_openapi_and_ukcore_rules())
        except SchemaDriftError as exc:
            drifts.append(exc.detail)

        try:
            source_digests["gpdo_statutory_rules"] = load_gpdo_statutory_rules()
        except SchemaDriftError as exc:
            drifts.append(exc.detail)

        try:
            cbam_rows, source_digests["uk_cbam_defaults"] = fetch_uk_cbam_defaults(active_client)
        except SchemaDriftError as exc:
            drifts.append(exc.detail)

        try:
            aml_rows, source_digests["aml_country_risk"] = load_aml_country_risk_schedule()
        except SchemaDriftError as exc:
            drifts.append(exc.detail)

        try:
            (
                ec_entries,
                ec_correlations,
                source_digests["export_control_schedule"],
            ) = load_export_control_schedule()
        except SchemaDriftError as exc:
            drifts.append(exc.detail)
    finally:
        if owns_client:
            active_client.close()

    if drifts:
        return UpstreamDriftReport(
            status="SCHEMA_DRIFT_DETECTED",
            drifts=tuple(drifts),
            source_digests=source_digests,
            production_payload=None,
        )

    if previous_digests is not None and dict(previous_digests) == source_digests:
        return UpstreamDriftReport(
            status="NO_DRIFT",
            drifts=(),
            source_digests=source_digests,
            production_payload=None,
        )

    production_payload: dict[str, Any] = {
        "uk_tariff_commodities": uk_rows,
        "us_hts_commodities": us_rows,
        "us_trade_remedies": list(DEFAULT_US_TRADE_REMEDIES),
        "sanctions_entries": sanctions_rows,
        "sanctions_aliases": alias_rows,
        "uk_companies": list(DEFAULT_UK_COMPANIES),
        "cbam_cn_rules": cbam_rows,
        "aml_country_risk": aml_rows,
        "export_control_entries": ec_entries,
        "export_control_cn_correlations": ec_correlations,
        "source_digests": source_digests,
    }
    return UpstreamDriftReport(
        status="DATA_REFRESH_READY",
        drifts=(),
        source_digests=source_digests,
        production_payload=production_payload,
    )
