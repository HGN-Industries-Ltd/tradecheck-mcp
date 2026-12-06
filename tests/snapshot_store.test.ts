import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReadOnlySnapshotStore,
  SnapshotIntegrityError,
  SnapshotMissError,
} from "../src/storage/snapshot_store.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

describe("ReadOnlySnapshotStore", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens verified read-only fixture snapshot and queries all 4 domain tables", () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const meta = store.getMetadata();
      expect(meta.schemaVersion).toBe("1.0.0");
      expect(meta.rowCounts["uk_tariff_commodities"]).toBeGreaterThanOrEqual(4);

      const uk = store.getUkCommodity("3209100000");
      expect(uk.thirdCountryDutyPct).toBe(6);
      expect(uk.vatRatePct).toBe(20);

      const us = store.getUsHts("7606.12.30.30");
      expect(us.generalRatePct).toBe(3);

      const remedies = store.getUsRemedies("7606.12.30.30", "CN");
      expect(remedies.length).toBe(2);

      const sanctions = store.listSanctionsEntries(["UK_FCDO", "US_OFAC"], "ANY");
      expect(sanctions.length).toBeGreaterThanOrEqual(5);

      const tesco = store.getUkCompanyByNumber("00445790");
      expect(tesco?.companyStatus).toBe("active");

      const oas = store.getValidationRulePack("openapi_31");
      expect(oas.version).toBe("3.1.0");

      const gpdo = store.getGpdoRule("CLASS_A");
      expect(gpdo.siCitation).toContain("SI 2015/596");

      expect(() => store.getUkCommodity("9999999999")).toThrow(SnapshotMissError);
      expect(() => store.getUsHts("9999.99.99.99")).toThrow(SnapshotMissError);
    } finally {
      store.close();
    }
  });

  it("fails fast with SnapshotIntegrityError on tampered SHA-256 or missing files", () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-snap-"));
    tempDirs.push(dir);
    const dbCopy = join(dir, "tampered.sqlite");
    const manifestCopy = join(dir, "tampered.manifest.json");
    copyFileSync(FIXTURE_DB, dbCopy);
    const parsed = JSON.parse(readFileSync(FIXTURE_MANIFEST, "utf8")) as Record<string, unknown>;
    parsed["sqliteSha256"] = "0".repeat(64);
    writeFileSync(manifestCopy, JSON.stringify(parsed));

    expect(() => ReadOnlySnapshotStore.open(dbCopy, manifestCopy)).toThrow(SnapshotIntegrityError);
    expect(() => ReadOnlySnapshotStore.open(join(dir, "missing.sqlite"), manifestCopy)).toThrow(
      SnapshotIntegrityError
    );
  });

  it("preserves existing handle if atomic swap fails verification", () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-swap-"));
    tempDirs.push(dir);
    const badManifest = join(dir, "bad.manifest.json");
    writeFileSync(badManifest, JSON.stringify({ schemaVersion: "1.0.0", invalid: true }));

    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      expect(() => store.swapFromVerifiedFiles(FIXTURE_DB, badManifest)).toThrow(
        SnapshotIntegrityError
      );
      expect(store.getUkCommodity("3209100000").code).toBe("3209100000");

      store.swapFromVerifiedFiles(FIXTURE_DB, FIXTURE_MANIFEST);
      expect(store.getMetadata().schemaVersion).toBe("1.0.0");
    } finally {
      store.close();
    }
  });

  it("throws SnapshotIntegrityError on malformed manifest JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-bad-json-"));
    tempDirs.push(dir);
    const badJsonManifest = join(dir, "malformed.manifest.json");
    writeFileSync(badJsonManifest, "{not valid json", "utf8");

    expect(() => ReadOnlySnapshotStore.open(FIXTURE_DB, badJsonManifest)).toThrow(
      SnapshotIntegrityError
    );
  });

  it("throws SnapshotIntegrityError when SQLite file fails PRAGMA quick_check despite valid SHA-256", () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-corrupt-sqlite-"));
    tempDirs.push(dir);
    const corruptDb = join(dir, "corrupt.sqlite");
    const manifestPath = join(dir, "corrupt.manifest.json");
    writeFileSync(corruptDb, Buffer.from("not-a-valid-sqlite-database-header"));

    const manifest = JSON.parse(readFileSync(FIXTURE_MANIFEST, "utf8")) as Record<string, unknown>;
    manifest["sqliteSha256"] = sha256File(corruptDb);
    writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    expect(() => ReadOnlySnapshotStore.open(corruptDb, manifestPath)).toThrow(
      SnapshotIntegrityError
    );
  });

  it("throws SnapshotIntegrityError when manifest rowCounts do not match actual SQLite table counts", () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-rowcount-mismatch-"));
    tempDirs.push(dir);
    const dbCopy = join(dir, "valid.sqlite");
    const manifestPath = join(dir, "mismatch.manifest.json");
    copyFileSync(FIXTURE_DB, dbCopy);

    const manifest = JSON.parse(readFileSync(FIXTURE_MANIFEST, "utf8")) as {
      schemaVersion: string;
      builtAtUtc: string;
      sqliteSha256: string;
      rowCounts: Record<string, number>;
    };
    manifest.sqliteSha256 = sha256File(dbCopy);
    manifest.rowCounts["sanctions_entries"] = 999;
    writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    expect(() => ReadOnlySnapshotStore.open(dbCopy, manifestPath)).toThrow(SnapshotIntegrityError);
  });

  it("creates idx_sanctions_aliases_entry_id in schema.sql and caches bulk-loaded sanctions entries with swap invalidation", () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-sanctions-cache-"));
    tempDirs.push(dir);

    const schemaDbPath = join(dir, "schema_check.sqlite");
    const schemaDb = new DatabaseSync(schemaDbPath);
    try {
      schemaDb.exec(readFileSync("src/storage/schema.sql", "utf8"));
      const indexRow = schemaDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sanctions_aliases_entry_id'"
        )
        .get() as Record<string, unknown> | undefined;
      expect(indexRow?.["name"]).toBe("idx_sanctions_aliases_entry_id");
    } finally {
      schemaDb.close();
    }

    const dbV1 = join(dir, "v1.sqlite");
    const manifestV1 = join(dir, "v1.manifest.json");
    copyFileSync(FIXTURE_DB, dbV1);
    copyFileSync(FIXTURE_MANIFEST, manifestV1);

    const dbV2 = join(dir, "v2.sqlite");
    const manifestV2 = join(dir, "v2.manifest.json");
    copyFileSync(FIXTURE_DB, dbV2);
    const writer = new DatabaseSync(dbV2);
    try {
      writer
        .prepare(
          `INSERT INTO sanctions_entries
           (id, source, unique_ref, entity_type, primary_name, normalized_name, regime, listed_on, country)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          "SAN-SWAP-1",
          "US_OFAC",
          "OFAC-99999",
          "ENTITY",
          "Swapped Cache Entity",
          "swapped cache entity",
          "TEST",
          "2026-01-01",
          "XX"
        );
      writer
        .prepare(
          `INSERT INTO sanctions_aliases (entry_id, alias_name, normalized_alias)
           VALUES (?, ?, ?)`
        )
        .run("SAN-SWAP-1", "Swapped Alias One", "swapped alias one");
    } finally {
      writer.close();
    }

    const baseManifest = JSON.parse(readFileSync(FIXTURE_MANIFEST, "utf8")) as {
      schemaVersion: string;
      builtAtUtc: string;
      sqliteSha256: string;
      rowCounts: Record<string, number>;
    };
    const nextManifest = {
      ...baseManifest,
      builtAtUtc: "2026-12-01T00:00:00Z",
      sqliteSha256: sha256File(dbV2),
      rowCounts: {
        ...baseManifest.rowCounts,
        sanctions_entries: (baseManifest.rowCounts["sanctions_entries"] ?? 0) + 1,
        sanctions_aliases: (baseManifest.rowCounts["sanctions_aliases"] ?? 0) + 1,
      },
    };
    writeFileSync(manifestV2, JSON.stringify(nextManifest), "utf8");

    const store = ReadOnlySnapshotStore.open(dbV1, manifestV1);
    try {
      const first = store.listSanctionsEntries(["UK_FCDO", "US_OFAC"], "ANY");
      const second = store.listSanctionsEntries(["UK_FCDO", "US_OFAC"], "ANY");
      expect(second).toBe(first);
      expect(first.some((entry) => entry.uniqueRef === "OFAC-99999")).toBe(false);

      store.swapFromVerifiedFiles(dbV2, manifestV2);
      const afterSwap = store.listSanctionsEntries(["UK_FCDO", "US_OFAC"], "ANY");
      expect(afterSwap).not.toBe(first);
      const swappedEntry = afterSwap.find((entry) => entry.uniqueRef === "OFAC-99999");
      expect(swappedEntry).toBeDefined();
      expect(swappedEntry?.aliases).toEqual([
        { aliasName: "Swapped Alias One", normalizedAlias: "swapped alias one" },
      ]);
    } finally {
      store.close();
    }
  });

  it("verifies candidate snapshot from SNAPSHOT_SQLITE_PATH / SNAPSHOT_MANIFEST_PATH (or fixture fallback)", () => {
    const envSqlite = process.env["SNAPSHOT_SQLITE_PATH"];
    const envManifest = process.env["SNAPSHOT_MANIFEST_PATH"];
    if ((envSqlite && !envManifest) || (!envSqlite && envManifest)) {
      throw new Error(
        "Both SNAPSHOT_SQLITE_PATH and SNAPSHOT_MANIFEST_PATH must be set together for candidate verification."
      );
    }

    const sqlitePath = envSqlite ?? FIXTURE_DB;
    const manifestPath = envManifest ?? FIXTURE_MANIFEST;

    const store = ReadOnlySnapshotStore.open(sqlitePath, manifestPath);
    const probe = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const meta = store.getMetadata();
      expect(meta.schemaVersion).toBe("1.0.0");
      expect(meta.sqliteSha256).toBe(sha256File(sqlitePath));
      expect(meta.rowCounts["uk_tariff_commodities"]).toBeGreaterThanOrEqual(1);
      expect(meta.rowCounts["sanctions_entries"]).toBeGreaterThanOrEqual(1);
      expect(meta.rowCounts["validation_rule_packs"]).toBeGreaterThanOrEqual(2);
      expect(meta.rowCounts["gpdo_statutory_rules"]).toBeGreaterThanOrEqual(3);

      const quickCheck = probe.prepare("PRAGMA quick_check(1)").get() as Record<string, unknown>;
      expect(Object.values(quickCheck)[0]).toBe("ok");

      const sampleUk = probe
        .prepare("SELECT code FROM uk_tariff_commodities LIMIT 1")
        .get() as Record<string, unknown> | undefined;
      expect(sampleUk?.["code"]).toBeTruthy();
      const ukRecord = store.getUkCommodity(String(sampleUk!["code"]));
      expect(ukRecord.code).toBe(String(sampleUk!["code"]));

      const sampleUs = probe
        .prepare("SELECT hts_code FROM us_hts_commodities LIMIT 1")
        .get() as Record<string, unknown> | undefined;
      if (sampleUs?.["hts_code"]) {
        const usRecord = store.getUsHts(String(sampleUs["hts_code"]));
        expect(usRecord.htsCode).toBe(String(sampleUs["hts_code"]));
        expect(Array.isArray(store.getUsRemedies(usRecord.htsCode, "CN"))).toBe(true);
      }

      const sanctions = store.listSanctionsEntries(["UK_FCDO", "US_OFAC"], "ANY");
      expect(sanctions.length).toBe(meta.rowCounts["sanctions_entries"]);

      const openApiPack = store.getValidationRulePack("openapi_31");
      expect(openApiPack.packKey).toBe("openapi_31");
      const fhirPack = store.getValidationRulePack("ukcore_fhir_r4");
      expect(fhirPack.packKey).toBe("ukcore_fhir_r4");

      const gpdoRule = store.getGpdoRule("CLASS_A");
      expect(gpdoRule.classCode).toBe("CLASS_A");
    } finally {
      probe.close();
      store.close();
    }
  });

  it("summarizes CBAM CN rule counts and sample entries by sector", () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const summaries = store.listCbamSectorSummaries();
      expect(summaries.length).toBe(6);

      const cement = summaries.find((s) => s.sector === "CEMENT");
      expect(cement).toBeDefined();
      expect(cement?.ukInScopeCount).toBe(6);
      expect(cement?.euInScopeCount).toBe(6);
      expect(cement?.sampleCnCode).toMatch(/^\d{8}$/);
      expect(cement?.sampleDescription.length).toBeGreaterThan(0);

      for (const sector of ["ALUMINIUM", "FERTILISERS", "HYDROGEN", "IRON_AND_STEEL"] as const) {
        const entry = summaries.find((s) => s.sector === sector);
        expect(entry?.ukInScopeCount).toBeGreaterThan(0);
      }

      const electricity = summaries.find((s) => s.sector === "ELECTRICITY");
      expect(electricity).toBeDefined();
      expect(electricity?.ukInScopeCount).toBe(0);
      expect(electricity?.euInScopeCount).toBe(1);
    } finally {
      store.close();
    }
  });
});
