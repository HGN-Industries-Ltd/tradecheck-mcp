import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AmlCorridorScreenInputSchema,
  AmlCorridorScreenOutputSchema,
  AmlCountryRiskBatchInputSchema,
  AmlCountryRiskBatchOutputSchema,
  AmlCountryRiskInputSchema,
  AmlCountryRiskOutputSchema,
  assessAmlCountryRisk,
  assessAmlCountryRiskBatch,
  registerAmlPack,
  screenAmlCorridor,
} from "../../src/packs/aml/index.js";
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

describe("Pack 6 (aml): Cross-Border AML & Country Risk Pack", () => {
  let tmpDir: string;
  let store: ReadOnlySnapshotStore;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "paidmcp-aml-test-"));
    const sqlitePath = join(tmpDir, "aml_fixture.sqlite");
    const manifestPath = join(tmpDir, "aml_fixture.manifest.json");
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

  describe("aml_country_risk", () => {
    it("classifies FATF Black List, OFAC comprehensive embargoes, and RU/BY arms embargoes as PROHIBITED", () => {
      for (const iso2 of ["KP", "IR", "MM", "SY", "CU", "RU", "BY"]) {
        const res = AmlCountryRiskOutputSchema.parse(
          assessAmlCountryRisk(store, { countryIso2: iso2 })
        );
        expect(res.riskTier, `Expected ${iso2} to be PROHIBITED`).toBe("PROHIBITED");
        expect(res.listedOnAnySchedule).toBe(true);
        expect(res.statutorySources.length).toBeGreaterThan(0);
      }

      const iran = assessAmlCountryRisk(store, { countryIso2: "ir" });
      expect(iran.countryIso2).toBe("IR");
      expect(iran.fatfStatus).toBe("BLACK_LIST");
      expect(iran.ukMlrHighRisk).toBe(true);
      expect(iran.ukMlrEddRequired).toBe(true);
      expect(iran.ofacComprehensiveEmbargo).toBe(true);
      expect(iran.ukArmsEmbargo).toBe(true);
      expect(iran.euRestrictiveMeasures).toBe(true);

      const russia = assessAmlCountryRisk(store, { countryIso2: "RU" });
      expect(russia.euTaxStatus).toBe("ANNEX_I_BLACKLIST");
      expect(russia.ukArmsEmbargo).toBe(true);
      expect(russia.euRestrictiveMeasures).toBe(true);
      expect(russia.riskTier).toBe("PROHIBITED");
    });

    it("classifies FATF Grey List + UK MLR HRTC, EU Tax Annex I, and UK arms embargo states as HIGH", () => {
      const bvi = AmlCountryRiskOutputSchema.parse(
        assessAmlCountryRisk(store, { countryIso2: "VG" })
      );
      expect(bvi.fatfStatus).toBe("GREY_LIST");
      expect(bvi.ukMlrHighRisk).toBe(true);
      expect(bvi.ukMlrEddRequired).toBe(true);
      expect(bvi.euTaxStatus).toBe("ANNEX_II_GREYLIST");
      expect(bvi.riskTier).toBe("HIGH");

      const anguilla = AmlCountryRiskOutputSchema.parse(
        assessAmlCountryRisk(store, { countryIso2: "AI" })
      );
      expect(anguilla.euTaxStatus).toBe("ANNEX_I_BLACKLIST");
      expect(anguilla.riskTier).toBe("HIGH");

      const china = AmlCountryRiskOutputSchema.parse(
        assessAmlCountryRisk(store, { countryIso2: "CN" })
      );
      expect(china.ukArmsEmbargo).toBe(true);
      expect(china.euRestrictiveMeasures).toBe(true);
      expect(china.ukMlrEddRequired).toBe(false);
      expect(china.riskTier).toBe("HIGH");
    });

    it("classifies EU Tax Annex II-only countries as ELEVATED and clean/unlisted ISO-2 codes as STANDARD", () => {
      const panama = AmlCountryRiskOutputSchema.parse(
        assessAmlCountryRisk(store, { countryIso2: "PA" })
      );
      expect(panama.euTaxStatus).toBe("ANNEX_II_GREYLIST");
      expect(panama.fatfStatus).toBe("NONE");
      expect(panama.riskTier).toBe("ELEVATED");
      expect(panama.listedOnAnySchedule).toBe(true);

      const uk = AmlCountryRiskOutputSchema.parse(
        assessAmlCountryRisk(store, { countryIso2: "GB" })
      );
      expect(uk.riskTier).toBe("STANDARD");
      expect(uk.listedOnAnySchedule).toBe(false);
      expect(uk.ukMlrEddRequired).toBe(false);
      expect(uk.countryName).toBe("United Kingdom");

      const unlisted = AmlCountryRiskOutputSchema.parse(
        assessAmlCountryRisk(store, { countryIso2: "ES" })
      );
      expect(unlisted.riskTier).toBe("STANDARD");
      expect(unlisted.listedOnAnySchedule).toBe(false);
      expect(unlisted.countryName).toBeNull();
    });
  });

  describe("aml_corridor_screen", () => {
    it("computes highest corridor risk tier, EDD requirement, embargo block, and deduplicated per-leg breakdown", () => {
      const corridor = AmlCorridorScreenOutputSchema.parse(
        screenAmlCorridor(store, {
          originIso2: "GB",
          destinationIso2: "DE",
          intermediaryIso2: ["PA", "VG", "IR", "VG"],
        })
      );

      expect(corridor.highestRiskTier).toBe("PROHIBITED");
      expect(corridor.corridorEddRequired).toBe(true);
      expect(corridor.blockedByEmbargo).toBe(true);
      expect(corridor.flaggedJurisdictions).toEqual(["PA", "VG", "IR"]);
      expect(corridor.legs.map((l) => l.countryIso2)).toEqual(["GB", "PA", "VG", "IR", "DE"]);

      const cleanCorridor = AmlCorridorScreenOutputSchema.parse(
        screenAmlCorridor(store, {
          originIso2: "GB",
          destinationIso2: "US",
          intermediaryIso2: ["IE"],
        })
      );
      expect(cleanCorridor.highestRiskTier).toBe("STANDARD");
      expect(cleanCorridor.corridorEddRequired).toBe(false);
      expect(cleanCorridor.blockedByEmbargo).toBe(false);
      expect(cleanCorridor.flaggedJurisdictions).toEqual([]);
    });

    it("rejects more than 5 intermediaries or invalid ISO-2 codes", () => {
      expect(() =>
        AmlCorridorScreenInputSchema.parse({
          originIso2: "GB",
          destinationIso2: "US",
          intermediaryIso2: ["DE", "FR", "NL", "IE", "CH", "CA"],
        })
      ).toThrow();
      expect(() => AmlCountryRiskInputSchema.parse({ countryIso2: "GBR" })).toThrow();
    });
  });

  describe("aml_country_risk_batch", () => {
    it("evaluates up to 25 jurisdictions and tallies counts by risk tier", () => {
      const batch = AmlCountryRiskBatchOutputSchema.parse(
        assessAmlCountryRiskBatch(store, {
          countries: ["KP", "KE", "PA", "GB", "ES"],
        })
      );

      expect(batch.totalRequested).toBe(5);
      expect(batch.summaryByRiskTier).toEqual({
        PROHIBITED: 1,
        HIGH: 1,
        ELEVATED: 1,
        STANDARD: 2,
      });
      expect(batch.eddRequiredCount).toBe(2);
      expect(batch.results).toHaveLength(5);

      expect(() => AmlCountryRiskBatchInputSchema.parse({ countries: [] })).toThrow();
      const tooMany = Array.from({ length: 26 }, () => "GB");
      expect(() => AmlCountryRiskBatchInputSchema.parse({ countries: tooMany })).toThrow();
    });
  });

  describe("registerAmlPack & schema description contract", () => {
    it("registers all 3 AML tools with exact prices, packId 'aml', and recursive .describe() on all inputs", async () => {
      const registry = new DeterministicToolRegistry();
      registerAmlPack(registry, store);

      expect(registry.listNames()).toEqual([
        "aml_corridor_screen",
        "aml_country_risk",
        "aml_country_risk_batch",
      ]);
      expect(registry.getPriceUsd("aml_country_risk")).toBe(0.04);
      expect(registry.getPriceUsd("aml_corridor_screen")).toBe(0.06);
      expect(registry.getPriceUsd("aml_country_risk_batch")).toBe(0.75);

      for (const tool of registry.listTools()) {
        expect(tool.packId).toBe("aml");
        const jsonSchema = z.toJSONSchema(tool.inputSchema, {
          target: "draft-7",
        }) as Record<string, unknown>;
        assertAllPropertiesDescribed(jsonSchema, tool.name);
      }

      const invoked = await registry.invoke("aml_country_risk", { countryIso2: "YE" });
      expect((invoked as { fatfStatus: string }).fatfStatus).toBe("GREY_LIST");
    });
  });
});
