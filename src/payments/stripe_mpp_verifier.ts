import { randomBytes } from "node:crypto";
import Stripe from "stripe";
import { Mppx, Store, stripe as mppxStripe } from "mppx/server";
import { prefersHtmlResponse } from "../server/http_server.js";
import { canonicalizeJson, sha256Hex } from "../tools/error_sanitizer.js";
import {
  STRIPE_MPP_MIN_AMOUNT_USD,
  type Http402Challenge,
  type VerificationOutcome,
} from "./types.js";

export interface StripeMppChallengeResult {
  readonly wwwAuthenticate: string;
  readonly challenge: Extract<Http402Challenge, { rail: "stripe_mpp" }>;
}

export interface StripeMppVerificationResult {
  readonly outcome: VerificationOutcome;
  readonly paymentReceiptHeader?: string;
  readonly settledAmountUsd?: number;
}

export type MppxChargeOutcome =
  | { readonly status: 402; readonly challenge: Response }
  | { readonly status: 200; readonly withReceipt: (response: Response) => Response };

export type MppxChargeFactory = (params: {
  amount: string;
  currency: string;
  decimals: number;
  description: string;
}) => (request: Request) => Promise<MppxChargeOutcome>;

export interface StripeMppVerifierOptions {
  readonly secretKey: string;
  readonly profileId: string;
  readonly mppSecretKey: string;
  readonly browserCheckoutUrl: string;
  readonly stripeClient?: Stripe;
  readonly chargeFactory?: MppxChargeFactory;
  readonly tempoDepositAddress?: string;
  readonly mppxStore?: Store.AtomicStore;
  readonly nowFn?: () => number;
}

const STRIPE_SPT_IN_FLIGHT_TTL_MS = 120_000;
const MPP_CHALLENGE_TTL_MS = 300_000;

interface StripeSptReplayRecord {
  readonly status: "in_flight" | "settled";
  readonly claimedAtMs?: number;
  readonly settlementId?: string;
  readonly settledAtMs?: number;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return undefined;
  }
  try {
    const value = JSON.parse(trimmed) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch (err: unknown) {
    if (err instanceof SyntaxError) {
      return undefined;
    }
    throw err;
  }
}

export function extractCanonicalMppReplayKey(authorizationHeader: string): string {
  const match = /^payment\s+(.+)$/i.exec(authorizationHeader.trim());
  const rawCredential = (match?.[1] ?? authorizationHeader).trim();
  const decodedStr = rawCredential.startsWith("{")
    ? rawCredential
    : Buffer.from(rawCredential, "base64url").toString("utf8");
  const obj = parseJsonObjectSafe(decodedStr);
  if (obj !== undefined) {
    const payload =
      typeof obj["payload"] === "object" && obj["payload"] !== null && !Array.isArray(obj["payload"])
        ? (obj["payload"] as Record<string, unknown>)
        : undefined;
    const candidateId =
      typeof payload?.["spt"] === "string"
        ? `spt:${payload["spt"].trim()}`
        : typeof payload?.["signature"] === "string"
          ? `sig:${payload["signature"].trim()}`
          : typeof payload?.["hash"] === "string"
            ? `hash:${payload["hash"].trim().toLowerCase()}`
            : typeof obj["id"] === "string"
              ? `id:${obj["id"].trim()}`
              : `json:${canonicalizeJson(obj)}`;
    return `stripe_spt_replay:${sha256Hex(candidateId)}`;
  }
  return `stripe_spt_replay:${sha256Hex(`opaque:${rawCredential}`)}`;
}

export const STRIPE_CLIENT_TIMEOUT_MS = 5_000;
export const STRIPE_TEMPO_MIN_AMOUNT_USD = 0.01;
export { STRIPE_MPP_MIN_AMOUNT_USD };

export function effectiveStripeMppAmountUsd(amountUsd: number): number {
  return Math.max(amountUsd, STRIPE_MPP_MIN_AMOUNT_USD);
}

export function createZeroRetryStripeClient(secretKey: string): Stripe {
  return new Stripe(secretKey, {
    maxNetworkRetries: 0,
    timeout: STRIPE_CLIENT_TIMEOUT_MS,
  });
}

function parseReceiptMetadata(receiptHeader: string): {
  readonly settlementId: string;
  readonly method?: string;
} {
  const decoded = parseJsonObjectSafe(Buffer.from(receiptHeader, "base64url").toString("utf8"));
  if (decoded !== undefined) {
    const method = typeof decoded["method"] === "string" ? decoded["method"] : undefined;
    if (typeof decoded["reference"] === "string" && decoded["reference"].length > 0) {
      return { settlementId: decoded["reference"], ...(method ? { method } : {}) };
    }
    if (typeof decoded["id"] === "string" && decoded["id"].length > 0) {
      return { settlementId: decoded["id"], ...(method ? { method } : {}) };
    }
    if (method) {
      return { settlementId: `mpp_${receiptHeader.slice(0, 32)}`, method };
    }
  }
  return { settlementId: `mpp_${receiptHeader.slice(0, 32)}` };
}

export class StripeMppVerifier {
  readonly maxNetworkRetries = 0;
  private readonly profileId: string;
  private readonly browserCheckoutUrl: string;
  private readonly tempoDepositAddress: string | undefined;
  private readonly replayStore: Store.AtomicStore;
  private readonly nowFn: () => number;
  private readonly buildMppxHandler: (params: {
    readonly amountUsd: number;
    readonly toolName: string;
    readonly requestBinding?: string;
  }) => (request: Request) => Promise<MppxChargeOutcome>;

  constructor(options: StripeMppVerifierOptions) {
    this.profileId = options.profileId;
    this.browserCheckoutUrl = options.browserCheckoutUrl;
    this.tempoDepositAddress = options.tempoDepositAddress;
    this.replayStore = options.mppxStore ?? Store.memory();
    this.nowFn = options.nowFn ?? (() => Date.now());

    if (options.chargeFactory) {
      const injectedFactory = options.chargeFactory;
      this.buildMppxHandler = ({ amountUsd, toolName }) =>
        injectedFactory({
          amount: effectiveStripeMppAmountUsd(amountUsd).toFixed(2),
          currency: "usd",
          decimals: 2,
          description: `Tariffbench MCP ${toolName}`,
        });
    } else if (options.tempoDepositAddress) {
      const client = options.stripeClient ?? createZeroRetryStripeClient(options.secretKey);
      const machinePayments = mppxStripe.create({
        client,
        networkId: options.profileId,
        livemode: !options.secretKey.includes("_test_"),
        hostedFeePayer: true,
        depositAddresses: { tempo: options.tempoDepositAddress },
        store: this.replayStore,
      });
      const mppx = Mppx.create({
        methods: machinePayments.defaultMethods(),
        secretKey: options.mppSecretKey,
      });
      this.buildMppxHandler = ({ amountUsd, toolName, requestBinding }) => {
        const description = `Tariffbench MCP ${toolName}`;
        const tempoAmount = Math.max(amountUsd, STRIPE_TEMPO_MIN_AMOUNT_USD).toFixed(2);
        const cardAmount = effectiveStripeMppAmountUsd(amountUsd).toFixed(2);
        const expires = new Date(this.nowFn() + MPP_CHALLENGE_TTL_MS).toISOString();
        const externalId = sha256Hex(
          `${toolName}|${requestBinding ?? ""}|${cardAmount}|${randomBytes(8).toString("hex")}`
        ).slice(0, 32);
        const meta = requestBinding ? { requestBinding } : undefined;
        return mppx.compose(
          [
            "tempo/charge",
            {
              amount: tempoAmount,
              description,
              expires,
              ...(meta ? { meta } : {}),
            },
          ],
          [
            "stripe/charge",
            {
              amount: cardAmount,
              description,
              expires,
              externalId,
              ...(meta ? { meta } : {}),
            },
          ]
        ) as (request: Request) => Promise<MppxChargeOutcome>;
      };
    } else {
      const client = options.stripeClient ?? createZeroRetryStripeClient(options.secretKey);
      const sptMethod = mppxStripe.spt({
        client,
        networkId: options.profileId,
        paymentMethodTypes: ["card"],
        store: this.replayStore,
      });
      const mppx = Mppx.create({
        methods: [sptMethod],
        secretKey: options.mppSecretKey,
      });
      this.buildMppxHandler = ({ amountUsd, toolName, requestBinding }) => {
        const amount = effectiveStripeMppAmountUsd(amountUsd).toFixed(2);
        const expires = new Date(this.nowFn() + MPP_CHALLENGE_TTL_MS).toISOString();
        const externalId = sha256Hex(
          `${toolName}|${requestBinding ?? ""}|${amount}|${randomBytes(8).toString("hex")}`
        ).slice(0, 32);
        return mppx.charge({
          amount,
          currency: "usd",
          decimals: 2,
          description: `Tariffbench MCP ${toolName}`,
          expires,
          externalId,
          ...(requestBinding ? { meta: { requestBinding } } : {}),
        }) as (request: Request) => Promise<MppxChargeOutcome>;
      };
    }
  }

  isBrowserHtmlRequest(acceptHeader: string | undefined): boolean {
    return prefersHtmlResponse(acceptHeader);
  }

  getBrowserCheckoutRedirectUrl(toolName?: string): string {
    const url = new URL(this.browserCheckoutUrl);
    url.searchParams.set("source", "mcp_browser");
    if (toolName) {
      url.searchParams.set("tool", toolName);
    }
    return url.toString();
  }

  async buildChallengeHeader(params: {
    readonly amountUsd: number;
    readonly toolName: string;
    readonly requestUrl: string;
    readonly requestBinding?: string;
  }): Promise<StripeMppChallengeResult> {
    const effectiveAmountUsd = effectiveStripeMppAmountUsd(params.amountUsd);
    const handler = this.buildMppxHandler({
      amountUsd: params.amountUsd,
      toolName: params.toolName,
      ...(params.requestBinding ? { requestBinding: params.requestBinding } : {}),
    });

    const outcome = await handler(new Request(params.requestUrl, { method: "POST" }));
    if (outcome.status !== 402) {
      throw new Error("Expected HTTP 402 challenge from Stripe MPP handler for unauthenticated request.");
    }
    const wwwAuthenticate = outcome.challenge.headers.get("www-authenticate");
    if (!wwwAuthenticate) {
      throw new Error("Stripe MPP challenge response omitted WWW-Authenticate header.");
    }

    return {
      wwwAuthenticate,
      challenge: {
        rail: "stripe_mpp",
        amountUsd: effectiveAmountUsd,
        profileId: this.profileId,
        browserCheckoutUrl: this.getBrowserCheckoutRedirectUrl(params.toolName),
        ...(this.tempoDepositAddress
          ? {
              tempoEnabled: true,
              tempoAmountUsd: params.amountUsd,
              tempoDepositAddress: this.tempoDepositAddress,
            }
          : {}),
      },
    };
  }

  async verifySharedPaymentToken(
    authorizationHeader: string,
    params: {
      readonly amountUsd: number;
      readonly toolName: string;
      readonly requestUrl: string;
      readonly requestBinding?: string;
      readonly signal?: AbortSignal;
    }
  ): Promise<StripeMppVerificationResult> {
    if (params.signal?.aborted) {
      throw params.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }

    const trimmed = authorizationHeader.trim();
    if (!trimmed.toLowerCase().startsWith("payment ")) {
      return {
        outcome: {
          ok: false,
          rail: "stripe_mpp",
          reason: "Authorization header must use the HTTP Payment scheme.",
        },
      };
    }

    const handler = this.buildMppxHandler({
      amountUsd: params.amountUsd,
      toolName: params.toolName,
      ...(params.requestBinding ? { requestBinding: params.requestBinding } : {}),
    });

    const replayKey = extractCanonicalMppReplayKey(trimmed);
    const nowMs = this.nowFn();
    const claimed = await this.replayStore.update(replayKey, (current) => {
      const record = current as StripeSptReplayRecord | null;
      if (
        record &&
        (record.status === "settled" ||
          (record.status === "in_flight" &&
            typeof record.claimedAtMs === "number" &&
            nowMs - record.claimedAtMs <= STRIPE_SPT_IN_FLIGHT_TTL_MS))
      ) {
        return { op: "noop", result: false };
      }
      return {
        op: "set",
        value: { status: "in_flight", claimedAtMs: nowMs } satisfies StripeSptReplayRecord,
        result: true,
      };
    });
    if (!claimed) {
      return {
        outcome: {
          ok: false,
          rail: "stripe_mpp",
          reason: "Replayed or duplicate Stripe MPP payment credential.",
        },
      };
    }

    let settled = false;
    let shouldReleaseInFlight = false;
    try {
      const outcome = await handler(
        new Request(params.requestUrl, {
          method: "POST",
          headers: { Authorization: trimmed },
          ...(params.signal ? { signal: params.signal } : {}),
        })
      );

      if (outcome.status !== 200) {
        shouldReleaseInFlight = outcome.status === 402;
        if (outcome.challenge.body && !outcome.challenge.bodyUsed) {
          await outcome.challenge.body.cancel();
        }
        return {
          outcome: {
            ok: false,
            rail: "stripe_mpp",
            reason: "Stripe MPP payment verification failed",
          },
        };
      }

      const receiptResponse = outcome.withReceipt(new Response(null, { status: 200 }));
      const paymentReceiptHeader = receiptResponse.headers.get("payment-receipt");
      if (!paymentReceiptHeader) {
        throw new Error("Stripe MPP verified payment without emitting Payment-Receipt header.");
      }

      const receiptMeta = parseReceiptMetadata(paymentReceiptHeader);
      const settledAmountUsd =
        receiptMeta.method === "tempo"
          ? params.amountUsd
          : effectiveStripeMppAmountUsd(params.amountUsd);

      await this.replayStore.update(replayKey, () => ({
        op: "set",
        value: {
          status: "settled",
          settlementId: receiptMeta.settlementId,
          settledAtMs: this.nowFn(),
        } satisfies StripeSptReplayRecord,
        result: undefined,
      }));
      settled = true;

      return {
        outcome: {
          ok: true,
          rail: "stripe_mpp",
          settlementId: receiptMeta.settlementId,
        },
        paymentReceiptHeader,
        settledAmountUsd,
      };
    } finally {
      if (!settled && shouldReleaseInFlight) {
        try {
          await this.replayStore.update(replayKey, (current) => {
            const record = current as StripeSptReplayRecord | null;
            if (record?.status === "in_flight") {
              return { op: "delete", result: undefined };
            }
            return { op: "noop", result: undefined };
          });
        } catch (cleanupErr: unknown) {
          const message = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          process.stderr.write(
            `${JSON.stringify({ severity: "ERROR", event: "stripe_mpp_replay_release_failed", error: message })}\n`
          );
        }
      }
    }
  }
}
