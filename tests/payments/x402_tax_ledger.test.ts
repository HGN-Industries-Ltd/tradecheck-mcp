import { describe, expect, it } from "vitest";
import {
  MissingFxRateError,
  classifyUkStablecoinTaxTreatment,
  formatX402TaxLedgerCsv,
  generateX402GbpTaxLedger,
  parseFxRatesCsv,
} from "../../src/payments/x402_tax_ledger.js";

describe("x402 Base USDC GBP Tax Ledger (COMP-TAX-13)", () => {
  it("classifies stablecoin accounting regime across the 1 April 2027 boundary", () => {
    expect(classifyUkStablecoinTaxTreatment("2026-12-16T12:00:00Z")).toBe(
      "cryptoasset_disposal"
    );
    expect(classifyUkStablecoinTaxTreatment("2027-03-31T23:59:59Z")).toBe(
      "cryptoasset_disposal"
    );
    expect(classifyUkStablecoinTaxTreatment("2027-04-01T00:00:00Z")).toBe(
      "loan_relationship"
    );
  });

  it("returns explicit STANDBY state on empty or non-x402 ledgers without fabricating figures", () => {
    const emptyReport = generateX402GbpTaxLedger({
      ledgerJsonl: "",
      fxRatesByDate: new Map(),
    });
    expect(emptyReport).toEqual({
      status: "STANDBY",
      receiptCount: 0,
      totalUsd: 0,
      totalGbp: 0,
      cryptoassetDisposalGbp: 0,
      loanRelationshipGbp: 0,
      rows: [],
    });

    const nonX402Line = JSON.stringify({
      eventId: "11111111-1111-4111-8111-111111111111",
      recordedAtUtc: "2026-12-16T10:00:00.000Z",
      rail: "bearer_api_key",
      settlementId: "ak_1",
      packId: "tariff",
      toolName: "tariff_lookup",
      amountUsd: 0.03,
      snapshotSha256: "a".repeat(64),
      requestSha256: "b".repeat(64),
    });
    expect(
      generateX402GbpTaxLedger({
        ledgerJsonl: `${nonX402Line}\n`,
        fxRatesByDate: new Map(),
      }).status
    ).toBe("STANDBY");
  });

  it("converts x402 Base USDC settlements to spot GBP and splits pre/post 1 Apr 2027 subtotals", () => {
    const fxRatesByDate = parseFxRatesCsv(
      [
        "date_utc,usd_to_gbp,source",
        "2027-03-31,0.80,HMRC_MONTHLY_2027_03",
        "2027-04-01,0.75,BOE_SPOT_2027_04_01",
      ].join("\n")
    );

    const r1 = JSON.stringify({
      eventId: "11111111-1111-4111-8111-111111111111",
      recordedAtUtc: "2027-03-31T23:59:59.000Z",
      rail: "x402",
      settlementId: "0xtx_mar31",
      packId: "cbam",
      toolName: "cbam_batch_check",
      amountUsd: 1.0,
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      network: "eip155:8453",
      atomicAmount: "1000000",
      payTo: "0x626e000000000000000000000000000000000000",
      snapshotSha256: "a".repeat(64),
      requestSha256: "b".repeat(64),
    });
    const r2 = JSON.stringify({
      eventId: "22222222-2222-4222-8222-222222222222",
      recordedAtUtc: "2027-04-01T00:00:00.000Z",
      rail: "x402",
      settlementId: "0xtx_apr01",
      packId: "tariff",
      toolName: "tariff_lookup",
      amountUsd: 0.75,
      snapshotSha256: "a".repeat(64),
      requestSha256: "c".repeat(64),
    });

    const report = generateX402GbpTaxLedger({
      ledgerJsonl: `${r1}\n${r2}\n`,
      fxRatesByDate,
    });

    expect(report.status).toBe("ACTIVE");
    expect(report.receiptCount).toBe(2);
    expect(report.totalUsd).toBe(1.75);
    expect(report.cryptoassetDisposalGbp).toBe(0.8);
    expect(report.loanRelationshipGbp).toBe(0.5625);
    expect(report.totalGbp).toBe(1.3625);

    const csv = formatX402TaxLedgerCsv(report);
    expect(csv).toContain("date_utc,recorded_at_utc,event_id,settlement_id,network,asset,atomic_amount,pay_to,tool_name,amount_usd,fx_usd_to_gbp,fx_source,amount_gbp_exact,amount_gbp_2dp,uk_tax_treatment");
    expect(csv).toContain("cryptoasset_disposal");
    expect(csv).toContain("loan_relationship");
    expect(csv).toContain("0xtx_mar31");
  });

  it("fails loudly if an x402 receipt date lacks an official USD->GBP spot FX rate", () => {
    const line = JSON.stringify({
      eventId: "11111111-1111-4111-8111-111111111111",
      recordedAtUtc: "2026-12-16T10:00:00.000Z",
      rail: "x402",
      settlementId: "0xtx_missing_fx",
      packId: "tariff",
      toolName: "tariff_lookup",
      amountUsd: 0.03,
      snapshotSha256: "a".repeat(64),
      requestSha256: "b".repeat(64),
    });

    expect(() =>
      generateX402GbpTaxLedger({
        ledgerJsonl: line,
        fxRatesByDate: new Map(),
      })
    ).toThrow(MissingFxRateError);

    expect(() =>
      parseFxRatesCsv("date_utc,usd_to_gbp,source\nnot-a-date,-1,BAD\n")
    ).toThrow();
    expect(() =>
      parseFxRatesCsv("2026-12-16,0.78\n")
    ).toThrow();
    expect(() =>
      parseFxRatesCsv("2026-12-16,0,HMRC\n")
    ).toThrow();
    expect(() =>
      parseFxRatesCsv("2026-12-16,0.78,\n")
    ).toThrow();
    expect(() => classifyUkStablecoinTaxTreatment("not-a-timestamp")).toThrow();
  });

  it("uses pre-recorded FX rates from settlement records when present", () => {
    const preRecorded = JSON.stringify({
      eventId: "33333333-3333-4333-8333-333333333333",
      recordedAtUtc: "2026-12-16T10:00:00.000Z",
      rail: "x402",
      settlementId: "0xtx_prefx",
      packId: "tariff",
      toolName: "tariff_lookup",
      amountUsd: 1.0,
      fxUsdToGbp: 0.79,
      fxSource: "RECORDED_AT_SETTLEMENT",
      snapshotSha256: "a".repeat(64),
      requestSha256: "d".repeat(64),
    });
    const report = generateX402GbpTaxLedger({
      ledgerJsonl: preRecorded,
      fxRatesByDate: new Map(),
    });
    expect(report.totalGbp).toBe(0.79);
  });
});
