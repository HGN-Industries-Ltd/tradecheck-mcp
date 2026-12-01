import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ReadOnlySnapshotStore, SnapshotMissError } from "../../src/storage/snapshot_store.js";
import { DeterministicToolRegistry } from "../../src/tools/registry.js";
import {
  CurrencyMismatchError,
  FreightLandedCostBatchInputSchema,
  FreightLandedCostBatchOutputSchema,
  FreightLandedCostInputSchema,
  FreightLandedCostOutputSchema,
  TariffLookupBatchInputSchema,
  TariffLookupBatchOutputSchema,
  TariffLookupInputSchema,
  TariffLookupOutputSchema,
  calculateFreightLandedCost,
  calculateFreightLandedCostBatch,
  lookupTariff,
  lookupTariffBatch,
  registerTariffPack,
} from "../../src/packs/tariff/index.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("Pack 1 (tariff): UK/US Harmonized Tariff & Freight Duty Engine", () => {
  let store: ReadOnlySnapshotStore;

  beforeAll(() => {
    store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
  });

  afterAll(() => {
    store.close();
  });

  describe("tariff_lookup", () => {
    it("returns GB commodity rates, VAT, and preferential agreements", () => {
      const result = lookupTariff(store, {
        jurisdiction: "GB",
        code: "3209100000",
      });

      expect(result.jurisdiction).toBe("GB");
      expect(result.normalizedCode).toBe("3209100000");
      expect(result.baseDutyRatePct).toBe(6);
      expect(result.vatRatePct).toBe(20);
      expect(result.preferentialRates["EU"]).toBe(0);
      expect(result.applicableRemedies).toEqual([]);
      expect(result.snapshotVersion).toBe("1.0.0");
      expect(result.sourceTimestampUtc).toBe(store.getMetadata().builtAtUtc);
    });

    it("returns US HTS rates and applicable remedies without double-counting Section 232", () => {
      const result = lookupTariff(store, {
        jurisdiction: "US",
        code: "7606123030",
      });

      expect(result.jurisdiction).toBe("US");
      expect(result.normalizedCode).toBe("7606.12.30.30");
      expect(result.baseDutyRatePct).toBe(3);
      expect(result.vatRatePct).toBeNull();
      expect(result.preferentialRates["USMCA"]).toBe(0);
      expect(result.applicableRemedies).toHaveLength(2);
      const remedyIds = result.applicableRemedies.map((r) => r.remedyId).sort();
      expect(remedyIds).toEqual(["SEC232_ALUM_ALL_7606", "SEC301_LIST3_CN_7606"]);
    });

    it("throws SnapshotMissError for unknown GB and US codes", () => {
      expect(() =>
        lookupTariff(store, { jurisdiction: "GB", code: "9999999999" })
      ).toThrow(SnapshotMissError);
      expect(() =>
        lookupTariff(store, { jurisdiction: "US", code: "9999.99.99.99" })
      ).toThrow(SnapshotMissError);
    });
  });

  describe("freight_landed_cost — GB imports", () => {
    it("computes CIF valuation on FOB/EXW and exact integer minor-unit duty + VAT", () => {
      const result = calculateFreightLandedCost(store, {
        originIso2: "US",
        destination: "GB",
        code: "3209100000",
        customsValue: 1000,
        freightCost: 100,
        insuranceCost: 20,
        currency: "GBP",
        incoterm: "FOB",
        transportMode: "OCEAN",
      });

      expect(result.customsValuationBase).toBe(1120);
      expect(result.baseDutyAmount).toBe(67.2);
      expect(result.remedySurchargeAmount).toBe(0);
      expect(result.mpfAmount).toBe(0);
      expect(result.hmfAmount).toBe(0);
      expect(result.importVatAmount).toBe(237.44);
      expect(result.totalTaxesAndDuties).toBe(304.64);
      expect(result.totalLandedCost).toBe(1424.64);
      expect(result.deMinimisApplied).toBe(false);
      expect(result.snapshotSha256).toBe(store.getMetadata().sqliteSha256);
    });

    it("uses customsValue directly as CIF for CIF and DDP incoterms", () => {
      const cifResult = calculateFreightLandedCost(store, {
        originIso2: "US",
        destination: "GB",
        code: "3209100000",
        customsValue: 1120,
        freightCost: 100,
        insuranceCost: 20,
        currency: "GBP",
        incoterm: "CIF",
        transportMode: "AIR",
      });

      expect(cifResult.customsValuationBase).toBe(1120);
      expect(cifResult.baseDutyAmount).toBe(67.2);
      expect(cifResult.importVatAmount).toBe(237.44);
      expect(cifResult.totalLandedCost).toBe(1424.64);

      const ddpResult = calculateFreightLandedCost(store, {
        originIso2: "US",
        destination: "GB",
        code: "3209100000",
        customsValue: 1120,
        freightCost: 100,
        insuranceCost: 20,
        currency: "GBP",
        incoterm: "DDP",
        transportMode: "ROAD",
      });

      expect(ddpResult.customsValuationBase).toBe(1120);
      expect(ddpResult.totalLandedCost).toBe(1424.64);
    });

    it("enforces the exact £135 UK de minimis boundary (duty exempt, VAT still applied)", () => {
      const atBoundary = calculateFreightLandedCost(store, {
        originIso2: "CN",
        destination: "GB",
        code: "6109100010",
        customsValue: 135,
        freightCost: 15,
        insuranceCost: 0,
        currency: "GBP",
        incoterm: "EXW",
        transportMode: "COURIER",
      });

      expect(atBoundary.deMinimisApplied).toBe(true);
      expect(atBoundary.customsValuationBase).toBe(150);
      expect(atBoundary.baseDutyAmount).toBe(0);
      expect(atBoundary.importVatAmount).toBe(30);
      expect(atBoundary.totalTaxesAndDuties).toBe(30);
      expect(atBoundary.totalLandedCost).toBe(180);

      const aboveBoundary = calculateFreightLandedCost(store, {
        originIso2: "CN",
        destination: "GB",
        code: "6109100010",
        customsValue: 135.01,
        freightCost: 0,
        insuranceCost: 0,
        currency: "GBP",
        incoterm: "CIF",
        transportMode: "COURIER",
      });

      expect(aboveBoundary.deMinimisApplied).toBe(false);
      expect(aboveBoundary.baseDutyAmount).toBe(16.2);
      expect(aboveBoundary.importVatAmount).toBe(30.24);
      expect(aboveBoundary.totalTaxesAndDuties).toBe(46.44);
    });

    it("applies matching UK preferential rate and logs MFN fallback for non-covered agreements", () => {
      const pref = calculateFreightLandedCost(store, {
        originIso2: "DE",
        destination: "GB",
        code: "6109100010",
        customsValue: 500,
        freightCost: 50,
        insuranceCost: 0,
        currency: "GBP",
        incoterm: "FOB",
        tradeAgreementCode: "EU",
        transportMode: "ROAD",
      });

      expect(pref.baseDutyAmount).toBe(0);
      expect(pref.importVatAmount).toBe(110);
      expect(pref.appliedRules.some((r) => r.includes("EU"))).toBe(true);

      const fallback = calculateFreightLandedCost(store, {
        originIso2: "BR",
        destination: "GB",
        code: "6109100010",
        customsValue: 500,
        freightCost: 50,
        insuranceCost: 0,
        currency: "GBP",
        incoterm: "FOB",
        tradeAgreementCode: "MERCOSUR",
        transportMode: "OCEAN",
      });

      expect(fallback.baseDutyAmount).toBe(66);
      expect(fallback.importVatAmount).toBe(123.2);
      expect(
        fallback.appliedRules.some(
          (r) => r.includes("MERCOSUR") && r.toLowerCase().includes("mfn")
        )
      ).toBe(true);
    });
  });

  describe("freight_landed_cost — US imports", () => {
    it("stacks Section 301 and Section 232 for CN origin without double-counting Section 232", () => {
      const cnResult = calculateFreightLandedCost(store, {
        originIso2: "CN",
        destination: "US",
        code: "7606.12.30.30",
        customsValue: 10000,
        freightCost: 500,
        insuranceCost: 100,
        currency: "USD",
        incoterm: "FOB",
        transportMode: "OCEAN",
      });

      expect(cnResult.customsValuationBase).toBe(10000);
      expect(cnResult.baseDutyAmount).toBe(300);
      expect(cnResult.remedySurchargeAmount).toBe(3500);
      expect(cnResult.mpfAmount).toBe(34.64);
      expect(cnResult.hmfAmount).toBe(12.5);
      expect(cnResult.importVatAmount).toBe(0);
      expect(cnResult.totalTaxesAndDuties).toBe(3847.14);
      expect(cnResult.totalLandedCost).toBe(14447.14);
      expect(cnResult.deMinimisApplied).toBe(false);
    });

    it("applies only Section 232 (no Section 301) for GB origin on 7606.12.30.30", () => {
      const gbResult = calculateFreightLandedCost(store, {
        originIso2: "GB",
        destination: "US",
        code: "7606.12.30.30",
        customsValue: 10000,
        freightCost: 500,
        insuranceCost: 100,
        currency: "USD",
        incoterm: "FOB",
        transportMode: "AIR",
      });

      expect(gbResult.baseDutyAmount).toBe(300);
      expect(gbResult.remedySurchargeAmount).toBe(1000);
      expect(gbResult.mpfAmount).toBe(34.64);
      expect(gbResult.hmfAmount).toBe(0);
      expect(gbResult.totalTaxesAndDuties).toBe(1334.64);
    });

    it("clamps US MPF to min $32.71 / max $634.62, waives <= $2500 and USMCA", () => {
      const informal = calculateFreightLandedCost(store, {
        originIso2: "GB",
        destination: "US",
        code: "3209.10.00.00",
        customsValue: 2500,
        freightCost: 100,
        insuranceCost: 0,
        currency: "USD",
        incoterm: "FOB",
        transportMode: "AIR",
      });
      expect(informal.mpfAmount).toBe(0);

      const minClamped = calculateFreightLandedCost(store, {
        originIso2: "GB",
        destination: "US",
        code: "3209.10.00.00",
        customsValue: 3000,
        freightCost: 100,
        insuranceCost: 0,
        currency: "USD",
        incoterm: "FOB",
        transportMode: "AIR",
      });
      expect(minClamped.mpfAmount).toBe(32.71);

      const maxClamped = calculateFreightLandedCost(store, {
        originIso2: "GB",
        destination: "US",
        code: "3209.10.00.00",
        customsValue: 250000,
        freightCost: 2000,
        insuranceCost: 500,
        currency: "USD",
        incoterm: "FOB",
        transportMode: "AIR",
      });
      expect(maxClamped.mpfAmount).toBe(634.62);

      const usmca = calculateFreightLandedCost(store, {
        originIso2: "MX",
        destination: "US",
        code: "3209.10.00.00",
        customsValue: 10000,
        freightCost: 400,
        insuranceCost: 50,
        currency: "USD",
        incoterm: "FOB",
        tradeAgreementCode: "USMCA",
        transportMode: "ROAD",
      });
      expect(usmca.baseDutyAmount).toBe(0);
      expect(usmca.mpfAmount).toBe(0);
      expect(usmca.hmfAmount).toBe(0);
      expect(usmca.totalTaxesAndDuties).toBe(0);
    });

    it("applies US HMF strictly for OCEAN transport mode and zero for AIR/COURIER/ROAD", () => {
      const baseInput = {
        originIso2: "GB",
        destination: "US" as const,
        code: "8517.13.00.00",
        customsValue: 10000,
        freightCost: 0,
        insuranceCost: 0,
        currency: "USD" as const,
        incoterm: "FOB" as const,
      };

      expect(
        calculateFreightLandedCost(store, { ...baseInput, transportMode: "OCEAN" }).hmfAmount
      ).toBe(12.5);
      expect(
        calculateFreightLandedCost(store, { ...baseInput, transportMode: "AIR" }).hmfAmount
      ).toBe(0);
      expect(
        calculateFreightLandedCost(store, { ...baseInput, transportMode: "COURIER" }).hmfAmount
      ).toBe(0);
      expect(
        calculateFreightLandedCost(store, { ...baseInput, transportMode: "ROAD" }).hmfAmount
      ).toBe(0);
    });

    it("fails fast on unknown commodity code or mismatched destination currency", () => {
      expect(() =>
        calculateFreightLandedCost(store, {
          originIso2: "CN",
          destination: "US",
          code: "9999.99.99.99",
          customsValue: 1000,
          freightCost: 100,
          insuranceCost: 0,
          currency: "USD",
          incoterm: "FOB",
          transportMode: "OCEAN",
        })
      ).toThrow(SnapshotMissError);

      expect(() =>
        calculateFreightLandedCost(store, {
          originIso2: "US",
          destination: "GB",
          code: "3209100000",
          customsValue: 1000,
          freightCost: 100,
          insuranceCost: 0,
          currency: "USD",
          incoterm: "FOB",
          transportMode: "OCEAN",
        })
      ).toThrow(CurrencyMismatchError);
    });
  });

  describe("registerTariffPack", () => {
    it("registers tariff_lookup ($0.03) and freight_landed_cost ($0.07) under packId tariff", async () => {
      const registry = new DeterministicToolRegistry();
      registerTariffPack(registry, store);

      expect(registry.listNames()).toEqual([
        "freight_landed_cost",
        "freight_landed_cost_batch",
        "tariff_lookup",
        "tariff_lookup_batch",
      ]);
      expect(registry.getPriceUsd("tariff_lookup")).toBe(0.03);
      expect(registry.getPriceUsd("freight_landed_cost")).toBe(0.07);
      expect(registry.getPriceUsd("tariff_lookup_batch")).toBe(0.75);
      expect(registry.getPriceUsd("freight_landed_cost_batch")).toBe(1);

      const descriptors = registry.listTools();
      expect(descriptors.every((d) => d.packId === "tariff")).toBe(true);

      const lookupOut = await registry.invoke("tariff_lookup", {
        jurisdiction: "GB",
        code: "8517130000",
      });
      expect((lookupOut as { normalizedCode: string }).normalizedCode).toBe("8517130000");

      const landedOut = await registry.invoke("freight_landed_cost", {
        originIso2: "CN",
        destination: "US",
        code: "6109.10.00.12",
        customsValue: 1000,
        freightCost: 100,
        insuranceCost: 20,
        currency: "USD",
        incoterm: "FOB",
        transportMode: "AIR",
      });
      expect((landedOut as { baseDutyAmount: number }).baseDutyAmount).toBe(165);
      expect((landedOut as { remedySurchargeAmount: number }).remedySurchargeAmount).toBe(75);
    });
  });

  describe("schema validation and integer minor-unit precision", () => {
    it("produces outputs conforming strictly to Zod output schemas and avoids floating-point drift", () => {
      const lookupOut = lookupTariff(store, { jurisdiction: "US", code: "3209.10.00.00" });
      expect(() => TariffLookupOutputSchema.parse(lookupOut)).not.toThrow();

      const landedOut = calculateFreightLandedCost(store, {
        originIso2: "DE",
        destination: "US",
        code: "3209.10.00.00",
        customsValue: 19.99,
        freightCost: 5.55,
        insuranceCost: 0.45,
        currency: "USD",
        incoterm: "EXW",
        tradeAgreementCode: "UNKNOWNFTA",
        transportMode: "COURIER",
      });
      expect(() => FreightLandedCostOutputSchema.parse(landedOut)).not.toThrow();
      expect(landedOut.baseDutyAmount).toBe(1.02);
      expect(landedOut.totalLandedCost).toBe(27.01);
      expect(
        landedOut.appliedRules.some(
          (r) => r.includes("UNKNOWNFTA") && r.includes("US_GENERAL_MFN_FALLBACK")
        )
      ).toBe(true);
    });

    it("rejects malformed codes, unknown fields, and non-positive customsValue via strict Zod schemas", () => {
      expect(() =>
        TariffLookupInputSchema.parse({ jurisdiction: "GB", code: "abc", extra: true })
      ).toThrow();
      expect(() =>
        FreightLandedCostInputSchema.parse({
          originIso2: "gb",
          destination: "GB",
          code: "3209100000",
          customsValue: 0,
          freightCost: 0,
          insuranceCost: 0,
          currency: "GBP",
          incoterm: "FOB",
          transportMode: "AIR",
        })
      ).toThrow();
    });
  });

  describe("bulk tariff & landed-cost tools (Stripe MPP native)", () => {
    it("executes tariff_lookup_batch for up to 25 mixed GB/US codes with partial-miss reporting and bounded schema", async () => {
      const registry = new DeterministicToolRegistry();
      registerTariffPack(registry, store);
      const tool = registry.getTool("tariff_lookup_batch");
      expect(tool.priceUsd).toBe(0.75);
      expect(tool.packId).toBe("tariff");

      const batchOut = TariffLookupBatchOutputSchema.parse(
        lookupTariffBatch(store, {
          items: [
            { jurisdiction: "GB", code: "3209100000" },
            { jurisdiction: "US", code: "7606.12.30.30" },
            { jurisdiction: "GB", code: "3209100000" },
            { jurisdiction: "GB", code: "9999999999" },
          ],
        })
      );

      expect(batchOut.totalRequested).toBe(4);
      expect(batchOut.foundCount).toBe(3);
      expect(batchOut.notFoundCount).toBe(1);
      expect(batchOut.results[0]).toMatchObject({ ok: true, index: 0, jurisdiction: "GB" });
      expect(batchOut.results[1]).toMatchObject({ ok: true, index: 1, jurisdiction: "US" });
      expect(batchOut.results[2]).toMatchObject({ ok: true, index: 2, jurisdiction: "GB" });
      expect(batchOut.results[3]).toMatchObject({ ok: false, index: 3, jurisdiction: "GB" });

      expect(() => TariffLookupBatchInputSchema.parse({ items: [] })).toThrow();
      const tooMany = Array.from({ length: 26 }, () => ({ jurisdiction: "GB" as const, code: "3209100000" }));
      expect(() => TariffLookupBatchInputSchema.parse({ items: tooMany })).toThrow();
    });

    it("executes freight_landed_cost_batch for up to 20 shipments with per-row error isolation and bounded schema", async () => {
      const registry = new DeterministicToolRegistry();
      registerTariffPack(registry, store);
      const tool = registry.getTool("freight_landed_cost_batch");
      expect(tool.priceUsd).toBe(1);
      expect(tool.packId).toBe("tariff");

      const batchOut = FreightLandedCostBatchOutputSchema.parse(
        calculateFreightLandedCostBatch(store, {
          items: [
            {
              originIso2: "GB",
              destination: "US",
              code: "7606.12.30.30",
              customsValue: 10000,
              freightCost: 500,
              insuranceCost: 100,
              currency: "USD",
              incoterm: "FOB",
              transportMode: "AIR",
            },
            {
              originIso2: "DE",
              destination: "GB",
              code: "3209100000",
              customsValue: 1000,
              freightCost: 50,
              insuranceCost: 0,
              currency: "USD",
              incoterm: "FOB",
              transportMode: "ROAD",
            },
            {
              originIso2: "GB",
              destination: "US",
              code: "9999.99.99.99",
              customsValue: 1000,
              freightCost: 0,
              insuranceCost: 0,
              currency: "USD",
              incoterm: "FOB",
              transportMode: "AIR",
            },
          ],
        })
      );

      expect(batchOut.totalRequested).toBe(3);
      expect(batchOut.succeededCount).toBe(1);
      expect(batchOut.failedCount).toBe(2);
      expect(batchOut.results[0]).toMatchObject({ ok: true, index: 0 });
      if (batchOut.results[0]?.ok) {
        expect(batchOut.results[0].data.totalTaxesAndDuties).toBe(1334.64);
      }
      expect(batchOut.results[1]).toMatchObject({ ok: false, index: 1 });
      expect(batchOut.results[2]).toMatchObject({ ok: false, index: 2 });

      expect(() => FreightLandedCostBatchInputSchema.parse({ items: [] })).toThrow();
      const tooMany = Array.from({ length: 21 }, () => ({
        originIso2: "GB",
        destination: "US" as const,
        code: "7606.12.30.30",
        customsValue: 100,
        freightCost: 0,
        insuranceCost: 0,
        currency: "USD" as const,
        incoterm: "FOB" as const,
        transportMode: "AIR" as const,
      }));
      expect(() => FreightLandedCostBatchInputSchema.parse({ items: tooMany })).toThrow();
    });
  });
});
