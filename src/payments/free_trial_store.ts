import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Firestore } from "@google-cloud/firestore";

export const FREE_TRIAL_BEARER_TOKEN = "tradecheck_trial";
export const LEGACY_FREE_TRIAL_BEARER_TOKEN = "pmcp_trial";
export const FREE_TRIAL_MAX_TOOL_PRICE_USD = 0.49;

export function isFreeTrialBearerToken(token: string): boolean {
  return token === FREE_TRIAL_BEARER_TOKEN || token === LEGACY_FREE_TRIAL_BEARER_TOKEN;
}

const MAX_IN_MEMORY_TRIAL_BUCKETS = 10_000;
const VALID_IP_CANDIDATE = /^[0-9a-fA-F:.]{2,64}$/;

export interface ConsumeTrialInput {
  readonly clientIp: string;
  readonly toolName: string;
  readonly priceUsd: number;
  readonly dailyIpLimit: number;
  readonly globalDailyCap: number;
  readonly precheck?: () => void;
}

export type ConsumeTrialResult =
  | {
      readonly ok: true;
      readonly trialRemaining: number;
      readonly dailyLimit: number;
      readonly settlementId: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface FreeTrialStore {
  consumeTrialCall(input: ConsumeTrialInput): Promise<ConsumeTrialResult>;
}

function readFirstHeaderValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === "string") {
    const trimmed = raw[0].trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function sanitizeIpCandidate(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const candidate = raw.split(",")[0]?.trim() ?? "";
  return VALID_IP_CANDIDATE.test(candidate) ? candidate : undefined;
}

export function extractClientIp(req: IncomingMessage): string {
  const realIp = sanitizeIpCandidate(readFirstHeaderValue(req, "x-real-ip"));
  if (realIp) {
    return realIp;
  }
  const forwardedIp = sanitizeIpCandidate(readFirstHeaderValue(req, "x-forwarded-for"));
  if (forwardedIp) {
    return forwardedIp;
  }
  const remoteAddress = req.socket?.remoteAddress?.trim();
  return remoteAddress && remoteAddress.length > 0 ? remoteAddress : "unknown";
}

function utcDateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function hashClientIpForDay(dayKey: string, clientIp: string): string {
  return createHash("sha256").update(`${dayKey}:${clientIp}`, "utf8").digest("hex");
}

function validateTrialEligibility(input: ConsumeTrialInput): string | null {
  if (!Number.isInteger(input.dailyIpLimit) || input.dailyIpLimit <= 0) {
    return "Free trial sandbox is disabled on this server.";
  }
  if (input.priceUsd > FREE_TRIAL_MAX_TOOL_PRICE_USD) {
    return "Free trial applies to single-item tools (< $0.50) only. Bulk tools require x402, Stripe MPP, or a paid Bearer API key.";
  }
  return null;
}

export class InMemoryFreeTrialStore implements FreeTrialStore {
  private readonly nowFn: () => number;
  private readonly ipCounts = new Map<string, number>();
  private readonly globalCounts = new Map<string, number>();

  constructor(options?: { readonly nowFn?: () => number }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  async consumeTrialCall(input: ConsumeTrialInput): Promise<ConsumeTrialResult> {
    const ineligibleReason = validateTrialEligibility(input);
    if (ineligibleReason) {
      return { ok: false, reason: ineligibleReason };
    }

    const dayKey = utcDateKey(this.nowFn());
    const globalUsed = this.globalCounts.get(dayKey) ?? 0;
    if (globalUsed >= input.globalDailyCap) {
      return {
        ok: false,
        reason:
          "Global free trial capacity for today has been reached. Upgrade instantly with a $10 Credit Pack, $29/mo Pro key, x402, or Stripe MPP.",
      };
    }

    const ipHash = hashClientIpForDay(dayKey, input.clientIp);
    const ipBucketKey = `${dayKey}:${ipHash}`;
    const ipUsed = this.ipCounts.get(ipBucketKey) ?? 0;
    if (ipUsed >= input.dailyIpLimit) {
      return {
        ok: false,
        reason: `Daily free trial limit (${input.dailyIpLimit} calls/day) reached. Upgrade instantly with a $10 Credit Pack (250 calls) or $29/mo Pro key (1,500 calls/mo).`,
      };
    }
    input.precheck?.();

    if (this.ipCounts.size >= MAX_IN_MEMORY_TRIAL_BUCKETS) {
      this.ipCounts.clear();
    }

    const nextIpUsed = ipUsed + 1;
    this.ipCounts.set(ipBucketKey, nextIpUsed);
    this.globalCounts.set(dayKey, globalUsed + 1);

    return {
      ok: true,
      trialRemaining: input.dailyIpLimit - nextIpUsed,
      dailyLimit: input.dailyIpLimit,
      settlementId: `trial_${ipHash.slice(0, 10)}_${randomUUID().slice(0, 8)}`,
    };
  }
}

export class FirestoreFreeTrialStore implements FreeTrialStore {
  private readonly firestore: Firestore;
  private readonly collectionName: string;
  private readonly nowFn: () => number;

  constructor(options?: {
    readonly firestore?: Firestore;
    readonly projectId?: string;
    readonly collectionName?: string;
    readonly nowFn?: () => number;
  }) {
    this.firestore =
      options?.firestore ??
      new Firestore(options?.projectId ? { projectId: options.projectId } : undefined);
    this.collectionName = options?.collectionName ?? "free_trial_usage";
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  async consumeTrialCall(input: ConsumeTrialInput): Promise<ConsumeTrialResult> {
    const ineligibleReason = validateTrialEligibility(input);
    if (ineligibleReason) {
      return { ok: false, reason: ineligibleReason };
    }

    const nowMs = this.nowFn();
    const dayKey = utcDateKey(nowMs);
    const ipHash = hashClientIpForDay(dayKey, input.clientIp);
    const globalRef = this.firestore.collection(this.collectionName).doc(`global_${dayKey}`);
    const ipRef = this.firestore.collection(this.collectionName).doc(`ip_${dayKey}_${ipHash}`);

    return this.firestore.runTransaction(async (tx) => {
      const [globalSnap, ipSnap] = await Promise.all([tx.get(globalRef), tx.get(ipRef)]);
      const globalUsed = Number(globalSnap.data()?.["count"] ?? 0);
      if (globalUsed >= input.globalDailyCap) {
        return {
          ok: false,
          reason:
            "Global free trial capacity for today has been reached. Upgrade instantly with a $10 Credit Pack, $29/mo Pro key, x402, or Stripe MPP.",
        } as const;
      }

      const ipUsed = Number(ipSnap.data()?.["count"] ?? 0);
      if (ipUsed >= input.dailyIpLimit) {
        return {
          ok: false,
          reason: `Daily free trial limit (${input.dailyIpLimit} calls/day) reached. Upgrade instantly with a $10 Credit Pack (250 calls) or $29/mo Pro key (1,500 calls/mo).`,
        } as const;
      }
      input.precheck?.();

      const nowIso = new Date(nowMs).toISOString();
      const nextIpUsed = ipUsed + 1;
      tx.set(
        globalRef,
        {
          dayKey,
          count: globalUsed + 1,
          updatedAtUtc: nowIso,
        },
        { merge: true }
      );
      tx.set(
        ipRef,
        {
          dayKey,
          ipHash,
          count: nextIpUsed,
          lastToolName: input.toolName,
          updatedAtUtc: nowIso,
        },
        { merge: true }
      );

      return {
        ok: true,
        trialRemaining: input.dailyIpLimit - nextIpUsed,
        dailyLimit: input.dailyIpLimit,
        settlementId: `trial_${ipHash.slice(0, 10)}_${randomUUID().slice(0, 8)}`,
      } as const;
    });
  }
}
