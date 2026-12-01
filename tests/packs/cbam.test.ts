import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CbamBatchCheckInputSchema,
  CbamBatchCheckOutputSchema,
  CbamEmissionsEstimateInputSchema,
  CbamEmissionsEstimateOutputSchema,
  CbamScopeCheckInputSchema,
  CbamScopeCheckOutputSchema,
  checkCbamBatch,
  checkCbamScope,
  estimateCbamEmissions,
  registerCbamPack,
} from "../../src/packs/cbam/index.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";
import { DeterministicToolRegistry } from "../../src/tools/registry.js";

function assertAllPropertiesDescribed(schema: Record<string, unknown>, path = "$"): void {
  const properties = schema["properties"];
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    for (const [key, propValue] of Object.entries(properties as Record<string, unknown>)) {
      const prop = propValue as Record<string, unknown>;
      expect(
        typeof prop["description"] === "string" && prop["description"].trim().length > 0,
        `Missing .describe(...) on ${path}.${key}`
      ).toBe(true);
      assertAllPropertiesDescribed(prop, `${path}.${key}`);
    }
  }
  const items = schema["items"];
  if (items && typeof items === "object" && !Array.isArray(items)) {
    assertAllPropertiesDescribed(items as Record<string, unknown>, `${path}[]`);
  }
}

describe("Pack 5 (cbam): EU & UK CBAM Compliance Pack", () => {
  let tmpDir: string;
  let store: ReadOnlySnapshotStore;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "paidmcp-cbam-test-"));
    const sqlitePath = join(tmpDir, "cbam_fixture.sqlite");
    const manifestPath = join(tmpDir, "cbam_fixture.manifest.json");
    execFileSync(
      "python",
      [
        "supervisor/snapshot_builder.py",
        "--mode",
        "fixture",
        "--output",
        sqlitePath,
        "--manifest",
        manifestPath,
      ],
      { stdio: "pipe" }
    );
    store = ReadOnlySnapshotStore.open(sqlitePath, manifestPath);
  });

  afterAll(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("cbam_scope_check", () => {
    it("identifies verified HMRC Oct 2026 UK & EU in-scope CN codes with exact default values and markups", () => {
      const cement = CbamScopeCheckOutputSchema.parse(
        checkCbamScope(store, { cnCode: "2523.10.00", regime: "BOTH" })
      );
      expect(cement.cnCode).toBe("25231000");
      expect(cement.inScopeUk).toBe(true);
      expect(cement.inScopeEu).toBe(true);
      expect(cement.sector).toBe("CEMENT");
      expect(cement.ukDefaultTco2ePerTonne).toBe(1.433);
      expect(cement.ukDefaultIncludesMarkupPct).toBe(10);
      expect(cement.ukRegistrationThresholdGbp).toBe(50000);
      expect(cement.euEmissionsScope).toBe("DIRECT_AND_INDIRECT");
      expect(cement.snapshotSha256).toBe(store.getMetadata().sqliteSha256);

      const fertiliser = CbamScopeCheckOutputSchema.parse(
        checkCbamScope(store, { cnCode: "2808 00 00", regime: "UK" })
      );
      expect(fertiliser.cnCode).toBe("28080000");
      expect(fertiliser.sector).toBe("FERTILISERS");
      expect(fertiliser.ukDefaultTco2ePerTonne).toBe(2.048);
      expect(fertiliser.ukDefaultIncludesMarkupPct).toBe(0);
      expect(fertiliser.euEmissionsScope).toBe("DIRECT_AND_INDIRECT");

      const hydrogen = CbamScopeCheckOutputSchema.parse(
        checkCbamScope(store, { cnCode: "2804100000", regime: "BOTH" })
      );
      expect(hydrogen.cnCode).toBe("28041000");
      expect(hydrogen.sector).toBe("HYDROGEN");
      expect(hydrogen.ukDefaultTco2ePerTonne).toBe(28.378);
      expect(hydrogen.euEmissionsScope).toBe("DIRECT_ONLY");

      const aluminium = CbamScopeCheckOutputSchema.parse(
        checkCbamScope(store, { cnCode: "76011010", regime: "UK" })
      );
      expect(aluminium.sector).toBe("ALUMINIUM");
      expect(aluminium.ukDefaultTco2ePerTonne).toBe(2.058);

      const ironOre = CbamScopeCheckOutputSchema.parse(
        checkCbamScope(store, { cnCode: "26011200", regime: "UK" })
      );
      expect(ironOre.sector).toBe("IRON_AND_STEEL");
      expect(ironOre.ukDefaultTco2ePerTonne).toBe(0.494);
    });

    it("identifies EU-only electricity CN 27160000 as out-of-scope for UK CBAM 2027 and in-scope for EU CBAM", () => {
      const electricity = CbamScopeCheckOutputSchema.parse(
        checkCbamScope(store, { cnCode: "2716.00.00", regime: "BOTH" })
      );
      expect(electricity.cnCode).toBe("27160000");
      expect(electricity.inScopeUk).toBe(false);
      expect(electricity.inScopeEu).toBe(true);
      expect(electricity.sector).toBe("ELECTRICITY");
      expect(electricity.ukDefaultTco2ePerTonne).toBeNull();
      expect(electricity.euEmissionsScope).toBe("DIRECT_AND_INDIRECT");
      expect(electricity.statutorySource).toContain("2023/956");
    });

    it("returns deterministic out-of-scope verdict for valid non-CBAM CN codes", () => {
      const phones = CbamScopeCheckOutputSchema.parse(
        checkCbamScope(store, { cnCode: "85171300", regime: "BOTH" })
      );
      expect(phones.cnCode).toBe("85171300");
      expect(phones.inScopeUk).toBe(false);
      expect(phones.inScopeEu).toBe(false);
      expect(phones.sector).toBeNull();
      expect(phones.ukDefaultTco2ePerTonne).toBeNull();
      expect(phones.ukRegistrationThresholdGbp).toBe(50000);
    });
  });

  describe("cbam_emissions_estimate", () => {
    it("computes UK default emissions, gross liability, origin relief capped at gross, and net liability", () => {
      const result = CbamEmissionsEstimateOutputSchema.parse(
        estimateCbamEmissions(store, {
          cnCode: "25231000",
          netMassTonnes: 100,
          regime: "UK",
          carbonPricePerTonne: 60,
          originCarbonPricePaidPerTonne: 15,
        })
      );
      expect(result.inScope).toBe(true);
      expect(result.emissionsBasis).toBe("UK_HMRC_DEFAULT");
      expect(result.emissionsFactorTco2ePerTonne).toBe(1.433);
      expect(result.totalEmbeddedTco2e).toBe(143.3);
      expect(result.grossLiability).toBe(8598);
      expect(result.originCarbonRelief).toBe(2149.5);
      expect(result.netEstimatedLiability).toBe(6448.5);

      const cappedRelief = CbamEmissionsEstimateOutputSchema.parse(
        estimateCbamEmissions(store, {
          cnCode: "25231000",
          netMassTonnes: 10,
          regime: "UK",
          carbonPricePerTonne: 50,
          originCarbonPricePaidPerTonne: 80,
        })
      );
      expect(cappedRelief.grossLiability).toBe(716.5);
      expect(cappedRelief.originCarbonRelief).toBe(716.5);
      expect(cappedRelief.netEstimatedLiability).toBe(0);
    });

    it("returns null financial liability with benchmark ETS pricing guidance when carbonPricePerTonne is omitted", () => {
      const result = CbamEmissionsEstimateOutputSchema.parse(
        estimateCbamEmissions(store, {
          cnCode: "76011010",
          netMassTonnes: 50,
          regime: "UK",
        })
      );
      expect(result.emissionsBasis).toBe("UK_HMRC_DEFAULT");
      expect(result.totalEmbeddedTco2e).toBe(102.9);
      expect(result.grossLiability).toBeNull();
      expect(result.originCarbonRelief).toBeNull();
      expect(result.netEstimatedLiability).toBeNull();
      expect(result.pricingNote.toLowerCase()).toContain("ets");
    });

    it("uses actualEmissionsTco2ePerTonne when supplied and NEVER fabricates EU defaults when actuals are absent", () => {
      const euActual = CbamEmissionsEstimateOutputSchema.parse(
        estimateCbamEmissions(store, {
          cnCode: "27160000",
          netMassTonnes: 20,
          regime: "EU",
          actualEmissionsTco2ePerTonne: 0.42,
          carbonPricePerTonne: 75,
        })
      );
      expect(euActual.inScope).toBe(true);
      expect(euActual.emissionsBasis).toBe("ACTUAL_VERIFIED");
      expect(euActual.totalEmbeddedTco2e).toBe(8.4);
      expect(euActual.netEstimatedLiability).toBe(630);

      const euNoActual = CbamEmissionsEstimateOutputSchema.parse(
        estimateCbamEmissions(store, {
          cnCode: "25231000",
          netMassTonnes: 20,
          regime: "EU",
          carbonPricePerTonne: 75,
        })
      );
      expect(euNoActual.inScope).toBe(true);
      expect(euNoActual.emissionsBasis).toBe("ACTUAL_DATA_REQUIRED");
      expect(euNoActual.totalEmbeddedTco2e).toBeNull();
      expect(euNoActual.netEstimatedLiability).toBeNull();

      const ukElectricity = CbamEmissionsEstimateOutputSchema.parse(
        estimateCbamEmissions(store, {
          cnCode: "27160000",
          netMassTonnes: 20,
          regime: "UK",
        })
      );
      expect(ukElectricity.inScope).toBe(false);
      expect(ukElectricity.emissionsBasis).toBe("OUT_OF_SCOPE");
      expect(ukElectricity.totalEmbeddedTco2e).toBeNull();
    });
  });

  describe("cbam_batch_check", () => {
    it("screens mixed in-scope and out-of-scope CN items and aggregates embedded tCO2e deterministically", () => {
      const out = CbamBatchCheckOutputSchema.parse(
        checkCbamBatch(store, {
          regime: "BOTH",
          items: [
            { cnCode: "25231000", netMassTonnes: 10, carbonPricePerTonne: 50 },
            { cnCode: "76011010", netMassTonnes: 5 },
            { cnCode: "85171300", netMassTonnes: 100 },
          ],
        })
      );

      expect(out.totalRequested).toBe(3);
      expect(out.inScopeCount).toBe(2);
      expect(out.outOfScopeCount).toBe(1);
      expect(out.totalEmbeddedTco2e).toBe(24.62);
      expect(out.results[0]?.netEstimatedLiability).toBe(716.5);
      expect(out.results[1]?.netEstimatedLiability).toBeNull();
      expect(out.results[2]?.inScopeForRequestedRegime).toBe(false);
    });

    it("enforces min 1 / max 25 items and strict schema validation", () => {
      expect(() => CbamBatchCheckInputSchema.parse({ items: [] })).toThrow();
      const tooMany = Array.from({ length: 26 }, () => ({ cnCode: "25231000" }));
      expect(() => CbamBatchCheckInputSchema.parse({ items: tooMany })).toThrow();
      expect(() => CbamScopeCheckInputSchema.parse({ cnCode: "1234", regime: "UK" })).toThrow();
      expect(() =>
        CbamEmissionsEstimateInputSchema.parse({ cnCode: "25231000", netMassTonnes: 0 })
      ).toThrow();
    });
  });

  describe("registerCbamPack & schema description contract", () => {
    it("registers all 3 CBAM tools with exact prices, packId 'cbam', and recursive .describe() on all inputs", async () => {
      const registry = new DeterministicToolRegistry();
      registerCbamPack(registry, store);

      expect(registry.listNames()).toEqual([
        "cbam_batch_check",
        "cbam_emissions_estimate",
        "cbam_scope_check",
      ]);
      expect(registry.getPriceUsd("cbam_scope_check")).toBe(0.05);
      expect(registry.getPriceUsd("cbam_emissions_estimate")).toBe(0.07);
      expect(registry.getPriceUsd("cbam_batch_check")).toBe(0.75);

      for (const tool of registry.listTools()) {
        expect(tool.packId).toBe("cbam");
        const jsonSchema = z.toJSONSchema(tool.inputSchema, {
          target: "draft-7",
        }) as Record<string, unknown>;
        assertAllPropertiesDescribed(jsonSchema, tool.name);
      }

      const invoked = await registry.invoke("cbam_scope_check", { cnCode: "25070080" });
      expect((invoked as { ukDefaultTco2ePerTonne: number }).ukDefaultTco2ePerTonne).toBe(0.24);
    });
  });
});
