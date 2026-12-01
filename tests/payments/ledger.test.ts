import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppendOnlySettlementLedger,
  DEFAULT_MAX_LOCAL_LEDGER_BYTES,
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

    const third = await ledger.record({
      rail: "bearer_api_key",
      settlementId: "ak_003",
      packId: "tariff",
      toolName: "tariff_lookup",
      amountUsd: 0.03,
      snapshotSha256: "a".repeat(64),
      requestSha256: "d".repeat(64),
    });

    const lines = readFileSync(localPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(SettlementLedgerRecordSchema.parse(JSON.parse(lines[0]!))).toEqual(first);
    expect(SettlementLedgerRecordSchema.parse(JSON.parse(lines[1]!))).toEqual(second);
    expect(SettlementLedgerRecordSchema.parse(JSON.parse(lines[2]!))).toEqual(third);

    expect(gcsWrites).toHaveLength(3);
    expect(gcsWrites[0]?.path).toBe(`ledger/2026/11/29/${first.eventId}.jsonl`);
    expect(gcsWrites[1]?.path).toBe(`ledger/2026/11/29/${second.eventId}.jsonl`);
    expect(gcsWrites[2]?.path).toBe(`ledger/2026/11/29/${third.eventId}.jsonl`);
  });

  it("skips local /tmp writes when gcsWriter is active and localPath is omitted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-ledger-gcs-only-"));
    dirs.push(dir);
    const unusedLocalPath = join(dir, "should_not_exist.jsonl");

    const gcsWrites: Array<{ path: string; content: string }> = [];
    const gcsWriter: GcsObjectWriter = {
      writeImmutableObject: vi.fn(async (objectPath: string, content: string) => {
        gcsWrites.push({ path: objectPath, content });
      }),
    };

    const ledger = new AppendOnlySettlementLedger({
      gcsWriter,
      nowFn: () => new Date("2026-11-29T20:40:00.000Z"),
    });

    await ledger.record({
      rail: "x402",
      settlementId: "0xtx_gcs_only",
      packId: "tariff",
      toolName: "tariff_lookup",
      amountUsd: 0.03,
      snapshotSha256: "a".repeat(64),
      requestSha256: "b".repeat(64),
    });

    expect(gcsWrites).toHaveLength(1);
    expect(existsSync(unusedLocalPath)).toBe(false);
    expect(DEFAULT_MAX_LOCAL_LEDGER_BYTES).toBe(10 * 1024 * 1024);
  });

  it("bounds local ledger file growth to maxLocalBytes via rotation/truncation and rejects unconfigured destinations", async () => {
    expect(() => new AppendOnlySettlementLedger({})).toThrow();

    const dir = mkdtempSync(join(tmpdir(), "paidmcp-ledger-cap-"));
    dirs.push(dir);
    const localPath = join(dir, "capped.jsonl");

    const ledger = new AppendOnlySettlementLedger({
      localPath,
      maxLocalBytes: 600,
      nowFn: () => new Date("2026-11-29T20:40:00.000Z"),
    });

    for (let i = 0; i < 6; i += 1) {
      await ledger.record({
        rail: "x402",
        settlementId: `0xtx_cap_${i}`,
        packId: "tariff",
        toolName: "tariff_lookup",
        amountUsd: 0.03,
        snapshotSha256: "a".repeat(64),
        requestSha256: "b".repeat(64),
      });
    }

    const sizeBytes = statSync(localPath).size;
    expect(sizeBytes).toBeLessThanOrEqual(600);
    const lines = readFileSync(localPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0]!) as { settlementId: string }).settlementId).toBe("0xtx_cap_5");
  });
});
