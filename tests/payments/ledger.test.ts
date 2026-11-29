import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppendOnlySettlementLedger,
  SettlementLedgerRecordSchema,
  type GcsObjectWriter,
} from "../../src/payments/ledger.js";

describe("AppendOnlySettlementLedger", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("appends strict zero-PII JSONL lines locally and writes immutable GCS objects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-ledger-"));
    dirs.push(dir);
    const localPath = join(dir, "settlements.jsonl");

    const gcsWrites: Array<{ path: string; content: string }> = [];
    const gcsWriter: GcsObjectWriter = {
      writeImmutableObject: vi.fn(async (objectPath: string, content: string) => {
        gcsWrites.push({ path: objectPath, content });
      }),
    };

    const fixedDate = new Date("2026-11-29T20:40:00.000Z");
    const ledger = new AppendOnlySettlementLedger({
      localPath,
      gcsWriter,
      nowFn: () => fixedDate,
    });

    const first = await ledger.record({
      rail: "x402",
      settlementId: "0xtx_001",
      packId: "tariff",
      toolName: "tariff_lookup",
      amountUsd: 0.03,
      snapshotSha256: "a".repeat(64),
      requestSha256: "b".repeat(64),
    });

    const second = await ledger.record({
      rail: "stripe_mpp",
      settlementId: "pi_002",
      packId: "planning",
      toolName: "gpdo_class_a_rear_extension",
      amountUsd: 0.03,
      snapshotSha256: "a".repeat(64),
      requestSha256: "c".repeat(64),
    });

    const lines = readFileSync(localPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(SettlementLedgerRecordSchema.parse(JSON.parse(lines[0]!))).toEqual(first);
    expect(SettlementLedgerRecordSchema.parse(JSON.parse(lines[1]!))).toEqual(second);

    expect(gcsWrites).toHaveLength(2);
    expect(gcsWrites[0]?.path).toBe(`ledger/2026/11/29/${first.eventId}.jsonl`);
    expect(gcsWrites[1]?.path).toBe(`ledger/2026/11/29/${second.eventId}.jsonl`);
  });
});
