import type { IncomingMessage } from "node:http";
import type { Store } from "mppx/server";
import {
  buildWwwAuthenticateResourceMetadataHeader,
  verifyOAuthJwtAccessToken,
} from "../auth/mcp_oauth.js";
import type { AppConfig } from "../config.js";
import { SnomedTerritoryLicenseError } from "../compliance/attributions.js";
import { CurrencyMismatchError } from "../packs/tariff/engine.js";
import type { PaymentGateContext, PaymentGateHandler, PaymentGateResult } from "../server/http_server.js";
import { SnapshotMissError } from "../storage/snapshot_store.js";
import { sha256Hex } from "../tools/error_sanitizer.js";
import { toolCallCreditCost, type ApiKeyStore } from "./api_key_store.js";
import {
  FREE_TRIAL_BEARER_TOKEN,
  FREE_TRIAL_MAX_TOOL_PRICE_USD,
  extractClientIp,
  isFreeTrialBearerToken,
  type FreeTrialStore,
} from "./free_trial_store.js";
import type { AppendOnlySettlementLedger, SettlementLedgerInput } from "./ledger.js";
import {
  MarketplaceLicenseVerifier,
  buildMarketplaceChallengeDescriptor,
} from "./marketplace_verifier.js";
import { StripeMppVerifier, effectiveStripeMppAmountUsd } from "./stripe_mpp_verifier.js";
import type { Http402Challenge } from "./types.js";
import type { X402ReplayStore } from "./x402_replay_store.js";
import { classifyUkStablecoinTaxTreatment } from "./x402_tax_ledger.js";
import {
  X402FacilitatorVerifier,
  buildX402ChallengeDescriptor,
  buildX402ChallengeHeader,
  buildX402Requirement,
  computeX402RequestBinding,
  extractSingleX402PaymentHeader,
  validateX402SignatureHeaderFormat,
} from "./x402_verifier.js";

export function isFirestoreContentionError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const rec = err as { code?: unknown; message?: unknown };
  if (typeof rec.code === "number" && (rec.code === 4 || rec.code === 8 || rec.code === 9 || rec.code === 10)) {
    return true;
  }
  const text = `${typeof rec.code === "string" ? rec.code : ""} ${typeof rec.message === "string" ? rec.message : ""}`.toUpperCase();
  return (
    text.includes("ABORTED") ||
    text.includes("DEADLINE_EXCEEDED") ||
    text.includes("RESOURCE_EXHAUSTED") ||
    text.includes("FAILED_PRECONDITION")
  );
}

class PrecheckMissLimiter {
  private readonly maxPerMin: number;
  private readonly windowMs = 60_000;
  private readonly buckets = new Map<string, number[]>();

  constructor(maxPerMin: number) {
    this.maxPerMin = Math.max(1, maxPerMin);
  }

  recordAndCheckAllowed(bucketKey: string, nowMs: number = Date.now()): boolean {
    if (this.buckets.size >= 10_000 && !this.buckets.has(bucketKey)) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) {
        this.buckets.delete(oldest);
      }
    }
    const cutoff = nowMs - this.windowMs;
    const recent = (this.buckets.get(bucketKey) ?? []).filter((ts) => ts > cutoff);
    recent.push(nowMs);
    this.buckets.set(bucketKey, recent);
    return recent.length <= this.maxPerMin;
  }
}

function resolveSingleX402Header(
  req: IncomingMessage
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false; readonly reason: string } {
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
    return extractSingleX402PaymentHeader(req.rawHeaders);
  }
  const sigHeader = req.headers["payment-signature"];
  const legacyHeader = req.headers["x-payment"];
  const values: string[] = [];
  for (const h of [sigHeader, legacyHeader]) {
    if (typeof h === "string") {
      values.push(h);
    } else if (Array.isArray(h)) {
      values.push(...h);
    }
  }
  if (values.length === 0) {
    return { ok: true, value: undefined };
  }
  if (values.length > 1) {
    return {
      ok: false,
      reason: "Duplicate or simultaneous Payment-Signature / X-Payment headers are forbidden.",
    };
  }
  if (values[0]!.includes(",")) {
    return { ok: false, reason: "Comma-merged x402 payment headers are forbidden." };
  }
  return { ok: true, value: values[0]! };
}

export interface HybridPaymentGateDeps {
  readonly config: AppConfig;
  readonly ledger: AppendOnlySettlementLedger;
  readonly x402Verifier?: X402FacilitatorVerifier;
  readonly x402ReplayStore?: X402ReplayStore;
  readonly stripeMppVerifier?: StripeMppVerifier;
  readonly marketplaceVerifier?: MarketplaceLicenseVerifier;
  readonly apiKeyStore?: ApiKeyStore;
  readonly freeTrialStore?: FreeTrialStore;
  readonly mppxStore?: Store.AtomicStore;
}

function readHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[0];
  }
  return undefined;
}

export function createHybridPaymentGate(deps: HybridPaymentGateDeps): PaymentGateHandler {
  const { config, ledger, apiKeyStore, freeTrialStore } = deps;
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const precheckMissLimiter = new PrecheckMissLimiter(config.PRECHECK_MISS_MAX_PER_MIN);

  const x402Verifier =
    deps.x402Verifier ??
    (config.X402_RECEIVER_ADDRESS
      ? new X402FacilitatorVerifier({
          facilitatorUrl: config.X402_FACILITATOR_URL,
          maxConcurrentSettlements: config.X402_SETTLEMENT_MAX_CONCURRENT,
          settlementLeaseMs: config.X402_SETTLEMENT_LEASE_MS,
          ...(deps.x402ReplayStore ? { replayStore: deps.x402ReplayStore } : {}),
        })
      : undefined);

  const stripeMppVerifier =
    deps.stripeMppVerifier ??
    (config.STRIPE_SECRET_KEY &&
    config.STRIPE_PROFILE_ID &&
    config.MPP_SECRET_KEY &&
    config.STRIPE_CHECKOUT_URL
      ? new StripeMppVerifier({
          secretKey: config.STRIPE_SECRET_KEY,
          profileId: config.STRIPE_PROFILE_ID,
          mppSecretKey: config.MPP_SECRET_KEY,
          browserCheckoutUrl: config.STRIPE_CHECKOUT_URL,
          ...(config.STRIPE_TEMPO_DEPOSIT_ADDRESS
            ? { tempoDepositAddress: config.STRIPE_TEMPO_DEPOSIT_ADDRESS }
            : {}),
          ...(deps.mppxStore ? { mppxStore: deps.mppxStore } : {}),
        })
      : undefined);

  const marketplaceVerifier =
    deps.marketplaceVerifier ??
    (config.MCP_MARKETPLACE_API_KEY && config.MCP_MARKETPLACE_VERIFY_URL
      ? new MarketplaceLicenseVerifier({
          apiKey: config.MCP_MARKETPLACE_API_KEY,
          verifyUrl: config.MCP_MARKETPLACE_VERIFY_URL,
        })
      : undefined);

  function computeRequestBinding(context: PaymentGateContext): string | undefined {
    if (!context.argumentsObj) {
      return undefined;
    }
    return computeX402RequestBinding({
      method: context.method ?? "POST",
      path: context.path ?? "/mcp",
      toolName: context.toolName,
      argumentsObj: context.argumentsObj,
    });
  }

  function resolvePrecheckMissBucketKey(context: PaymentGateContext, credentialHint?: string): string {
    if (credentialHint) {
      return `cred:${sha256Hex(credentialHint)}`;
    }
    const clientIp = extractClientIp(context.req, {
      trustEdgeHeaders: Boolean(context.edgeVerified),
    });
    return `ip:${sha256Hex(clientIp)}`;
  }

  function mapPrecheckException(
    err: unknown,
    context: PaymentGateContext,
    credentialHint?: string
  ): Extract<PaymentGateResult, { action: "tool_error" | "reject" }> | null {
    if (err instanceof SnapshotMissError) {
      const missBucket = resolvePrecheckMissBucketKey(context, credentialHint);
      if (!precheckMissLimiter.recordAndCheckAllowed(missBucket)) {
        return {
          action: "reject",
          statusCode: 429,
          headers: { "Retry-After": "60" },
          body: {
            error: "precheck_miss_rate_limited",
            message: "Too many unbilled snapshot lookup misses. Slow down and verify inputs.",
          },
        };
      }
      return {
        action: "tool_error",
        errorName: err.name,
        message: err.message,
      };
    }
    if (err instanceof CurrencyMismatchError || err instanceof SnomedTerritoryLicenseError) {
      return {
        action: "tool_error",
        errorName: err.name,
        message: err.message,
      };
    }
    return null;
  }

  async function buildChallengeResponse(
    context: PaymentGateContext,
    failure?: { readonly rail: string; readonly reason: string; readonly extraHeaders?: Readonly<Record<string, string>> }
  ): Promise<Extract<PaymentGateResult, { action: "reject" }>> {
    const headers: Record<string, string> = { ...(failure?.extraHeaders ?? {}) };
    const challenges: Http402Challenge[] = [];
    const resourceUrl = `${baseUrl}/mcp`;
    const requestBinding = computeRequestBinding(context);

    if (config.X402_RECEIVER_ADDRESS && x402Verifier) {
      const requirement = buildX402Requirement({
        amountUsd: context.priceUsd,
        receiverAddress: config.X402_RECEIVER_ADDRESS,
        resourceUrl,
        description: `Tariffbench MCP ${context.toolName}`,
        network: config.X402_NETWORK,
        ...(requestBinding ? { requestBinding } : {}),
      });
      headers["PAYMENT-REQUIRED"] = buildX402ChallengeHeader(requirement);
      challenges.push(
        buildX402ChallengeDescriptor({
          amountUsd: context.priceUsd,
          receiverAddress: config.X402_RECEIVER_ADDRESS,
          network: config.X402_NETWORK,
        })
      );
    }

    if (stripeMppVerifier) {
      const stripeChallenge = await stripeMppVerifier.buildChallengeHeader({
        amountUsd: context.priceUsd,
        toolName: context.toolName,
        requestUrl: resourceUrl,
        ...(requestBinding ? { requestBinding } : {}),
      });
      headers["WWW-Authenticate"] = stripeChallenge.wwwAuthenticate;
      challenges.push(stripeChallenge.challenge);
    }

    if (marketplaceVerifier) {
      challenges.push(buildMarketplaceChallengeDescriptor(context.priceUsd));
    }

    if (apiKeyStore) {
      challenges.push({
        rail: "bearer_api_key",
        headerName: "authorization",
        scheme: "Bearer",
        callCost: toolCallCreditCost(context.priceUsd),
        ...(config.STRIPE_CHECKOUT_URL ? { proCheckoutUrl: config.STRIPE_CHECKOUT_URL } : {}),
        ...(config.STRIPE_CREDIT_PACK_URL
          ? { creditPackUrl: config.STRIPE_CREDIT_PACK_URL }
          : {}),
      });
    }

    const trialHint =
      freeTrialStore &&
      config.FREE_TRIAL_DAILY_LIMIT > 0 &&
      context.priceUsd <= FREE_TRIAL_MAX_TOOL_PRICE_USD
        ? `Send header 'Authorization: Bearer ${FREE_TRIAL_BEARER_TOKEN}' for ${config.FREE_TRIAL_DAILY_LIMIT} free single-tool trial calls/day (no card required).`
        : undefined;

    return {
      action: "reject",
      statusCode: 402,
      headers,
      body: failure
        ? {
            error: "payment_verification_failed",
            rail: failure.rail,
            reason: failure.reason,
            toolName: context.toolName,
            priceUsd: context.priceUsd,
            challenges,
            ...(trialHint ? { trialHint } : {}),
          }
        : {
            error: "payment_required",
            toolName: context.toolName,
            priceUsd: context.priceUsd,
            challenges,
            ...(trialHint ? { trialHint } : {}),
          },
    };
  }

  async function recordSettlementNonFatal(entry: SettlementLedgerInput): Promise<void> {
    try {
      await ledger.record(entry);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `${JSON.stringify({
          severity: "ERROR",
          event: "settlement_ledger_write_failed",
          rail: entry.rail,
          settlementId: entry.settlementId,
          packId: entry.packId,
          toolName: entry.toolName,
          amountUsd: entry.amountUsd,
          snapshotSha256: entry.snapshotSha256,
          requestSha256: entry.requestSha256,
          error,
        })}\n`
      );
    }
  }

  function runPrecheck(
    context: PaymentGateContext,
    credentialHint?: string
  ): Extract<PaymentGateResult, { action: "tool_error" | "reject" }> | null {
    if (!context.precheck) {
      return null;
    }
    try {
      context.precheck();
      return null;
    } catch (err: unknown) {
      const mapped = mapPrecheckException(err, context, credentialHint);
      if (mapped !== null) {
        return mapped;
      }
      throw err;
    }
  }

  return async function handlePaymentGate(context: PaymentGateContext): Promise<PaymentGateResult> {
    const resourceUrl = `${baseUrl}/mcp`;
    const x402HeaderResolution = resolveSingleX402Header(context.req);
    if (!x402HeaderResolution.ok) {
      return {
        action: "reject",
        statusCode: 400,
        headers: {},
        body: {
          error: "invalid_payment_header",
          message: x402HeaderResolution.reason,
        },
      };
    }
    const x402Header = x402HeaderResolution.value;
    const authHeader = readHeader(context.req, "authorization");
    const marketplaceKey = readHeader(context.req, "x-mcp-license-key");
    const requestBinding = computeRequestBinding(context);

    if (x402Header !== undefined) {
      if (!x402Verifier || !config.X402_RECEIVER_ADDRESS) {
        return buildChallengeResponse(context, {
          rail: "x402",
          reason: "x402 rail is not enabled on this server.",
        });
      }
      const requirement = buildX402Requirement({
        amountUsd: context.priceUsd,
        receiverAddress: config.X402_RECEIVER_ADDRESS,
        resourceUrl,
        description: `Tariffbench MCP ${context.toolName}`,
        network: config.X402_NETWORK,
        ...(requestBinding ? { requestBinding } : {}),
      });
      const formatCheck = validateX402SignatureHeaderFormat(x402Header, requirement);
      if (!formatCheck.ok) {
        return buildChallengeResponse(context, {
          rail: "x402",
          reason: formatCheck.reason,
        });
      }
      const precheckError = runPrecheck(context, formatCheck.signatureHash);
      if (precheckError) {
        return precheckError;
      }
      const verified = await x402Verifier.verifyAndSettle(x402Header, requirement, context.signal);
      if (verified.capacityExhausted) {
        return {
          action: "reject",
          statusCode: 429,
          headers: { "Retry-After": "5" },
          body: {
            error: "settlement_capacity_exhausted",
            message: verified.outcome.ok ? "Retry shortly." : verified.outcome.reason,
          },
        };
      }
      if (!verified.outcome.ok) {
        return buildChallengeResponse(context, {
          rail: "x402",
          reason: verified.outcome.reason,
          ...(verified.responseHeader
            ? { extraHeaders: { "PAYMENT-RESPONSE": verified.responseHeader } }
            : {}),
        });
      }
      await recordSettlementNonFatal({
        rail: "x402",
        settlementId: verified.outcome.settlementId,
        packId: context.packId,
        toolName: context.toolName,
        amountUsd: context.priceUsd,
        snapshotSha256: context.snapshotSha256,
        requestSha256: context.requestSha256,
        asset: requirement.asset,
        network: requirement.network,
        atomicAmount: requirement.maxAmountRequired,
        payTo: requirement.payTo,
        ukTaxTreatment: classifyUkStablecoinTaxTreatment(new Date().toISOString()),
      });
      const responseHeaders: Record<string, string> = {
        "X-MCP-Settlement-Id": verified.outcome.settlementId,
      };
      if (verified.responseHeader) {
        responseHeaders["PAYMENT-RESPONSE"] = verified.responseHeader;
      }
      return { action: "allow", responseHeaders };
    }

    if (authHeader !== undefined && /^bearer(?:\s|$)/i.test(authHeader.trim())) {
      const rawKey = authHeader.trim().slice("bearer".length).trim();
      if (isFreeTrialBearerToken(rawKey)) {
        if (!freeTrialStore || config.FREE_TRIAL_DAILY_LIMIT <= 0) {
          return buildChallengeResponse(context, {
            rail: "bearer_api_key",
            reason: "Free trial sandbox is not enabled on this server.",
          });
        }
        try {
          const trial = await freeTrialStore.consumeTrialCall({
            clientIp: extractClientIp(context.req, {
              trustEdgeHeaders: Boolean(context.edgeVerified),
            }),
            toolName: context.toolName,
            priceUsd: context.priceUsd,
            dailyIpLimit: config.FREE_TRIAL_DAILY_LIMIT,
            globalDailyCap: config.FREE_TRIAL_GLOBAL_DAILY_CAP,
            ...(context.precheck ? { precheck: context.precheck } : {}),
          });
          if (!trial.ok) {
            return buildChallengeResponse(context, {
              rail: "bearer_api_key",
              reason: trial.reason,
            });
          }
          return {
            action: "allow",
            responseHeaders: {
              "X-MCP-Settlement-Id": trial.settlementId,
              "X-Tariffbench-Trial-Remaining": String(trial.trialRemaining),
              "X-Tariffbench-Trial-Limit": String(trial.dailyLimit),
            },
          };
        } catch (err: unknown) {
          if (isFirestoreContentionError(err)) {
            return {
              action: "reject",
              statusCode: 429,
              headers: { "Retry-After": "2" },
              body: {
                error: "quota_contention",
                message: "Quota store temporarily contended; retry shortly.",
              },
            };
          }
          const mappedPrecheck = mapPrecheckException(err, context);
          if (mappedPrecheck !== null) {
            return mappedPrecheck;
          }
          throw err;
        }
      }

      if (
        !rawKey.startsWith("pmcp_live_") &&
        rawKey.split(".").length === 3 &&
        config.MCP_OAUTH_ISSUER &&
        config.MCP_OAUTH_JWKS_URI
      ) {
        const jwtResult = await verifyOAuthJwtAccessToken(rawKey, {
          issuer: config.MCP_OAUTH_ISSUER,
          jwksUri: config.MCP_OAUTH_JWKS_URI,
          expectedResource: resourceUrl,
        });
        if (!jwtResult.ok) {
          return {
            action: "reject",
            statusCode: 401,
            headers: {
              "WWW-Authenticate": buildWwwAuthenticateResourceMetadataHeader(
                config.PUBLIC_BASE_URL,
                "invalid_token",
                jwtResult.reason
              ),
            },
            body: {
              error: "invalid_token",
              message: jwtResult.reason,
            },
          };
        }
        return buildChallengeResponse(context, {
          rail: "bearer_api_key",
          reason:
            "OAuth access token verified, but a paid rail (x402, Stripe MPP, or Tariffbench Bearer API key) is required to invoke tools.",
        });
      }

      if (!apiKeyStore) {
        return buildChallengeResponse(context, {
          rail: "bearer_api_key",
          reason: "Bearer API key rail is not enabled on this server.",
        });
      }
      try {
        const consumed = await apiKeyStore.consumeKeyCall({
          rawKey,
          toolName: context.toolName,
          costCalls: toolCallCreditCost(context.priceUsd),
          ...(context.precheck ? { precheck: context.precheck } : {}),
        });
        if (!consumed.ok) {
          return buildChallengeResponse(context, {
            rail: "bearer_api_key",
            reason: consumed.reason,
          });
        }
        await recordSettlementNonFatal({
          rail: "bearer_api_key",
          settlementId: consumed.settlementId,
          packId: context.packId,
          toolName: context.toolName,
          amountUsd: context.priceUsd,
          snapshotSha256: context.snapshotSha256,
          requestSha256: context.requestSha256,
        });
        return {
          action: "allow",
          responseHeaders: {
            "X-MCP-Settlement-Id": consumed.settlementId,
            "X-Tariffbench-Calls-Remaining": String(consumed.callsRemaining),
          },
        };
      } catch (err: unknown) {
        if (isFirestoreContentionError(err)) {
          return {
            action: "reject",
            statusCode: 429,
            headers: { "Retry-After": "2" },
            body: {
              error: "quota_contention",
              message: "Quota store temporarily contended; retry shortly.",
            },
          };
        }
        const mappedPrecheck = mapPrecheckException(err, context, rawKey);
        if (mappedPrecheck !== null) {
          return mappedPrecheck;
        }
        throw err;
      }
    }

    if (authHeader !== undefined && authHeader.trim().toLowerCase().startsWith("payment ")) {
      if (!stripeMppVerifier) {
        return buildChallengeResponse(context, {
          rail: "stripe_mpp",
          reason: "Stripe MPP rail is not enabled on this server.",
        });
      }
      const sptCredential = authHeader.trim().slice("payment".length).trim();
      if (!sptCredential) {
        return buildChallengeResponse(context, {
          rail: "stripe_mpp",
          reason: "Authorization header using HTTP Payment scheme is empty.",
        });
      }
      const precheckError = runPrecheck(context, sptCredential);
      if (precheckError) {
        return precheckError;
      }
      const verified = await stripeMppVerifier.verifySharedPaymentToken(authHeader, {
        amountUsd: context.priceUsd,
        toolName: context.toolName,
        requestUrl: resourceUrl,
        ...(requestBinding ? { requestBinding } : {}),
        ...(context.signal ? { signal: context.signal } : {}),
      });
      if (!verified.outcome.ok) {
        return buildChallengeResponse(context, {
          rail: "stripe_mpp",
          reason: verified.outcome.reason,
        });
      }
      await recordSettlementNonFatal({
        rail: "stripe_mpp",
        settlementId: verified.outcome.settlementId,
        packId: context.packId,
        toolName: context.toolName,
        amountUsd: verified.settledAmountUsd ?? effectiveStripeMppAmountUsd(context.priceUsd),
        snapshotSha256: context.snapshotSha256,
        requestSha256: context.requestSha256,
      });
      const responseHeaders: Record<string, string> = {
        "X-MCP-Settlement-Id": verified.outcome.settlementId,
      };
      if (verified.paymentReceiptHeader) {
        responseHeaders["Payment-Receipt"] = verified.paymentReceiptHeader;
      }
      return { action: "allow", responseHeaders };
    }

    if (marketplaceKey !== undefined) {
      if (!marketplaceVerifier) {
        return buildChallengeResponse(context, {
          rail: "mcp_marketplace_key",
          reason: "MCP Marketplace rail is not enabled on this server.",
        });
      }
      if (marketplaceKey.trim().length < 12) {
        return buildChallengeResponse(context, {
          rail: "mcp_marketplace_key",
          reason: "Malformed MCP Marketplace license key.",
        });
      }
      const precheckError = runPrecheck(context, marketplaceKey);
      if (precheckError) {
        return precheckError;
      }
      const outcome = await marketplaceVerifier.verify(
        marketplaceKey,
        context.toolName,
        context.signal
      );
      if (!outcome.ok) {
        return buildChallengeResponse(context, {
          rail: "mcp_marketplace_key",
          reason: outcome.reason,
        });
      }
      await recordSettlementNonFatal({
        rail: "mcp_marketplace_key",
        settlementId: outcome.settlementId,
        packId: context.packId,
        toolName: context.toolName,
        amountUsd: context.priceUsd,
        snapshotSha256: context.snapshotSha256,
        requestSha256: context.requestSha256,
      });
      return {
        action: "allow",
        responseHeaders: {
          "X-MCP-Settlement-Id": outcome.settlementId,
        },
      };
    }

    if (stripeMppVerifier && stripeMppVerifier.isBrowserHtmlRequest(readHeader(context.req, "accept"))) {
      return {
        action: "redirect",
        statusCode: 303,
        location: stripeMppVerifier.getBrowserCheckoutRedirectUrl(context.toolName),
      };
    }

    return buildChallengeResponse(context);
  };
}
