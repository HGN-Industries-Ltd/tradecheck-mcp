import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@google-cloud/storage";
import {
  ReadOnlySnapshotStore,
  SnapshotIntegrityError,
  SnapshotManifestSchema,
  verifyManifestEd25519Signature,
  type SnapshotManifest,
} from "./snapshot_store.js";

const DEFAULT_MANIFEST_OBJECT_NAME = "snapshots/snapshot_manifest.json";
const DEFAULT_SQLITE_OBJECT_NAME = "snapshots/paidmcp_latest.sqlite";

export class SnapshotRollbackError extends SnapshotIntegrityError {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotRollbackError";
  }
}

export interface GcsSnapshotSource {
  downloadText(objectName: string): Promise<string>;
  downloadToFile(objectName: string, destinationPath: string): Promise<void>;
}

export function createZeroRetryGcsSnapshotSource(bucketName: string): GcsSnapshotSource {
  const storage = new Storage({
    retryOptions: {
      autoRetry: false,
      maxRetries: 0,
    },
  });
  const bucket = storage.bucket(bucketName);
  return {
    async downloadText(objectName: string): Promise<string> {
      const [buffer] = await bucket.file(objectName).download();
      return buffer.toString("utf8");
    },
    async downloadToFile(objectName: string, destinationPath: string): Promise<void> {
      await bucket.file(objectName).download({ destination: destinationPath });
    },
  };
}

export interface SnapshotSyncResult {
  readonly updated: boolean;
  readonly activeSha256: string;
}

export interface PeriodicSnapshotSyncCallbacks {
  readonly onSynced?: (result: SnapshotSyncResult) => void;
  readonly onError?: (err: unknown) => void;
}

export class GcsSnapshotRefresher {
  private readonly source: GcsSnapshotSource;
  private readonly store: ReadOnlySnapshotStore;
  private readonly manifestObjectName: string;
  private readonly sqliteObjectName: string;
  private readonly stagingBaseDir: string;
  private readonly snapshotSigningPublicKeyPem: string | undefined;
  private activeStagedDir: string | null = null;
  private syncPromise: Promise<SnapshotSyncResult> | null = null;

  constructor(options: {
    readonly source: GcsSnapshotSource;
    readonly store: ReadOnlySnapshotStore;
    readonly targetSqlitePath?: string;
    readonly targetManifestPath?: string;
    readonly manifestObjectName?: string;
    readonly sqliteObjectName?: string;
    readonly stagingDir?: string;
    readonly snapshotSigningPublicKeyPem?: string;
  }) {
    this.source = options.source;
    this.store = options.store;
    this.manifestObjectName = options.manifestObjectName ?? DEFAULT_MANIFEST_OBJECT_NAME;
    this.sqliteObjectName = options.sqliteObjectName ?? DEFAULT_SQLITE_OBJECT_NAME;
    this.stagingBaseDir = options.stagingDir ?? tmpdir();
    this.snapshotSigningPublicKeyPem = options.snapshotSigningPublicKeyPem;
  }

  async syncOnce(): Promise<SnapshotSyncResult> {
    if (this.syncPromise !== null) {
      return this.syncPromise;
    }
    const inFlight = this.executeSyncOnce().finally(() => {
      if (this.syncPromise === inFlight) {
        this.syncPromise = null;
      }
    });
    this.syncPromise = inFlight;
    return inFlight;
  }

  async waitForIdle(): Promise<void> {
    if (this.syncPromise === null) {
      return;
    }
    await this.syncPromise.catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${JSON.stringify({ event: "gcs_snapshot_wait_idle_error", detail })}\n`);
    });
  }

  startPeriodicSync(
    intervalMs: number,
    callbacks: PeriodicSnapshotSyncCallbacks = {}
  ): () => void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(
        "GCS snapshot refresh interval must be a positive finite number of milliseconds."
      );
    }

    let stopped = false;
    let inFlight = false;

    const runTick = (): void => {
      if (stopped || inFlight) {
        return;
      }
      inFlight = true;
      void this.syncOnce()
        .then(
          (result) => {
            if (!stopped) {
              callbacks.onSynced?.(result);
            }
          },
          (err: unknown) => {
            if (!stopped) {
              callbacks.onError?.(err);
            }
          }
        )
        .finally(() => {
          inFlight = false;
        });
    };

    runTick();
    const timer = setInterval(runTick, intervalMs);
    timer.unref();

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  private async executeSyncOnce(): Promise<SnapshotSyncResult> {
    const rawManifestText = await this.source.downloadText(this.manifestObjectName);
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(rawManifestText) as unknown;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new SnapshotIntegrityError(`Remote GCS manifest JSON is malformed: ${detail}`);
    }

    const parsedManifest = SnapshotManifestSchema.safeParse(rawManifest);
    if (!parsedManifest.success) {
      throw new SnapshotIntegrityError(
        `Remote GCS manifest failed schema validation: ${parsedManifest.error.message}`
      );
    }

    const remoteManifest: SnapshotManifest = parsedManifest.data;
    if (
      this.snapshotSigningPublicKeyPem &&
      !verifyManifestEd25519Signature(remoteManifest, this.snapshotSigningPublicKeyPem)
    ) {
      throw new SnapshotIntegrityError("Remote GCS manifest failed Ed25519 signature verification.");
    }
    const currentManifest = this.store.getMetadata();
    if (remoteManifest.sqliteSha256 === currentManifest.sqliteSha256) {
      return { updated: false, activeSha256: currentManifest.sqliteSha256 };
    }

    if (Date.parse(remoteManifest.builtAtUtc) < Date.parse(currentManifest.builtAtUtc)) {
      throw new SnapshotRollbackError(
        `Refusing snapshot rollback: remote builtAtUtc '${remoteManifest.builtAtUtc}' is older than active '${currentManifest.builtAtUtc}'.`
      );
    }

    await mkdir(this.stagingBaseDir, { recursive: true });
    const candidateDir = await mkdtemp(join(this.stagingBaseDir, "paidmcp-gcs-sync-"));
    const stagedSqlite = join(candidateDir, "candidate.sqlite");
    const stagedManifest = join(candidateDir, "candidate.manifest.json");
    let swapped = false;
    try {
      await writeFile(stagedManifest, rawManifestText, "utf8");
      await this.source.downloadToFile(this.sqliteObjectName, stagedSqlite);

      // Swap directly to immutable staged files so live SQLite inodes and read-only rootfs targets are never overwritten in-place.
      this.store.swapFromVerifiedFiles(
        stagedSqlite,
        stagedManifest,
        this.snapshotSigningPublicKeyPem
      );
      swapped = true;
    } finally {
      if (!swapped) {
        await rm(candidateDir, { recursive: true, force: true });
      }
    }

    const previousStagedDir = this.activeStagedDir;
    this.activeStagedDir = candidateDir;
    if (previousStagedDir !== null) {
      await rm(previousStagedDir, { recursive: true, force: true });
    }

    return {
      updated: true,
      activeSha256: this.store.getMetadata().sqliteSha256,
    };
  }
}

export async function bootstrapSnapshotFromGcs(options: {
  readonly source: GcsSnapshotSource;
  readonly manifestObjectName?: string;
  readonly sqliteObjectName?: string;
  readonly stagingDir?: string;
  readonly snapshotSigningPublicKeyPem?: string;
}): Promise<{ readonly store: ReadOnlySnapshotStore; readonly stagedDir: string }> {
  const manifestObjectName = options.manifestObjectName ?? DEFAULT_MANIFEST_OBJECT_NAME;
  const sqliteObjectName = options.sqliteObjectName ?? DEFAULT_SQLITE_OBJECT_NAME;
  const stagingBaseDir = options.stagingDir ?? tmpdir();

  const rawManifestText = await options.source.downloadText(manifestObjectName);
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(rawManifestText) as unknown;
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SnapshotIntegrityError(`Remote GCS manifest JSON is malformed: ${detail}`);
  }

  const parsedManifest = SnapshotManifestSchema.safeParse(rawManifest);
  if (!parsedManifest.success) {
    throw new SnapshotIntegrityError(
      `Remote GCS manifest failed schema validation: ${parsedManifest.error.message}`
    );
  }

  await mkdir(stagingBaseDir, { recursive: true });
  const candidateDir = await mkdtemp(join(stagingBaseDir, "paidmcp-gcs-bootstrap-"));
  const stagedSqlite = join(candidateDir, "bootstrap.sqlite");
  const stagedManifest = join(candidateDir, "bootstrap.manifest.json");
  let opened = false;
  try {
    await writeFile(stagedManifest, rawManifestText, "utf8");
    await options.source.downloadToFile(sqliteObjectName, stagedSqlite);
    const store = ReadOnlySnapshotStore.open(
      stagedSqlite,
      stagedManifest,
      options.snapshotSigningPublicKeyPem
    );
    opened = true;
    return { store, stagedDir: candidateDir };
  } finally {
    if (!opened) {
      await rm(candidateDir, { recursive: true, force: true });
    }
  }
}

export async function readLocalManifestSha(manifestPath: string): Promise<string> {
  const raw = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  return SnapshotManifestSchema.parse(raw).sqliteSha256;
}
