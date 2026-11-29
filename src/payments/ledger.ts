import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Storage } from "@google-cloud/storage";
import { z } from "zod";
import { PackIdSchema } from "../config.js";

export const SettlementLedgerRecordSchema = z
  .object({
    eventId: z.string().uuid(),
    recordedAtUtc: z.string().datetime(),
    rail: z.enum(["x402", "stripe_mpp", "mcp_marketplace_key"]),
    settlementId: z.string().min(1),
    packId: z.union([PackIdSchema, z.literal("custom")]),
    toolName: z.string().min(1),
    amountUsd: z.number().positive(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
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
  private readonly localPath: string;
  private readonly gcsWriter: GcsObjectWriter | null;
  private readonly nowFn: () => Date;

  constructor(options: {
    readonly localPath: string;
    readonly gcsBucket?: string;
    readonly gcsWriter?: GcsObjectWriter;
    readonly nowFn?: () => Date;
  }) {
    this.localPath = options.localPath;
    this.gcsWriter =
      options.gcsWriter ?? (options.gcsBucket ? createZeroRetryGcsWriter(options.gcsBucket) : null);
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  async record(entry: SettlementLedgerInput): Promise<SettlementLedgerRecord> {
    const now = this.nowFn();
    const record = SettlementLedgerRecordSchema.parse({
      ...entry,
      eventId: randomUUID(),
      recordedAtUtc: now.toISOString(),
    });

    const line = `${JSON.stringify(record)}\n`;
    await mkdir(dirname(this.localPath), { recursive: true });
    await appendFile(this.localPath, line, { encoding: "utf8", mode: 0o600 });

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
