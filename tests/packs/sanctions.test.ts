import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import {
  SanctionsScreenBatchInputSchema,
  SanctionsScreenBatchOutputSchema,
  SanctionsScreenOutputSchema,
  UkEntityComplianceOutputSchema,
} from "../../src/packs/sanctions/schemas.js";
import {
  jaroWinklerSimilarity,
  levenshteinSimilarity,
  normalizeEntityText,
  prepareCandidate,
  prepareQuery,
  scoreEntityName,
  scorePreparedEntityName,
  sortNormalizedTokens,
} from "../../src/packs/sanctions/matcher.js";
import { registerSanctionsPack } from "../../src/packs/sanctions/index.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";
import { DeterministicToolRegistry } from "../../src/tools/registry.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("Sanctions deterministic matcher", () => {
  it("folds Unicode NFKD diacritics, strips punctuation, and normalizes whitespace", () => {
    expect(normalizeEntityText("  Bánco Nacionál de Cúba!  ")).toBe("banco nacional de cuba");
    expect(normalizeEntityText("VTB Bank (Public Joint-Stock Company)")).toBe(
      "vtb bank public joint stock company"
    );
    expect(normalizeEntityText("PAO, Sbérbank---")).toBe("pao sberbank");
  });

  it("computes deterministic Levenshtein and Jaro-Winkler similarities", () => {
    expect(levenshteinSimilarity("sberbank", "sberbank")).toBe(1);
    expect(levenshteinSimilarity("abc", "")).toBe(0);
    expect(jaroWinklerSimilarity("sberbank", "sberbank")).toBe(1);
    expect(jaroWinklerSimilarity("kim chol sun", "kim chol sam")).toBeGreaterThan(0.9);
    expect(jaroWinklerSimilarity("tesco plc", "sberbank of russia")).toBeLessThan(0.6);
  });

  it("scores exact matches as 1 and token-swapped diacritic matches above 0.95", () => {
    const exact = scoreEntityName(
      normalizeEntityText("Sberbank of Russia"),
      normalizeEntityText("Sberbank of Russia")
    );
    expect(exact).toEqual({ exact: true, score: 1 });

    const swapped = scoreEntityName(
      normalizeEntityText("PAO Sbérbank"),
      normalizeEntityText("Sberbank PAO")
    );
    expect(swapped.exact).toBe(false);
    expect(swapped.score).toBeGreaterThanOrEqual(0.95);
    expect(swapped.score).toBeLessThan(1);

    const moderate = scoreEntityName(
      normalizeEntityText("Kim Chol Sun"),
      normalizeEntityText("Kim Chol Sam")
    );
    expect(moderate.exact).toBe(false);
    expect(moderate.score).toBeGreaterThanOrEqual(0.85);
    expect(moderate.score).toBeLessThan(0.95);
  });
});

describe("Pack 3 (sanctions): UK FCDO, US OFAC SDN & UK Companies House cross-check", () => {
  let store: ReadOnlySnapshotStore;
  let registry: DeterministicToolRegistry;

  beforeAll(() => {
    store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    registry = new DeterministicToolRegistry();
    registerSanctionsPack(registry, store);
  });

  afterAll(() => {
    store.close();
  });

  it("registers sanctions_screen_entity ($0.03) and uk_entity_compliance_check ($0.07) under packId 'sanctions'", () => {
    expect(registry.listNames()).toEqual([
      "sanctions_screen_batch",
      "sanctions_screen_entity",
      "uk_entity_compliance_check",
    ]);
    expect(registry.getPriceUsd("sanctions_screen_entity")).toBe(0.03);
    expect(registry.getPriceUsd("sanctions_screen_batch")).toBe(0.75);
    expect(registry.getPriceUsd("uk_entity_compliance_check")).toBe(0.07);
    expect(registry.getTool("sanctions_screen_entity").packId).toBe("sanctions");
    expect(registry.getTool("sanctions_screen_batch").packId).toBe("sanctions");
    expect(registry.getTool("uk_entity_compliance_check").packId).toBe("sanctions");
  });

  it("returns an exact UK FCDO hit with score 1 and matchBasis EXACT", async () => {
    const raw = await registry.invoke("sanctions_screen_entity", {
      queryName: "Sberbank of Russia",
    });
    const parsed = SanctionsScreenOutputSchema.parse(raw);

    expect(parsed.matched).toBe(true);
    expect(parsed.highestScore).toBe(1);
    expect(parsed.matches[0]).toMatchObject({
      source: "UK_FCDO",
      uniqueRef: "RUS0196",
      primaryName: "Sberbank of Russia",
      matchedText: "Sberbank of Russia",
      entityType: "ENTITY",
      score: 1,
      matchBasis: "EXACT",
    });
    expect(parsed.snapshotSha256).toBe(store.getMetadata().sqliteSha256);
    expect(parsed.listSnapshotUtc).toBe(store.getMetadata().builtAtUtc);
  });

  it("returns an alias exact hit and an alias fuzzy hit with diacritics and token swap", async () => {
    const aliasExact = SanctionsScreenOutputSchema.parse(
      await registry.invoke("sanctions_screen_entity", {
        queryName: "National Bank of Cuba",
      })
    );
    expect(aliasExact.matched).toBe(true);
    expect(aliasExact.highestScore).toBe(1);
    expect(aliasExact.matches[0]).toMatchObject({
      source: "US_OFAC",
      uniqueRef: "OFAC-15036",
      primaryName: "Banco Nacional de Cuba",
      matchedText: "National Bank of Cuba",
      matchBasis: "ALIAS_EXACT",
    });

    const aliasFuzzy = SanctionsScreenOutputSchema.parse(
      await registry.invoke("sanctions_screen_entity", {
        queryName: "Róssii Sbérbank",
        minMatchScore: 0.85,
      })
    );
    expect(aliasFuzzy.matched).toBe(true);
    expect(aliasFuzzy.matches[0]).toMatchObject({
      source: "UK_FCDO",
      uniqueRef: "RUS0196",
      matchedText: "Sberbank Rossii",
      matchBasis: "FUZZY_JARO_WINKLER",
    });
    expect(aliasFuzzy.highestScore).toBeGreaterThanOrEqual(0.95);
  });

  it("filters by source and entityType and returns matched=false for clean entities", async () => {
    const ofacOnly = SanctionsScreenOutputSchema.parse(
      await registry.invoke("sanctions_screen_entity", {
        queryName: "Sberbank of Russia",
        sources: ["US_OFAC"],
      })
    );
    expect(ofacOnly.matched).toBe(false);
    expect(ofacOnly.highestScore).toBe(0);
    expect(ofacOnly.matches).toEqual([]);

    const vesselHit = SanctionsScreenOutputSchema.parse(
      await registry.invoke("sanctions_screen_entity", {
        queryName: "Pegas",
        entityType: "VESSEL",
      })
    );
    expect(vesselHit.matched).toBe(true);
    expect(vesselHit.matches[0]?.uniqueRef).toBe("OFAC-36510");

    const clean = SanctionsScreenOutputSchema.parse(
      await registry.invoke("sanctions_screen_entity", {
        queryName: "Tesco PLC",
      })
    );
    expect(clean.matched).toBe(false);
    expect(clean.highestScore).toBe(0);
    expect(clean.matches).toEqual([]);
  });

  it("returns PASS for an active non-insolvent UK company with zero sanctions hits", async () => {
    const byNumber = UkEntityComplianceOutputSchema.parse(
      await registry.invoke("uk_entity_compliance_check", {
        companyNumber: "00445790",
        officerNames: ["Jane Doe"],
      })
    );
    expect(byNumber.decision).toBe("PASS");
    expect(byNumber.companyFoundInSnapshot).toBe(true);
    expect(byNumber.companyRecord).toMatchObject({
      companyNumber: "00445790",
      companyName: "TESCO PLC",
      companyStatus: "active",
      insolvencyFlag: false,
      sicCodes: ["47110"],
    });
    expect(byNumber.sanctionsHits).toEqual([]);
    expect(byNumber.ruleTrace.length).toBeGreaterThan(0);

    const byName = UkEntityComplianceOutputSchema.parse(
      await registry.invoke("uk_entity_compliance_check", {
        companyName: "Vodafone Group Public Limited Company",
      })
    );
    expect(byName.decision).toBe("PASS");
    expect(byName.companyFoundInSnapshot).toBe(true);
    expect(byName.companyRecord?.companyNumber).toBe("02091316");
  });

  it("returns BLOCK for dissolved or insolvent UK companies", async () => {
    const dissolved = UkEntityComplianceOutputSchema.parse(
      await registry.invoke("uk_entity_compliance_check", {
        companyNumber: "09999999",
      })
    );
    expect(dissolved.decision).toBe("BLOCK");
    expect(dissolved.companyFoundInSnapshot).toBe(true);
    expect(dissolved.companyRecord?.companyStatus).toBe("dissolved");
    expect(dissolved.ruleTrace.some((line) => line.includes("dissolved"))).toBe(true);

    const liquidation = UkEntityComplianceOutputSchema.parse(
      await registry.invoke("uk_entity_compliance_check", {
        companyNumber: "07569031",
      })
    );
    expect(liquidation.decision).toBe("BLOCK");
    expect(liquidation.companyRecord?.insolvencyFlag).toBe(true);
    expect(liquidation.ruleTrace.some((line) => line.includes("INSOLVENCY"))).toBe(true);
  });

  it("returns BLOCK for an active company with a high-confidence sanctioned officer", async () => {
    const res = UkEntityComplianceOutputSchema.parse(
      await registry.invoke("uk_entity_compliance_check", {
        companyNumber: "00445790",
        officerNames: ["Kim Chol Sam"],
      })
    );
    expect(res.decision).toBe("BLOCK");
    expect(res.companyFoundInSnapshot).toBe(true);
    expect(res.sanctionsHits).toHaveLength(1);
    expect(res.sanctionsHits[0]).toMatchObject({
      screenedSubject: "Kim Chol Sam",
      role: "OFFICER",
      hit: {
        source: "UK_FCDO",
        uniqueRef: "DPR0041",
        score: 1,
        matchBasis: "EXACT",
      },
    });
  });

  it("returns REVIEW for moderate fuzzy sanctions hits (minMatchScore <= score < 0.95)", async () => {
    const res = UkEntityComplianceOutputSchema.parse(
      await registry.invoke("uk_entity_compliance_check", {
        companyNumber: "00445790",
        officerNames: ["Kim Chol Sun"],
        minMatchScore: 0.85,
      })
    );
    expect(res.decision).toBe("REVIEW");
    expect(res.companyFoundInSnapshot).toBe(true);
    expect(res.sanctionsHits).toHaveLength(1);
    const hitScore = res.sanctionsHits[0]?.hit.score ?? 0;
    expect(hitScore).toBeGreaterThanOrEqual(0.85);
    expect(hitScore).toBeLessThan(0.95);
    expect(res.ruleTrace.some((line) => line.includes("REVIEW"))).toBe(true);
  });

  it("returns REVIEW (never false PASS) when company is absent from snapshot, and BLOCK if officer is sanctioned", async () => {
    const unknownByNumber = UkEntityComplianceOutputSchema.parse(
      await registry.invoke("uk_entity_compliance_check", {
        companyNumber: "99999999",
      })
    );
    expect(unknownByNumber.decision).toBe("REVIEW");
    expect(unknownByNumber.companyFoundInSnapshot).toBe(false);
    expect(unknownByNumber.companyRecord).toBeNull();
    expect(
      unknownByNumber.ruleTrace.some((line) => line.includes("NOT_FOUND_IN_SNAPSHOT"))
    ).toBe(true);

    const unknownWithSanctionedOfficer = UkEntityComplianceOutputSchema.parse(
      await registry.invoke("uk_entity_compliance_check", {
        companyNumber: "99999999",
        officerNames: ["Kim Chol Sam"],
      })
    );
    expect(unknownWithSanctionedOfficer.decision).toBe("BLOCK");
    expect(unknownWithSanctionedOfficer.companyFoundInSnapshot).toBe(false);

    const unknownSanctionedCompanyName = UkEntityComplianceOutputSchema.parse(
      await registry.invoke("uk_entity_compliance_check", {
        companyName: "Sberbank of Russia",
      })
    );
    expect(unknownSanctionedCompanyName.decision).toBe("BLOCK");
    expect(unknownSanctionedCompanyName.companyFoundInSnapshot).toBe(false);
    expect(unknownSanctionedCompanyName.sanctionsHits[0]).toMatchObject({
      screenedSubject: "Sberbank of Russia",
      role: "COMPANY",
      hit: {
        source: "UK_FCDO",
        uniqueRef: "RUS0196",
        score: 1,
      },
    });
  });

  it("fails fast on invalid inputs via strict Zod schemas", async () => {
    await expect(
      registry.invoke("sanctions_screen_entity", {
        queryName: "A",
      })
    ).rejects.toThrow(ZodError);

    await expect(
      registry.invoke("sanctions_screen_entity", {
        queryName: "Tesco PLC",
        minMatchScore: 0.5,
      })
    ).rejects.toThrow(ZodError);

    await expect(
      registry.invoke("uk_entity_compliance_check", {
        officerNames: ["Jane Doe"],
      })
    ).rejects.toThrow(ZodError);

    await expect(
      registry.invoke("uk_entity_compliance_check", {
        companyNumber: "BAD",
      })
    ).rejects.toThrow(ZodError);

    await expect(
      registry.invoke("sanctions_screen_entity", {
        queryName: "Tesco PLC",
        sources: ["UK_FCDO", "US_OFAC", "UK_FCDO"],
      })
    ).rejects.toThrow(ZodError);
  });

  it("caps post-NFKD normalizeEntityText length to 200 chars and supports precomputed sorted query tokens", () => {
    const expanded = normalizeEntityText("\uFB03".repeat(100));
    expect(expanded.length).toBeLessThanOrEqual(200);
    expect(expanded).toBe("ffi".repeat(100).slice(0, 200));

    const normalizedQuery = normalizeEntityText("PAO Sbérbank");
    const normalizedCandidate = normalizeEntityText("Sberbank PAO");
    const precomputed = sortNormalizedTokens(normalizedQuery);
    expect(scoreEntityName(normalizedQuery, normalizedCandidate, precomputed)).toEqual(
      scoreEntityName(normalizedQuery, normalizedCandidate)
    );
  });

  it("deduplicates repeated officerNames and identical company subjects before screening", async () => {
    const listSpy = vi.spyOn(store, "listSanctionsEntries");
    try {
      const res = UkEntityComplianceOutputSchema.parse(
        await registry.invoke("uk_entity_compliance_check", {
          companyNumber: "00445790",
          companyName: "tesco plc!",
          officerNames: ["Kim Chol Sam", "kim chol sam", "KIM, CHOL SAM!"],
        })
      );
      expect(res.decision).toBe("BLOCK");
      expect(res.sanctionsHits).toHaveLength(1);
      expect(res.sanctionsHits[0]?.screenedSubject).toBe("Kim Chol Sam");
      // Only 2 distinct subjects: TESCO PLC and Kim Chol Sam.
      expect(listSpy).toHaveBeenCalledTimes(2);
    } finally {
      listSpy.mockRestore();
    }
  });

  it("caps screenSanctionsEntity returned matches to top 50 highest-scoring entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-sanctions-cap-"));
    try {
      const dbPath = join(dir, "many.sqlite");
      const manifestPath = join(dir, "many.manifest.json");
      copyFileSync(FIXTURE_DB, dbPath);

      const writer = new DatabaseSync(dbPath);
      try {
        const stmt = writer.prepare(
          `INSERT INTO sanctions_entries
           (id, source, unique_ref, entity_type, primary_name, normalized_name, regime, listed_on, country)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (let i = 1; i <= 75; i += 1) {
          const suffix = String(i).padStart(3, "0");
          const isExact = i <= 10;
          const name = isExact ? "Alpha Holdings Corp" : `Alpha Holdings Corp ${suffix}`;
          stmt.run(
            `SAN-BULK-${suffix}`,
            "US_OFAC",
            `OFAC-BULK-${suffix}`,
            "ENTITY",
            name,
            normalizeEntityText(name),
            "TEST",
            "2026-01-01",
            "XX"
          );
        }
      } finally {
        writer.close();
      }

      const baseManifest = JSON.parse(readFileSync(FIXTURE_MANIFEST, "utf8")) as {
        schemaVersion: "1.0.0";
        builtAtUtc: string;
        sqliteSha256: string;
        rowCounts: Record<string, number>;
      };
      const sha256 = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          ...baseManifest,
          sqliteSha256: sha256,
          rowCounts: {
            ...baseManifest.rowCounts,
            sanctions_entries: (baseManifest.rowCounts["sanctions_entries"] ?? 0) + 75,
          },
        }),
        "utf8"
      );

      const bulkStore = ReadOnlySnapshotStore.open(dbPath, manifestPath);
      const bulkRegistry = new DeterministicToolRegistry();
      registerSanctionsPack(bulkRegistry, bulkStore);
      try {
        const res = SanctionsScreenOutputSchema.parse(
          await bulkRegistry.invoke("sanctions_screen_entity", {
            queryName: "Alpha Holdings Corp",
            minMatchScore: 0.7,
          })
        );
        expect(res.matched).toBe(true);
        expect(res.highestScore).toBe(1);
        expect(res.matches).toHaveLength(50);
        for (let i = 0; i < 10; i += 1) {
          expect(res.matches[i]?.score).toBe(1);
        }
        for (let i = 1; i < res.matches.length; i += 1) {
          expect(res.matches[i - 1]!.score).toBeGreaterThanOrEqual(res.matches[i]!.score);
        }
      } finally {
        bulkStore.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("screens up to 25 entities in sanctions_screen_batch with deduplication, per-entity match cap, and $0.75 pricing", async () => {
    const tool = registry.getTool("sanctions_screen_batch");
    expect(tool.priceUsd).toBe(0.75);
    expect(tool.packId).toBe("sanctions");

    const res = SanctionsScreenBatchOutputSchema.parse(
      await registry.invoke("sanctions_screen_batch", {
        entities: [
          "Kim Chol Sam",
          "Tesco PLC",
          "kim chol sam",
          "Sberbank of Russia",
        ],
        minMatchScore: 0.85,
      })
    );

    expect(res.totalScreened).toBe(4);
    expect(res.flaggedCount).toBe(3);
    expect(res.clearCount).toBe(1);
    expect(res.results[0]).toMatchObject({ index: 0, flagged: true });
    expect(res.results[1]).toMatchObject({ index: 1, flagged: false, matches: [] });
    expect(res.results[2]).toMatchObject({ index: 2, flagged: true });
    expect(res.results[3]).toMatchObject({ index: 3, flagged: true });

    expect(() => SanctionsScreenBatchInputSchema.parse({ entities: [] })).toThrow();
    const tooMany = Array.from({ length: 26 }, (_, i) => `Entity Number ${i}`);
    expect(() => SanctionsScreenBatchInputSchema.parse({ entities: tooMany })).toThrow();
  });

  it("scorePreparedEntityName matches unpruned scoreEntityName identically above threshold with zero false negatives", () => {
    const queries = [
      "Sberbank of Russia",
      "PAO Sberbank",
      "Sberbnk of Rusia",
      "Kim Chol Sam",
      "Sam Kim Chol",
      "MV Lana",
      "Banco Nacional de Cuba",
      "Banko Nacionl de Kuba",
      "a b",
      "1234567890",
      "completely unrelated trading ltd",
    ].map(normalizeEntityText);

    const candidates = [
      "Sberbank of Russia",
      "Sberbank PAO",
      "Sberbank Rossii",
      "Kim Chol Sam",
      "Kim Chol Son",
      "MV Lana",
      "MV Lena",
      "Banco Nacional de Cuba",
      "National Bank of Cuba",
      "a b",
      "b a",
      "1234567890",
      "1234567899",
      "Tesco PLC",
      "x",
      "very long unrelated sanctioned shipping enterprise limited liability company",
    ].map((raw) => prepareCandidate(normalizeEntityText(raw)));

    for (const minScore of [0.7, 0.85, 0.95]) {
      for (const q of queries) {
        const preparedQuery = prepareQuery(q);
        for (const cand of candidates) {
          const expected = scoreEntityName(q, cand.normalized);
          const actual = scorePreparedEntityName(preparedQuery, cand, minScore);
          if (expected.score >= minScore) {
            expect(actual).toEqual(expected);
          } else {
            expect(actual.score).toBeLessThan(minScore);
          }
        }
      }
    }
  });
});
