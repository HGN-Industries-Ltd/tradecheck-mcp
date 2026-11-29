import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReadOnlySnapshotStore,
  SnapshotIntegrityError,
  SnapshotMissError,
} from "../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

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
});
