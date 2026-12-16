import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { Firestore } from "@google-cloud/firestore";

export const FREE_TRIAL_BEARER_TOKEN = "tariffbench_trial";
export const LEGACY_FREE_TRIAL_BEARER_TOKEN = "pmcp_trial";
export const LEGACY_FREE_TRIAL_BEARER_TOKENS = new Set<string>([
  "tradecheck_trial",
  LEGACY_FREE_TRIAL_BEARER_TOKEN,
]);
export const FREE_TRIAL_MAX_TOOL_PRICE_USD = 0.49;

export function isFreeTrialBearerToken(token: string): boolean {
  return token === FREE_TRIAL_BEARER_TOKEN || LEGACY_FREE_TRIAL_BEARER_TOKENS.has(token);
}

const MAX_IN_MEMORY_TRIAL_BUCKETS = 10_000;
const VALID_IP_CANDIDATE = /^[0-9a-fA-F:.]{2,64}$/;
const EPHEMERAL_DEFAULT_IP_PEPPER = randomBytes(32).toString("hex");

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

function sanitizeSingleIpCandidate(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes(",")) {
    return undefined;
  }
  return VALID_IP_CANDIDATE.test(trimmed) && isIP(trimmed) !== 0 ? trimmed : undefined;
}

export function extractClientIp(
  req: IncomingMessage,
  options?: { readonly trustEdgeHeaders?: boolean }
): string {
  if (options?.trustEdgeHeaders === true) {
    const cfConnectingIp = sanitizeSingleIpCandidate(readFirstHeaderValue(req, "cf-connecting-ip"));
    if (cfConnectingIp) {
      return cfConnectingIp;
    }
    const realIp = sanitizeSingleIpCandidate(readFirstHeaderValue(req, "x-real-ip"));
    if (realIp) {
      return realIp;
    }
  }
  const remoteAddress = req.socket?.remoteAddress?.trim();
  return remoteAddress && remoteAddress.length > 0 ? remoteAddress : "unknown";
}

function expandIpv6Groups(ip: string): string[] | null {
  const withoutZone = ip.split("%")[0] ?? ip;
  const halves = withoutZone.split("::");
  if (halves.length > 2) {
    return null;
  }
  const parsePart = (part: string): string[] | null => {
    if (!part) {
      return [];
    }
    const pieces = part.split(":");
    const groups: string[] = [];
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      if (piece.includes(".")) {
        if (i !== pieces.length - 1) {
          return null;
        }
        const octets = piece.split(".");
        if (octets.length !== 4 || octets.some((o) => !/^\d+$/.test(o) || Number(o) > 255)) {
          return null;
        }
        const hi = ((Number(octets[0]) << 8) | Number(octets[1])).toString(16);
        const lo = ((Number(octets[2]) << 8) | Number(octets[3])).toString(16);
        groups.push(hi, lo);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(piece)) {
        groups.push(piece.toLowerCase().replace(/^0+/, "") || "0");
      } else {
        return null;
      }
    }
    return groups;
  };
  const left = parsePart(halves[0] ?? "");
  if (!left) {
    return null;
  }
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1] ?? "");
  if (!right) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }
  return [...left, ...Array<string>(missing).fill("0"), ...right];
}

export function normalizeClientIpForSandbox(rawIp: string): string {
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed === "unknown") {
    return "unknown";
  }
  const strippedZone = trimmed.split("%")[0] ?? trimmed;
  if (strippedZone.toLowerCase().startsWith("::ffff:")) {
    const mappedV4 = strippedZone.slice("::ffff:".length);
    if (isIP(mappedV4) === 4) {
      return mappedV4;
    }
  }
  if (isIP(strippedZone) === 6) {
    const groups = expandIpv6Groups(strippedZone);
    if (groups) {
      return `${groups[0]}:${groups[1]}:${groups[2]}:${groups[3]}::/64`;
    }
  }
  return strippedZone.toLowerCase();
}

export function hashClientIpDaily(
  rawIp: string,
  dayKey: string,
  pepper: string = EPHEMERAL_DEFAULT_IP_PEPPER
): string {
  const normalizedIp = normalizeClientIpForSandbox(rawIp);
  const dailyKey = createHmac("sha256", pepper).update(dayKey, "utf8").digest();
  return createHmac("sha256", dailyKey).update(normalizedIp, "utf8").digest("hex");
}

function utcDateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function validateTrialEligibility(input: ConsumeTrialInput): string | null {
  if (!Number.isInteger(input.dailyIpLimit) || input.dailyIpLimit <= 0) {
    return "Free trial sandbox is disabled on this server.";
  }
  if (
    input.toolName.endsWith("_batch") ||
    input.toolName.includes("_batch_") ||
    input.priceUsd > FREE_TRIAL_MAX_TOOL_PRICE_USD
  ) {
    return "Free trial is limited to single-item tools (< $0.50); batch tools require x402, Stripe MPP, or a paid Bearer API key.";
  }
  return null;
}

export class InMemoryFreeTrialStore implements FreeTrialStore {
  private readonly nowFn: () => number;
  private readonly ipPepper: string;
  private readonly ipCounts = new Map<string, number>();
  private readonly globalCounts = new Map<string, number>();

  constructor(options?: { readonly nowFn?: () => number; readonly ipPepper?: string }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.ipPepper = options?.ipPepper ?? EPHEMERAL_DEFAULT_IP_PEPPER;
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

    const ipHash = hashClientIpDaily(input.clientIp, dayKey, this.ipPepper);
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
  private readonly ipPepper: string;

  constructor(options?: {
    readonly firestore?: Firestore;
    readonly projectId?: string;
    readonly collectionName?: string;
    readonly nowFn?: () => number;
    readonly ipPepper?: string;
  }) {
    this.firestore =
      options?.firestore ??
      new Firestore(options?.projectId ? { projectId: options.projectId } : undefined);
    this.collectionName = options?.collectionName ?? "free_trial_usage";
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.ipPepper = options?.ipPepper ?? EPHEMERAL_DEFAULT_IP_PEPPER;
  }

  async consumeTrialCall(input: ConsumeTrialInput): Promise<ConsumeTrialResult> {
    const ineligibleReason = validateTrialEligibility(input);
    if (ineligibleReason) {
      return { ok: false, reason: ineligibleReason };
    }

    const nowMs = this.nowFn();
    const dayKey = utcDateKey(nowMs);
    const ipHash = hashClientIpDaily(input.clientIp, dayKey, this.ipPepper);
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
