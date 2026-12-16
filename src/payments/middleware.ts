import type { IncomingMessage } from "node:http";
import type { Store } from "mppx/server";
import type { AppConfig } from "../config.js";
import { SnomedTerritoryLicenseError } from "../compliance/attributions.js";
import { CurrencyMismatchError } from "../packs/tariff/engine.js";
import type { PaymentGateContext, PaymentGateHandler, PaymentGateResult } from "../server/http_server.js";
import { SnapshotMissError } from "../storage/snapshot_store.js";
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
  validateX402SignatureHeaderFormat,
} from "./x402_verifier.js";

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

  const x402Verifier =
    deps.x402Verifier ??
    (config.X402_RECEIVER_ADDRESS
      ? new X402FacilitatorVerifier({
          facilitatorUrl: config.X402_FACILITATOR_URL,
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

  async function buildChallengeResponse(
    context: PaymentGateContext,
    failure?: { readonly rail: string; readonly reason: string }
  ): Promise<Extract<PaymentGateResult, { action: "reject" }>> {
    const headers: Record<string, string> = {};
    const challenges: Http402Challenge[] = [];
    const resourceUrl = `${baseUrl}/mcp`;

    if (config.X402_RECEIVER_ADDRESS && x402Verifier) {
      const requirement = buildX402Requirement({
        amountUsd: context.priceUsd,
        receiverAddress: config.X402_RECEIVER_ADDRESS,
        resourceUrl,
        description: `TradeCheck MCP ${context.toolName}`,
        network: config.X402_NETWORK,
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
    precheck?: () => void
  ): Extract<PaymentGateResult, { action: "tool_error" }> | null {
    if (!precheck) {
      return null;
    }
    try {
      precheck();
      return null;
    } catch (err: unknown) {
      if (
        err instanceof SnapshotMissError ||
        err instanceof CurrencyMismatchError ||
        err instanceof SnomedTerritoryLicenseError
      ) {
        return {
          action: "tool_error",
          errorName: err.name,
          message: err.message,
        };
      }
      throw err;
    }
  }

  return async function handlePaymentGate(context: PaymentGateContext): Promise<PaymentGateResult> {
    const resourceUrl = `${baseUrl}/mcp`;
    const x402Header = readHeader(context.req, "payment-signature");
    const authHeader = readHeader(context.req, "authorization");
    const marketplaceKey = readHeader(context.req, "x-mcp-license-key");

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
        description: `TradeCheck MCP ${context.toolName}`,
        network: config.X402_NETWORK,
      });
      const formatCheck = validateX402SignatureHeaderFormat(x402Header, requirement);
      if (!formatCheck.ok) {
        return buildChallengeResponse(context, {
          rail: "x402",
          reason: formatCheck.reason,
        });
      }
      const precheckError = runPrecheck(context.precheck);
      if (precheckError) {
        return precheckError;
      }
      const verified = await x402Verifier.verifyAndSettle(x402Header, requirement, context.signal);
      if (!verified.outcome.ok) {
        return buildChallengeResponse(context, {
          rail: "x402",
          reason: verified.outcome.reason,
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
            clientIp: extractClientIp(context.req),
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
              "X-TradeCheck-Trial-Remaining": String(trial.trialRemaining),
              "X-TradeCheck-Trial-Limit": String(trial.dailyLimit),
            },
          };
        } catch (err: unknown) {
          if (
            err instanceof SnapshotMissError ||
            err instanceof CurrencyMismatchError ||
            err instanceof SnomedTerritoryLicenseError
          ) {
            return {
              action: "tool_error",
              errorName: err.name,
              message: err.message,
            };
          }
          throw err;
        }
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
            "X-TradeCheck-Calls-Remaining": String(consumed.callsRemaining),
          },
        };
      } catch (err: unknown) {
        if (
          err instanceof SnapshotMissError ||
          err instanceof CurrencyMismatchError ||
          err instanceof SnomedTerritoryLicenseError
        ) {
          return {
            action: "tool_error",
            errorName: err.name,
            message: err.message,
          };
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
      const precheckError = runPrecheck(context.precheck);
      if (precheckError) {
        return precheckError;
      }
      const verified = await stripeMppVerifier.verifySharedPaymentToken(authHeader, {
        amountUsd: context.priceUsd,
        toolName: context.toolName,
        requestUrl: resourceUrl,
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
      const precheckError = runPrecheck(context.precheck);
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
