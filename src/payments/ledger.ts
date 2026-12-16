import { randomUUID } from "node:crypto";
import { appendFile, mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Storage } from "@google-cloud/storage";
import { z } from "zod";
import { PackIdSchema } from "../config.js";

export const DEFAULT_MAX_LOCAL_LEDGER_BYTES = 10 * 1024 * 1024;

export const SettlementLedgerRecordSchema = z
  .object({
    eventId: z.string().uuid(),
    recordedAtUtc: z.string().datetime(),
    rail: z.enum(["x402", "stripe_mpp", "mcp_marketplace_key", "bearer_api_key"]),
    settlementId: z.string().min(1),
    packId: z.union([PackIdSchema, z.literal("custom")]),
    toolName: z.string().min(1),
    amountUsd: z.number().positive(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    asset: z.string().min(1).optional(),
    network: z.string().min(1).optional(),
    atomicAmount: z.string().regex(/^\d+$/).optional(),
    payTo: z.string().min(1).optional(),
    amountGbp: z.number().nonnegative().optional(),
    fxUsdToGbp: z.number().positive().optional(),
    fxSource: z.string().min(1).optional(),
    fxQuotedAtUtc: z.string().datetime().optional(),
    ukTaxTreatment: z.enum(["cryptoasset_disposal", "loan_relationship"]).optional(),
  })
  .strict();

export type SettlementLedgerRecord = z.infer<typeof SettlementLedgerRecordSchema>;

export type SettlementLedgerInput = Omit<SettlementLedgerRecord, "eventId" | "recordedAtUtc">;

export interface GcsObjectWriter {
  writeImmutableObject(objectPath: string, content: string): Promise<void>;
}

export function createZeroRetryGcsWriter(bucketName: string): GcsObjectWriter {
  const storage = new Storage({
    retryOptions: {
      autoRetry: false,
      maxRetries: 0,
    },
  });
  const bucket = storage.bucket(bucketName);
  return {
    async writeImmutableObject(objectPath: string, content: string): Promise<void> {
      await bucket.file(objectPath).save(content, {
        contentType: "application/x-ndjson",
        resumable: false,
        preconditionOpts: { ifGenerationMatch: 0 },
      });
    },
  };
}

export class AppendOnlySettlementLedger {
  private readonly localPath: string | null;
  private readonly maxLocalBytes: number;
  private readonly gcsWriter: GcsObjectWriter | null;
  private readonly nowFn: () => Date;
  private localDirReady: Promise<void> | null = null;
  private localBytes: number | null = null;
  private localWriteChain: Promise<void> = Promise.resolve();

  constructor(options: {
    readonly localPath?: string;
    readonly gcsBucket?: string;
    readonly gcsWriter?: GcsObjectWriter;
    readonly maxLocalBytes?: number;
    readonly nowFn?: () => Date;
  }) {
    const trimmedLocal = options.localPath?.trim();
    this.localPath = trimmedLocal && trimmedLocal.length > 0 ? trimmedLocal : null;
    this.gcsWriter =
      options.gcsWriter ?? (options.gcsBucket ? createZeroRetryGcsWriter(options.gcsBucket) : null);

    if (!this.localPath && !this.gcsWriter) {
      throw new Error(
        "AppendOnlySettlementLedger requires at least one destination (localPath, gcsBucket, or gcsWriter)."
      );
    }

    const maxBytes = options.maxLocalBytes ?? DEFAULT_MAX_LOCAL_LEDGER_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new Error(`maxLocalBytes must be a positive integer; got ${maxBytes}.`);
    }
    this.maxLocalBytes = maxBytes;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  private ensureLocalDir(localPath: string): Promise<void> {
    if (!this.localDirReady) {
      this.localDirReady = mkdir(dirname(localPath), { recursive: true }).then(() => undefined);
    }
    return this.localDirReady;
  }

  private async appendBoundedLocal(localPath: string, line: string): Promise<void> {
    await this.ensureLocalDir(localPath);
    if (this.localBytes === null) {
      try {
        const info = await stat(localPath);
        this.localBytes = info.size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          this.localBytes = 0;
        } else {
          throw err;
        }
      }
    }

    const lineBytes = Buffer.byteLength(line, "utf8");
    if (this.localBytes + lineBytes > this.maxLocalBytes) {
      await writeFile(localPath, line, { encoding: "utf8", mode: 0o600 });
      this.localBytes = lineBytes;
      return;
    }

    await appendFile(localPath, line, { encoding: "utf8", mode: 0o600 });
    this.localBytes += lineBytes;
  }

  async record(entry: SettlementLedgerInput): Promise<SettlementLedgerRecord> {
    const now = this.nowFn();
    const record = SettlementLedgerRecordSchema.parse({
      ...entry,
      eventId: randomUUID(),
      recordedAtUtc: now.toISOString(),
    });

    const line = `${JSON.stringify(record)}\n`;
    if (this.localPath) {
      const targetPath = this.localPath;
      const queued = this.localWriteChain.then(() => this.appendBoundedLocal(targetPath, line));
      this.localWriteChain = queued.catch(() => undefined);
      await queued;
    }

    if (this.gcsWriter) {
      const yyyy = String(now.getUTCFullYear());
      const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
      const dd = String(now.getUTCDate()).padStart(2, "0");
      const objectPath = `ledger/${yyyy}/${mm}/${dd}/${record.eventId}.jsonl`;
      await this.gcsWriter.writeImmutableObject(objectPath, line);
    }

    return record;
  }
}
