import { SettlementLedgerRecordSchema, type SettlementLedgerRecord } from "./ledger.js";

export const UK_LOAN_RELATIONSHIP_TRANSITION_DATE = "2027-04-01" as const;
const UK_LOAN_RELATIONSHIP_TRANSITION_MS = Date.parse("2027-04-01T00:00:00.000Z");

export type UkStablecoinTaxTreatment = "cryptoasset_disposal" | "loan_relationship";

export interface FxRateEntry {
  readonly usdToGbp: number;
  readonly source: string;
}

export class MissingFxRateError extends Error {
  readonly dateUtc: string;
  readonly settlementId: string;

  constructor(dateUtc: string, settlementId: string) {
    super(
      `Missing official USD->GBP spot FX rate for '${dateUtc}' (settlement '${settlementId}'). Supply official HMRC/Bank of England FX rates in CSV; never fabricate spot rates.`
    );
    this.name = "MissingFxRateError";
    this.dateUtc = dateUtc;
    this.settlementId = settlementId;
  }
}

export function classifyUkStablecoinTaxTreatment(timestampUtc: string): UkStablecoinTaxTreatment {
  const parsedMs = Date.parse(timestampUtc);
  if (!Number.isFinite(parsedMs)) {
    throw new Error(`Invalid ISO-8601 UTC timestamp for tax classification: '${timestampUtc}'.`);
  }
  return parsedMs < UK_LOAN_RELATIONSHIP_TRANSITION_MS
    ? "cryptoasset_disposal"
    : "loan_relationship";
}

export function parseFxRatesCsv(csvText: string): ReadonlyMap<string, FxRateEntry> {
  const rates = new Map<string, FxRateEntry>();
  const lines = csvText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (i === 0 && line.toLowerCase().startsWith("date_utc,")) {
      continue;
    }
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length !== 3) {
      throw new Error(`Invalid FX CSV row ${i + 1}: expected 'date_utc,usd_to_gbp,source'.`);
    }
    const [dateUtc, rawRate, source] = parts as [string, string, string];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateUtc)) {
      throw new Error(`Invalid date_utc '${dateUtc}' on FX CSV row ${i + 1}; expected YYYY-MM-DD.`);
    }
    const usdToGbp = Number(rawRate);
    if (!Number.isFinite(usdToGbp) || usdToGbp <= 0) {
      throw new Error(`Invalid positive usd_to_gbp rate '${rawRate}' for '${dateUtc}'.`);
    }
    if (!source) {
      throw new Error(`Missing FX source provenance for '${dateUtc}'.`);
    }
    rates.set(dateUtc, { usdToGbp, source });
  }
  return rates;
}

export interface X402TaxLedgerRow {
  readonly dateUtc: string;
  readonly recordedAtUtc: string;
  readonly eventId: string;
  readonly settlementId: string;
  readonly network: string;
  readonly asset: string;
  readonly atomicAmount: string;
  readonly payTo: string;
  readonly toolName: string;
  readonly amountUsd: number;
  readonly fxUsdToGbp: number;
  readonly fxSource: string;
  readonly amountGbpExact: number;
  readonly amountGbp2dp: number;
  readonly ukTaxTreatment: UkStablecoinTaxTreatment;
}

export interface X402GbpTaxReport {
  readonly status: "STANDBY" | "ACTIVE";
  readonly receiptCount: number;
  readonly totalUsd: number;
  readonly totalGbp: number;
  readonly cryptoassetDisposalGbp: number;
  readonly loanRelationshipGbp: number;
  readonly rows: readonly X402TaxLedgerRow[];
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function generateX402GbpTaxLedger(params: {
  readonly ledgerJsonl: string;
  readonly fxRatesByDate: ReadonlyMap<string, FxRateEntry>;
}): X402GbpTaxReport {
  const lines = params.ledgerJsonl
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const records: SettlementLedgerRecord[] = [];
  for (const line of lines) {
    const parsed = SettlementLedgerRecordSchema.parse(JSON.parse(line) as unknown);
    if (parsed.rail === "x402") {
      records.push(parsed);
    }
  }

  if (records.length === 0) {
    return {
      status: "STANDBY",
      receiptCount: 0,
      totalUsd: 0,
      totalGbp: 0,
      cryptoassetDisposalGbp: 0,
      loanRelationshipGbp: 0,
      rows: [],
    };
  }

  const rows: X402TaxLedgerRow[] = [];
  let totalUsd = 0;
  let totalGbp = 0;
  let cryptoassetDisposalGbp = 0;
  let loanRelationshipGbp = 0;

  for (const rec of records) {
    const dateUtc = rec.recordedAtUtc.slice(0, 10);
    const rateEntry =
      rec.fxUsdToGbp !== undefined && rec.fxSource !== undefined
        ? { usdToGbp: rec.fxUsdToGbp, source: rec.fxSource }
        : params.fxRatesByDate.get(dateUtc);

    if (!rateEntry) {
      throw new MissingFxRateError(dateUtc, rec.settlementId);
    }

    const amountGbpExact = rec.amountGbp ?? round6(rec.amountUsd * rateEntry.usdToGbp);
    const amountGbp2dp = round2(amountGbpExact);
    const ukTaxTreatment =
      rec.ukTaxTreatment ?? classifyUkStablecoinTaxTreatment(rec.recordedAtUtc);

    totalUsd = round6(totalUsd + rec.amountUsd);
    totalGbp = round6(totalGbp + amountGbpExact);
    if (ukTaxTreatment === "cryptoasset_disposal") {
      cryptoassetDisposalGbp = round6(cryptoassetDisposalGbp + amountGbpExact);
    } else {
      loanRelationshipGbp = round6(loanRelationshipGbp + amountGbpExact);
    }

    rows.push({
      dateUtc,
      recordedAtUtc: rec.recordedAtUtc,
      eventId: rec.eventId,
      settlementId: rec.settlementId,
      network: rec.network ?? "eip155:8453",
      asset: rec.asset ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      atomicAmount: rec.atomicAmount ?? String(Math.round(rec.amountUsd * 1_000_000)),
      payTo: rec.payTo ?? "",
      toolName: rec.toolName,
      amountUsd: rec.amountUsd,
      fxUsdToGbp: rateEntry.usdToGbp,
      fxSource: rateEntry.source,
      amountGbpExact,
      amountGbp2dp,
      ukTaxTreatment,
    });
  }

  return {
    status: "ACTIVE",
    receiptCount: rows.length,
    totalUsd,
    totalGbp,
    cryptoassetDisposalGbp,
    loanRelationshipGbp,
    rows,
  };
}

function csvCell(value: string | number): string {
  const str = String(value);
  return str.includes(",") || str.includes('"') || str.includes("\n")
    ? `"${str.replaceAll('"', '""')}"`
    : str;
}

export function formatX402TaxLedgerCsv(report: X402GbpTaxReport): string {
  const header = [
    "date_utc",
    "recorded_at_utc",
    "event_id",
    "settlement_id",
    "network",
    "asset",
    "atomic_amount",
    "pay_to",
    "tool_name",
    "amount_usd",
    "fx_usd_to_gbp",
    "fx_source",
    "amount_gbp_exact",
    "amount_gbp_2dp",
    "uk_tax_treatment",
  ].join(",");

  const body = report.rows.map((row) =>
    [
      row.dateUtc,
      row.recordedAtUtc,
      row.eventId,
      row.settlementId,
      row.network,
      row.asset,
      row.atomicAmount,
      row.payTo,
      row.toolName,
      row.amountUsd.toFixed(6),
      row.fxUsdToGbp.toFixed(6),
      row.fxSource,
      row.amountGbpExact.toFixed(6),
      row.amountGbp2dp.toFixed(2),
      row.ukTaxTreatment,
    ]
      .map(csvCell)
      .join(",")
  );

  return `${[header, ...body].join("\n")}\n`;
}
