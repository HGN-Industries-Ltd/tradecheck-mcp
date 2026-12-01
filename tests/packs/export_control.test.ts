import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ExportControlBatchScreenInputSchema,
  ExportControlBatchScreenOutputSchema,
  ExportControlLookupInputSchema,
  ExportControlLookupOutputSchema,
  ExportControlScreenInputSchema,
  ExportControlScreenOutputSchema,
  lookupExportControl,
  registerExportControlPack,
  screenExportControl,
  screenExportControlBatch,
} from "../../src/packs/export_control/index.js";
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

describe("Pack 7 (export_control): UK Strategic Export Control / Dual-Use Pack", () => {
  let tmpDir: string;
  let store: ReadOnlySnapshotStore;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "paidmcp-export-control-test-"));
    const sqlitePath = join(tmpDir, "ec_fixture.sqlite");
    const manifestPath = join(tmpDir, "ec_fixture.manifest.json");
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

  describe("export_control_lookup", () => {
    it("looks up exact dual-use and UK Military List codes with decoded category and group names", () => {
      const crypto = ExportControlLookupOutputSchema.parse(
        lookupExportControl(store, { controlCode: "5a002", limit: 10 })
      );
      expect(crypto.totalMatched).toBe(1);
      expect(crypto.entries[0]?.controlCode).toBe("5A002");
      expect(crypto.entries[0]?.category).toBe(5);
      expect(crypto.entries[0]?.categoryName).toContain("Information Security");
      expect(crypto.entries[0]?.groupCode).toBe("A");
      expect(crypto.entries[0]?.groupName).toContain("Systems");
      expect(crypto.entries[0]?.regimeList).toBe("DUAL_USE_ANNEX_I");

      const military = ExportControlLookupOutputSchema.parse(
        lookupExportControl(store, { controlCode: "ML10", limit: 10 })
      );
      expect(military.totalMatched).toBe(1);
      expect(military.entries[0]?.category).toBe(99);
      expect(military.entries[0]?.groupCode).toBe("ML");
      expect(military.entries[0]?.regimeList).toBe("UK_MILITARY_LIST");
    });

    it("supports searching by category (all 0-9 + 99) and keyword", () => {
      for (const cat of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 99]) {
        const res = ExportControlLookupOutputSchema.parse(
          lookupExportControl(store, { category: cat, limit: 20 })
        );
        expect(res.totalMatched, `Category ${cat} should have at least one entry`).toBeGreaterThan(0);
      }

      const radar = ExportControlLookupOutputSchema.parse(
        lookupExportControl(store, { keyword: "radar", limit: 10 })
      );
      expect(radar.entries.some((e) => e.controlCode === "6A008")).toBe(true);
    });

    it("enforces refine requiring at least one of controlCode, category, or keyword", () => {
      expect(() => ExportControlLookupInputSchema.parse({})).toThrow();
    });
  });

  describe("export_control_screen", () => {
    it("returns PROHIBITED_EMBARGO for Russia/Belarus dual-use exports, OFAC embargoes, and UK arms-embargoed military items", () => {
      const ruChip = ExportControlScreenOutputSchema.parse(
        screenExportControl(store, { destinationIso2: "RU", cnCode: "8542.31.00" })
      );
      expect(ruChip.determination).toBe("PROHIBITED_EMBARGO");
      expect(ruChip.destinationRisk.russiaBelarusDualUseBan).toBe(true);
      expect(ruChip.matchedEntries.some((m) => m.controlCode === "3A001")).toBe(true);
      expect(ruChip.legalNotice).toContain("2021/821");

      const cnMilitary = ExportControlScreenOutputSchema.parse(
        screenExportControl(store, { destinationIso2: "CN", controlCode: "ML1" })
      );
      expect(cnMilitary.determination).toBe("PROHIBITED_EMBARGO");
      expect(cnMilitary.destinationRisk.ukArmsEmbargo).toBe(true);

      const irLaser = ExportControlScreenOutputSchema.parse(
        screenExportControl(store, { destinationIso2: "IR", cnCode: "90132000" })
      );
      expect(irLaser.determination).toBe("PROHIBITED_EMBARGO");
      expect(irLaser.destinationRisk.ofacComprehensiveEmbargo).toBe(true);
    });

    it("distinguishes LICENCE_REQUIRED_LIKELY, TECHNICAL_ASSESSMENT_REQUIRED, and NO_INDICATIVE_TRIGGER", () => {
      const exactDualUseToUs = ExportControlScreenOutputSchema.parse(
        screenExportControl(store, { destinationIso2: "US", controlCode: "3B001" })
      );
      expect(exactDualUseToUs.determination).toBe("LICENCE_REQUIRED_LIKELY");
      expect(exactDualUseToUs.matchedEntries[0]?.matchBasis).toBe("EXACT_CONTROL_CODE");

      const indicativeCnToDe = ExportControlScreenOutputSchema.parse(
        screenExportControl(store, { destinationIso2: "DE", cnCode: "85261000" })
      );
      expect(indicativeCnToDe.determination).toBe("TECHNICAL_ASSESSMENT_REQUIRED");
      expect(indicativeCnToDe.matchedEntries.map((m) => m.controlCode).sort()).toEqual([
        "6A008",
        "7A003",
      ]);

      const cottonShirtToDe = ExportControlScreenOutputSchema.parse(
        screenExportControl(store, { destinationIso2: "DE", cnCode: "61091000" })
      );
      expect(cottonShirtToDe.determination).toBe("NO_INDICATIVE_TRIGGER");
      expect(cottonShirtToDe.matchedEntries).toEqual([]);
    });

    it("enforces refine requiring cnCode or controlCode", () => {
      expect(() => ExportControlScreenInputSchema.parse({ destinationIso2: "DE" })).toThrow();
    });
  });

  describe("export_control_batch_screen", () => {
    it("screens up to 25 items and summarizes determinations accurately", () => {
      const batch = ExportControlBatchScreenOutputSchema.parse(
        screenExportControlBatch(store, {
          items: [
            { destinationIso2: "RU", cnCode: "85423100" },
            { destinationIso2: "US", controlCode: "5A002" },
            { destinationIso2: "DE", cnCode: "88062200" },
            { destinationIso2: "GB", cnCode: "61091000" },
          ],
        })
      );

      expect(batch.totalRequested).toBe(4);
      expect(batch.summaryByDetermination).toEqual({
        PROHIBITED_EMBARGO: 1,
        LICENCE_REQUIRED_LIKELY: 1,
        TECHNICAL_ASSESSMENT_REQUIRED: 1,
        NO_INDICATIVE_TRIGGER: 1,
      });
      expect(batch.results).toHaveLength(4);

      expect(() => ExportControlBatchScreenInputSchema.parse({ items: [] })).toThrow();
      const tooMany = Array.from({ length: 26 }, () => ({
        destinationIso2: "DE",
        cnCode: "85423100",
      }));
      expect(() => ExportControlBatchScreenInputSchema.parse({ items: tooMany })).toThrow();
    });
  });

  describe("registerExportControlPack & schema description contract", () => {
    it("registers all 3 export control tools with exact prices, packId 'export_control', and recursive .describe()", async () => {
      const registry = new DeterministicToolRegistry();
      registerExportControlPack(registry, store);

      expect(registry.listNames()).toEqual([
        "export_control_batch_screen",
        "export_control_lookup",
        "export_control_screen",
      ]);
      expect(registry.getPriceUsd("export_control_lookup")).toBe(0.05);
      expect(registry.getPriceUsd("export_control_screen")).toBe(0.07);
      expect(registry.getPriceUsd("export_control_batch_screen")).toBe(0.75);

      for (const tool of registry.listTools()) {
        expect(tool.packId).toBe("export_control");
        const jsonSchema = z.toJSONSchema(tool.inputSchema, {
          target: "draft-7",
        }) as Record<string, unknown>;
        assertAllPropertiesDescribed(jsonSchema, tool.name);
      }

      const invoked = await registry.invoke("export_control_lookup", { controlCode: "9A012" });
      expect((invoked as { totalMatched: number }).totalMatched).toBe(1);
    });
  });
});
