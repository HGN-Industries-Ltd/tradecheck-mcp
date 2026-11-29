import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@google-cloud/storage";
import {
  ReadOnlySnapshotStore,
  SnapshotIntegrityError,
  SnapshotManifestSchema,
  type SnapshotManifest,
} from "./snapshot_store.js";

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

export class GcsSnapshotRefresher {
  private readonly source: GcsSnapshotSource;
  private readonly store: ReadOnlySnapshotStore;
  private readonly targetSqlitePath: string;
  private readonly targetManifestPath: string;
  private readonly manifestObjectName: string;
  private readonly sqliteObjectName: string;

  constructor(options: {
    readonly source: GcsSnapshotSource;
    readonly store: ReadOnlySnapshotStore;
    readonly targetSqlitePath: string;
    readonly targetManifestPath: string;
    readonly manifestObjectName?: string;
    readonly sqliteObjectName?: string;
  }) {
    this.source = options.source;
    this.store = options.store;
    this.targetSqlitePath = options.targetSqlitePath;
    this.targetManifestPath = options.targetManifestPath;
    this.manifestObjectName = options.manifestObjectName ?? "snapshot_manifest.json";
    this.sqliteObjectName = options.sqliteObjectName ?? "paidmcp_latest.sqlite";
  }

  async syncOnce(): Promise<SnapshotSyncResult> {
    const rawManifestText = await this.source.downloadText(this.manifestObjectName);
    const parsedManifest = SnapshotManifestSchema.safeParse(JSON.parse(rawManifestText) as unknown);
    if (!parsedManifest.success) {
      throw new SnapshotIntegrityError(
        `Remote GCS manifest failed schema validation: ${parsedManifest.error.message}`
      );
    }

    const remoteManifest: SnapshotManifest = parsedManifest.data;
    const currentSha = this.store.getMetadata().sqliteSha256;
    if (remoteManifest.sqliteSha256 === currentSha) {
      return { updated: false, activeSha256: currentSha };
    }

    const stagingDir = await mkdtemp(join(tmpdir(), "paidmcp-gcs-sync-"));
    const stagedSqlite = join(stagingDir, "candidate.sqlite");
    const stagedManifest = join(stagingDir, "candidate.manifest.json");
    try {
      await writeFile(stagedManifest, rawManifestText, "utf8");
      await this.source.downloadToFile(this.sqliteObjectName, stagedSqlite);

      // Verify candidate integrity before overwriting live target files.
      const probe = ReadOnlySnapshotStore.open(stagedSqlite, stagedManifest);
      probe.close();

      await copyFile(stagedSqlite, this.targetSqlitePath);
      await copyFile(stagedManifest, this.targetManifestPath);
      this.store.swapFromVerifiedFiles(this.targetSqlitePath, this.targetManifestPath);

      return {
        updated: true,
        activeSha256: this.store.getMetadata().sqliteSha256,
      };
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  }
}

export async function readLocalManifestSha(manifestPath: string): Promise<string> {
  const raw = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  return SnapshotManifestSchema.parse(raw).sqliteSha256;
}
