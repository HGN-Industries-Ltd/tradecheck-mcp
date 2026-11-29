import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GcsSnapshotRefresher,
  type GcsSnapshotSource,
} from "../../src/storage/gcs_sync.js";
import {
  ReadOnlySnapshotStore,
  SnapshotIntegrityError,
} from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";
const ALT_DB = "data/paidmcp.sqlite";
const ALT_MANIFEST = "data/snapshot_manifest.json";

describe("GcsSnapshotRefresher", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips download when remote SHA-256 matches local active snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-sync-noop-"));
    dirs.push(dir);
    const localDb = join(dir, "active.sqlite");
    const localManifest = join(dir, "active.manifest.json");
    copyFileSync(FIXTURE_DB, localDb);
    copyFileSync(FIXTURE_MANIFEST, localManifest);

    const store = ReadOnlySnapshotStore.open(localDb, localManifest);
    const downloadToFile = vi.fn<GcsSnapshotSource["downloadToFile"]>();
    const source: GcsSnapshotSource = {
      downloadText: vi.fn(async () => readFileSync(FIXTURE_MANIFEST, "utf8")),
      downloadToFile,
    };

    try {
      const refresher = new GcsSnapshotRefresher({
        source,
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
      });
      const result = await refresher.syncOnce();
      expect(result.updated).toBe(false);
      expect(downloadToFile).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("swaps atomically on verified new SHA-256 and aborts safely without disrupting live store on corrupt download", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-sync-swap-"));
    dirs.push(dir);
    const localDb = join(dir, "active.sqlite");
    const localManifest = join(dir, "active.manifest.json");
    copyFileSync(FIXTURE_DB, localDb);
    copyFileSync(FIXTURE_MANIFEST, localManifest);

    const store = ReadOnlySnapshotStore.open(localDb, localManifest);
    const initialSha = store.getMetadata().sqliteSha256;

    try {
      // Corrupt download must fail fast and preserve initial handle
      const badSource: GcsSnapshotSource = {
        downloadText: vi.fn(async () => readFileSync(ALT_MANIFEST, "utf8")),
        downloadToFile: vi.fn(async (_obj, dest) => {
          writeFileSync(dest, "corrupted-bytes");
        }),
      };
      const badRefresher = new GcsSnapshotRefresher({
        source: badSource,
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
      });
      await expect(badRefresher.syncOnce()).rejects.toThrow(SnapshotIntegrityError);
      expect(store.getMetadata().sqliteSha256).toBe(initialSha);
      expect(store.getUkCommodity("3209100000").vatRatePct).toBe(20);

      // Valid new snapshot swaps cleanly
      const goodSource: GcsSnapshotSource = {
        downloadText: vi.fn(async () => readFileSync(ALT_MANIFEST, "utf8")),
        downloadToFile: vi.fn(async (_obj, dest) => {
          copyFileSync(ALT_DB, dest);
        }),
      };
      const goodRefresher = new GcsSnapshotRefresher({
        source: goodSource,
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
      });
      const swapped = await goodRefresher.syncOnce();
      const expectedNewSha = (JSON.parse(readFileSync(ALT_MANIFEST, "utf8")) as { sqliteSha256: string }).sqliteSha256;
      expect(swapped.activeSha256).toBe(expectedNewSha);
      expect(store.getMetadata().sqliteSha256).toBe(expectedNewSha);
    } finally {
      store.close();
    }
  });
});
