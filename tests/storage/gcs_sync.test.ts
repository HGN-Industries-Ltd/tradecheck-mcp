import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapSnapshotFromGcs,
  GcsSnapshotRefresher,
  SnapshotRollbackError,
  type GcsSnapshotSource,
} from "../../src/storage/gcs_sync.js";
import {
  ReadOnlySnapshotStore,
  SnapshotIntegrityError,
} from "../../src/storage/snapshot_store.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

interface GeneratedSnapshot {
  readonly sqlitePath: string;
  readonly manifestPath: string;
  readonly manifestText: string;
  readonly sha256: string;
  readonly builtAtUtc: string;
}

function createAlternateSnapshot(
  dir: string,
  suffix: string,
  builtAtUtc: string
): GeneratedSnapshot {
  const sqlitePath = join(dir, `alt-${suffix}.sqlite`);
  const manifestPath = join(dir, `alt-${suffix}.manifest.json`);
  copyFileSync(FIXTURE_DB, sqlitePath);

  const writer = new DatabaseSync(sqlitePath);
  try {
    writer
      .prepare(
        `INSERT INTO sanctions_entries
         (id, source, unique_ref, entity_type, primary_name, normalized_name, regime, listed_on, country)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `SAN-ALT-${suffix}`,
        "US_OFAC",
        `OFAC-ALT-${suffix}`,
        "ENTITY",
        `Alternate Snapshot Entity ${suffix}`,
        `alternate snapshot entity ${suffix}`,
        "TEST",
        "2026-12-01",
        "XX"
      );
  } finally {
    writer.close();
  }

  const sha256 = createHash("sha256").update(readFileSync(sqlitePath)).digest("hex");
  const baseManifest = JSON.parse(readFileSync(FIXTURE_MANIFEST, "utf8")) as {
    schemaVersion: "1.0.0";
    builtAtUtc: string;
    sqliteSha256: string;
    rowCounts: Record<string, number>;
  };
  const nextManifest = {
    schemaVersion: baseManifest.schemaVersion,
    builtAtUtc,
    sqliteSha256: sha256,
    rowCounts: {
      ...baseManifest.rowCounts,
      sanctions_entries: (baseManifest.rowCounts["sanctions_entries"] ?? 0) + 1,
    },
  };
  const manifestText = JSON.stringify(nextManifest);
  writeFileSync(manifestPath, manifestText, "utf8");
  return { sqlitePath, manifestPath, manifestText, sha256, builtAtUtc };
}

describe("GcsSnapshotRefresher", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips download when remote SHA-256 matches local active snapshot and uses snapshots/ prefix defaults", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-sync-noop-"));
    dirs.push(dir);
    const localDb = join(dir, "active.sqlite");
    const localManifest = join(dir, "active.manifest.json");
    copyFileSync(FIXTURE_DB, localDb);
    copyFileSync(FIXTURE_MANIFEST, localManifest);

    const store = ReadOnlySnapshotStore.open(localDb, localManifest);
    const downloadText = vi.fn(async () => readFileSync(FIXTURE_MANIFEST, "utf8"));
    const downloadToFile = vi.fn<GcsSnapshotSource["downloadToFile"]>();
    const source: GcsSnapshotSource = {
      downloadText,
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
      expect(downloadText).toHaveBeenCalledWith("snapshots/snapshot_manifest.json");
      expect(downloadToFile).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("swaps atomically via immutable staging without overwriting live target files and aborts safely on corrupt download", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-sync-swap-"));
    dirs.push(dir);
    const stagingDir = join(dir, "staging");
    const localDb = join(dir, "active.sqlite");
    const localManifest = join(dir, "active.manifest.json");
    copyFileSync(FIXTURE_DB, localDb);
    copyFileSync(FIXTURE_MANIFEST, localManifest);
    const originalDbBytes = readFileSync(localDb);
    const originalManifestText = readFileSync(localManifest, "utf8");

    const store = ReadOnlySnapshotStore.open(localDb, localManifest);
    const initialSha = store.getMetadata().sqliteSha256;
    const baseMs = Date.parse(store.getMetadata().builtAtUtc);
    const alt1 = createAlternateSnapshot(dir, "v2", new Date(baseMs + 3_600_000).toISOString());
    const alt2 = createAlternateSnapshot(dir, "v3", new Date(baseMs + 7_200_000).toISOString());

    try {
      const badSource: GcsSnapshotSource = {
        downloadText: vi.fn(async () => alt1.manifestText),
        downloadToFile: vi.fn(async (_obj, dest) => {
          writeFileSync(dest, "corrupted-bytes");
        }),
      };
      const badRefresher = new GcsSnapshotRefresher({
        source: badSource,
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
        stagingDir,
      });
      await expect(badRefresher.syncOnce()).rejects.toThrow(SnapshotIntegrityError);
      expect(store.getMetadata().sqliteSha256).toBe(initialSha);
      expect(store.getUkCommodity("3209100000").vatRatePct).toBe(20);
      expect(existsSync(stagingDir) ? readdirSync(stagingDir) : []).toEqual([]);

      let activeCandidate = alt1;
      const downloadText = vi.fn(async () => activeCandidate.manifestText);
      const downloadToFile = vi.fn(async (_obj: string, dest: string) => {
        copyFileSync(activeCandidate.sqlitePath, dest);
      });
      const goodRefresher = new GcsSnapshotRefresher({
        source: { downloadText, downloadToFile },
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
        stagingDir,
      });

      const swapped1 = await goodRefresher.syncOnce();
      expect(downloadText).toHaveBeenCalledWith("snapshots/snapshot_manifest.json");
      expect(downloadToFile).toHaveBeenCalledWith("snapshots/paidmcp_latest.sqlite", expect.any(String));
      expect(swapped1.updated).toBe(true);
      expect(swapped1.activeSha256).toBe(alt1.sha256);
      expect(store.getMetadata().sqliteSha256).toBe(alt1.sha256);
      expect(
        store.listSanctionsEntries(["US_OFAC"], "ENTITY").some((e) => e.uniqueRef === "OFAC-ALT-v2")
      ).toBe(true);

      // Original container-baked target files must remain completely untouched
      expect(readFileSync(localDb).equals(originalDbBytes)).toBe(true);
      expect(readFileSync(localManifest, "utf8")).toBe(originalManifestText);
      const stagedAfterFirst = readdirSync(stagingDir);
      expect(stagedAfterFirst).toHaveLength(1);

      // Second swap cleans up previous staged directory and still leaves original target untouched
      activeCandidate = alt2;
      const swapped2 = await goodRefresher.syncOnce();
      expect(swapped2.updated).toBe(true);
      expect(swapped2.activeSha256).toBe(alt2.sha256);
      expect(store.getMetadata().sqliteSha256).toBe(alt2.sha256);
      const stagedAfterSecond = readdirSync(stagingDir);
      expect(stagedAfterSecond).toHaveLength(1);
      expect(stagedAfterSecond[0]).not.toBe(stagedAfterFirst[0]);
      expect(existsSync(localDb)).toBe(true);
      expect(readFileSync(localDb).equals(originalDbBytes)).toBe(true);
    } finally {
      store.close();
    }
  });

  it("rejects monotonic rollback when remote builtAtUtc is strictly older than active snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-sync-rollback-"));
    dirs.push(dir);
    const localDb = join(dir, "active.sqlite");
    const localManifest = join(dir, "active.manifest.json");
    copyFileSync(FIXTURE_DB, localDb);
    copyFileSync(FIXTURE_MANIFEST, localManifest);

    const olderSnapshot = createAlternateSnapshot(dir, "older", "2025-01-01T00:00:00Z");

    const store = ReadOnlySnapshotStore.open(localDb, localManifest);
    const initialSha = store.getMetadata().sqliteSha256;
    const downloadToFile = vi.fn<GcsSnapshotSource["downloadToFile"]>();

    try {
      const refresher = new GcsSnapshotRefresher({
        source: {
          downloadText: vi.fn(async () => olderSnapshot.manifestText),
          downloadToFile,
        },
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
        stagingDir: join(dir, "staging"),
      });

      await expect(refresher.syncOnce()).rejects.toThrow(SnapshotRollbackError);
      expect(downloadToFile).not.toHaveBeenCalled();
      expect(store.getMetadata().sqliteSha256).toBe(initialSha);
    } finally {
      store.close();
    }
  });

  it("coalesces overlapping concurrent syncOnce calls into a single in-flight sync", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-sync-concurrent-"));
    dirs.push(dir);
    const localDb = join(dir, "active.sqlite");
    const localManifest = join(dir, "active.manifest.json");
    copyFileSync(FIXTURE_DB, localDb);
    copyFileSync(FIXTURE_MANIFEST, localManifest);

    const store = ReadOnlySnapshotStore.open(localDb, localManifest);
    const alt = createAlternateSnapshot(
      dir,
      "conc",
      new Date(Date.parse(store.getMetadata().builtAtUtc) + 10_800_000).toISOString()
    );

    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });

    const downloadText = vi.fn(async () => {
      await downloadGate;
      return alt.manifestText;
    });
    const downloadToFile = vi.fn(async (_obj: string, dest: string) => {
      copyFileSync(alt.sqlitePath, dest);
    });

    try {
      const refresher = new GcsSnapshotRefresher({
        source: { downloadText, downloadToFile },
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
        stagingDir: join(dir, "staging"),
      });

      const firstPromise = refresher.syncOnce();
      const secondPromise = refresher.syncOnce();
      releaseDownload();

      const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);
      expect(firstResult).toEqual({ updated: true, activeSha256: alt.sha256 });
      expect(secondResult).toEqual({ updated: true, activeSha256: alt.sha256 });
      expect(downloadText).toHaveBeenCalledTimes(1);
      expect(downloadToFile).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
    }
  });

  it("throws SnapshotIntegrityError on malformed remote manifest JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-sync-badjson-"));
    dirs.push(dir);
    const localDb = join(dir, "active.sqlite");
    const localManifest = join(dir, "active.manifest.json");
    copyFileSync(FIXTURE_DB, localDb);
    copyFileSync(FIXTURE_MANIFEST, localManifest);

    const store = ReadOnlySnapshotStore.open(localDb, localManifest);
    try {
      const refresher = new GcsSnapshotRefresher({
        source: {
          downloadText: vi.fn(async () => "{not-json"),
          downloadToFile: vi.fn<GcsSnapshotSource["downloadToFile"]>(),
        },
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
        stagingDir: join(dir, "staging"),
      });
      await expect(refresher.syncOnce()).rejects.toThrow(SnapshotIntegrityError);
    } finally {
      store.close();
    }
  });
});

describe("GcsSnapshotRefresher.startPeriodicSync", () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupLocalStore(prefix: string): {
    dir: string;
    localDb: string;
    localManifest: string;
    store: ReadOnlySnapshotStore;
  } {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    const localDb = join(dir, "active.sqlite");
    const localManifest = join(dir, "active.manifest.json");
    copyFileSync(FIXTURE_DB, localDb);
    copyFileSync(FIXTURE_MANIFEST, localManifest);
    return { dir, localDb, localManifest, store: ReadOnlySnapshotStore.open(localDb, localManifest) };
  }

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
  }

  it("throws RangeError synchronously for non-positive or non-finite intervals", () => {
    const { localDb, localManifest, store } = setupLocalStore("paidmcp-periodic-bounds-");
    try {
      const refresher = new GcsSnapshotRefresher({
        source: {
          downloadText: vi.fn<GcsSnapshotSource["downloadText"]>(),
          downloadToFile: vi.fn<GcsSnapshotSource["downloadToFile"]>(),
        },
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
      });

      for (const badInterval of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => refresher.startPeriodicSync(badInterval)).toThrow(RangeError);
      }
    } finally {
      store.close();
    }
  });

  it("runs an immediate boot sync and swaps when a newer snapshot appears on a later tick", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { dir, localDb, localManifest, store } = setupLocalStore("paidmcp-periodic-swap-");
    const baseMs = Date.parse(store.getMetadata().builtAtUtc);
    const alt = createAlternateSnapshot(dir, "periodic", new Date(baseMs + 3_600_000).toISOString());
    let currentManifestText = readFileSync(FIXTURE_MANIFEST, "utf8");

    const onSynced = vi.fn();
    const onError = vi.fn();
    let stop: (() => void) | undefined;

    try {
      const refresher = new GcsSnapshotRefresher({
        source: {
          downloadText: vi.fn(async () => currentManifestText),
          downloadToFile: vi.fn(async (_obj, dest) => {
            copyFileSync(alt.sqlitePath, dest);
          }),
        },
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
        stagingDir: join(dir, "staging"),
      });

      stop = refresher.startPeriodicSync(60_000, { onSynced, onError });
      await flushMicrotasks();

      expect(onError).not.toHaveBeenCalled();
      expect(onSynced).toHaveBeenCalledTimes(1);
      expect(onSynced).toHaveBeenLastCalledWith({
        updated: false,
        activeSha256: store.getMetadata().sqliteSha256,
      });

      currentManifestText = alt.manifestText;
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(onSynced).toHaveBeenCalledTimes(2);
      });

      expect(onError).not.toHaveBeenCalled();
      expect(onSynced).toHaveBeenLastCalledWith({
        updated: true,
        activeSha256: alt.sha256,
      });
      expect(store.getMetadata().sqliteSha256).toBe(alt.sha256);
    } finally {
      stop?.();
      store.close();
    }
  });

  it("reports transient tick failures via onError and recovers on the next tick", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { dir, localDb, localManifest, store } = setupLocalStore("paidmcp-periodic-err-");
    const baseMs = Date.parse(store.getMetadata().builtAtUtc);
    const alt = createAlternateSnapshot(dir, "recover", new Date(baseMs + 3_600_000).toISOString());

    const downloadText = vi
      .fn<GcsSnapshotSource["downloadText"]>()
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockResolvedValueOnce(alt.manifestText);
    const onSynced = vi.fn();
    const onError = vi.fn();
    let stop: (() => void) | undefined;

    try {
      const refresher = new GcsSnapshotRefresher({
        source: {
          downloadText,
          downloadToFile: vi.fn(async (_obj, dest) => {
            copyFileSync(alt.sqlitePath, dest);
          }),
        },
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
        stagingDir: join(dir, "staging"),
      });

      stop = refresher.startPeriodicSync(60_000, { onSynced, onError });
      await flushMicrotasks();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
      expect(onSynced).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(onSynced).toHaveBeenCalledTimes(1);
      });

      expect(onSynced).toHaveBeenLastCalledWith({
        updated: true,
        activeSha256: alt.sha256,
      });
    } finally {
      stop?.();
      store.close();
    }
  });

  it("does not overlap ticks while an earlier sync is still in flight and stops cleanly", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { dir, localDb, localManifest, store } = setupLocalStore("paidmcp-periodic-overlap-");
    const initialSha = store.getMetadata().sqliteSha256;
    const fixtureManifestText = readFileSync(FIXTURE_MANIFEST, "utf8");

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const downloadText = vi
      .fn<GcsSnapshotSource["downloadText"]>()
      .mockImplementationOnce(async () => {
        await gate;
        return fixtureManifestText;
      })
      .mockImplementation(async () => fixtureManifestText);
    const onSynced = vi.fn();
    const onError = vi.fn();
    let stop: (() => void) | undefined;

    try {
      const refresher = new GcsSnapshotRefresher({
        source: {
          downloadText,
          downloadToFile: vi.fn<GcsSnapshotSource["downloadToFile"]>(),
        },
        store,
        targetSqlitePath: localDb,
        targetManifestPath: localManifest,
        stagingDir: join(dir, "staging"),
      });

      stop = refresher.startPeriodicSync(60_000, { onSynced, onError });
      expect(downloadText).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(downloadText).toHaveBeenCalledTimes(1);
      expect(onSynced).not.toHaveBeenCalled();

      releaseFirst();
      await flushMicrotasks();
      expect(onSynced).toHaveBeenCalledTimes(1);
      expect(onSynced).toHaveBeenLastCalledWith({ updated: false, activeSha256: initialSha });

      stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(downloadText).toHaveBeenCalledTimes(1);
    } finally {
      stop?.();
      store.close();
    }
  });

  it("bootstraps ReadOnlySnapshotStore from GCS when local seed files are absent and cleans staging on failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-gcs-bootstrap-test-"));
    dirs.push(dir);
    const stagingDir = join(dir, "staging");
    const fixtureManifestText = readFileSync(FIXTURE_MANIFEST, "utf8");
    const goodSource: GcsSnapshotSource = {
      downloadText: vi.fn(async () => fixtureManifestText),
      downloadToFile: vi.fn(async (_obj, dest) => {
        copyFileSync(FIXTURE_DB, dest);
      }),
    };

    const bootstrapped = await bootstrapSnapshotFromGcs({
      source: goodSource,
      stagingDir,
    });
    try {
      expect(bootstrapped.store.getMetadata().sqliteSha256).toBe(
        (JSON.parse(fixtureManifestText) as { sqliteSha256: string }).sqliteSha256
      );
      expect(bootstrapped.store.getUkCommodity("3209100000").vatRatePct).toBe(20);
      expect(existsSync(bootstrapped.stagedDir)).toBe(true);
    } finally {
      bootstrapped.store.close();
    }

    const corruptStagingDir = join(dir, "corrupt-staging");
    const corruptSource: GcsSnapshotSource = {
      downloadText: vi.fn(async () => fixtureManifestText),
      downloadToFile: vi.fn(async (_obj, dest) => {
        writeFileSync(dest, "corrupted-sqlite-bytes");
      }),
    };
    await expect(
      bootstrapSnapshotFromGcs({ source: corruptSource, stagingDir: corruptStagingDir })
    ).rejects.toThrow(SnapshotIntegrityError);
    expect(existsSync(corruptStagingDir) ? readdirSync(corruptStagingDir) : []).toEqual([]);
  });

  it("waitForIdle awaits any active syncOnce promise and resolves immediately when idle", async () => {
    const { dir, localDb, localManifest, store } = setupLocalStore("paidmcp-wait-idle-");
    const alt = createAlternateSnapshot(
      dir,
      "idle",
      new Date(Date.parse(store.getMetadata().builtAtUtc) + 1_000).toISOString()
    );
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const refresher = new GcsSnapshotRefresher({
      source: {
        downloadText: vi.fn(async () => {
          await downloadGate;
          return alt.manifestText;
        }),
        downloadToFile: vi.fn(async (_obj, dest) => {
          copyFileSync(alt.sqlitePath, dest);
        }),
      },
      store,
      targetSqlitePath: localDb,
      targetManifestPath: localManifest,
      stagingDir: join(dir, "staging"),
    });

    try {
      await refresher.waitForIdle();
      const pendingSync = refresher.syncOnce();
      let idleResolved = false;
      const idlePromise = refresher.waitForIdle().then(() => {
        idleResolved = true;
      });
      await flushMicrotasks();
      expect(idleResolved).toBe(false);

      releaseDownload();
      await Promise.all([pendingSync, idlePromise]);
      expect(idleResolved).toBe(true);
      expect(store.getMetadata().sqliteSha256).toBe(alt.sha256);
    } finally {
      store.close();
    }
  });
});
