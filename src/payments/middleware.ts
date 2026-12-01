import type { IncomingMessage } from "node:http";
import type { Store } from "mppx/server";
import type { AppConfig } from "../config.js";
import type { PaymentGateContext, PaymentGateHandler, PaymentGateResult } from "../server/http_server.js";
import { toolCallCreditCost, type ApiKeyStore } from "./api_key_store.js";
import type { AppendOnlySettlementLedger } from "./ledger.js";
import {
  MarketplaceLicenseVerifier,
  buildMarketplaceChallengeDescriptor,
} from "./marketplace_verifier.js";
import { StripeMppVerifier, effectiveStripeMppAmountUsd } from "./stripe_mpp_verifier.js";
import type { Http402Challenge } from "./types.js";
import {
  X402FacilitatorVerifier,
  buildX402ChallengeDescriptor,
  buildX402ChallengeHeader,
  buildX402Requirement,
} from "./x402_verifier.js";

export interface HybridPaymentGateDeps {
  readonly config: AppConfig;
  readonly ledger: AppendOnlySettlementLedger;
  readonly x402Verifier?: X402FacilitatorVerifier;
  readonly stripeMppVerifier?: StripeMppVerifier;
  readonly marketplaceVerifier?: MarketplaceLicenseVerifier;
  readonly apiKeyStore?: ApiKeyStore;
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
  const { config, ledger, apiKeyStore } = deps;
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");

  const x402Verifier =
    deps.x402Verifier ??
    (config.X402_RECEIVER_ADDRESS
      ? new X402FacilitatorVerifier({ facilitatorUrl: config.X402_FACILITATOR_URL })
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
        description: `PaidMCP ${context.toolName}`,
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
          }
        : {
            error: "payment_required",
            toolName: context.toolName,
            priceUsd: context.priceUsd,
            challenges,
          },
    };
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
        description: `PaidMCP ${context.toolName}`,
        network: config.X402_NETWORK,
      });
      const verified = await x402Verifier.verifyAndSettle(x402Header, requirement, context.signal);
      if (!verified.outcome.ok) {
        return buildChallengeResponse(context, {
          rail: "x402",
          reason: verified.outcome.reason,
        });
      }
      await ledger.record({
        rail: "x402",
        settlementId: verified.outcome.settlementId,
        packId: context.packId,
        toolName: context.toolName,
        amountUsd: context.priceUsd,
        snapshotSha256: context.snapshotSha256,
        requestSha256: context.requestSha256,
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
      if (!apiKeyStore) {
        return buildChallengeResponse(context, {
          rail: "bearer_api_key",
          reason: "Bearer API key rail is not enabled on this server.",
        });
      }
      const rawKey = authHeader.trim().slice("bearer".length).trim();
      const consumed = await apiKeyStore.consumeKeyCall({
        rawKey,
        toolName: context.toolName,
        costCalls: toolCallCreditCost(context.priceUsd),
      });
      if (!consumed.ok) {
        return buildChallengeResponse(context, {
          rail: "bearer_api_key",
          reason: consumed.reason,
        });
      }
      await ledger.record({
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
          "X-PaidMCP-Calls-Remaining": String(consumed.callsRemaining),
        },
      };
    }

    if (authHeader !== undefined && authHeader.trim().toLowerCase().startsWith("payment ")) {
      if (!stripeMppVerifier) {
        return buildChallengeResponse(context, {
          rail: "stripe_mpp",
          reason: "Stripe MPP rail is not enabled on this server.",
        });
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
      await ledger.record({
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
      await ledger.record({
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
