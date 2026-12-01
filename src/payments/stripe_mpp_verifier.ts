import Stripe from "stripe";
import { Mppx, stripe as mppxStripe } from "mppx/server";
import { prefersHtmlResponse } from "../server/http_server.js";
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
}

export const STRIPE_CLIENT_TIMEOUT_MS = 5_000;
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

function extractReceiptSettlementId(receiptHeader: string): string {
  try {
    const decoded = JSON.parse(Buffer.from(receiptHeader, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    if (typeof decoded["reference"] === "string" && decoded["reference"].length > 0) {
      return decoded["reference"];
    }
    if (typeof decoded["id"] === "string" && decoded["id"].length > 0) {
      return decoded["id"];
    }
  } catch {
    // Non-base64url custom receipt string falls through to deterministic reference extraction.
  }
  return `mpp_${receiptHeader.slice(0, 32)}`;
}

export class StripeMppVerifier {
  readonly maxNetworkRetries = 0;
  private readonly profileId: string;
  private readonly browserCheckoutUrl: string;
  private readonly chargeFactory: MppxChargeFactory;

  constructor(options: StripeMppVerifierOptions) {
    this.profileId = options.profileId;
    this.browserCheckoutUrl = options.browserCheckoutUrl;

    if (options.chargeFactory) {
      this.chargeFactory = options.chargeFactory;
    } else {
      const client = options.stripeClient ?? createZeroRetryStripeClient(options.secretKey);
      const sptMethod = mppxStripe.spt({
        client,
        networkId: options.profileId,
        paymentMethodTypes: ["card"],
      });
      const mppx = Mppx.create({
        methods: [sptMethod],
        secretKey: options.mppSecretKey,
      });
      this.chargeFactory = (params) =>
        mppx.charge(params) as (request: Request) => Promise<MppxChargeOutcome>;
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
  }): Promise<StripeMppChallengeResult> {
    const effectiveAmountUsd = effectiveStripeMppAmountUsd(params.amountUsd);
    const handler = this.chargeFactory({
      amount: effectiveAmountUsd.toFixed(2),
      currency: "usd",
      decimals: 2,
      description: `PaidMCP ${params.toolName}`,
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
      },
    };
  }

  async verifySharedPaymentToken(
    authorizationHeader: string,
    params: {
      readonly amountUsd: number;
      readonly toolName: string;
      readonly requestUrl: string;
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

    const effectiveAmountUsd = effectiveStripeMppAmountUsd(params.amountUsd);
    const handler = this.chargeFactory({
      amount: effectiveAmountUsd.toFixed(2),
      currency: "usd",
      decimals: 2,
      description: `PaidMCP ${params.toolName}`,
    });

    const outcome = await handler(
      new Request(params.requestUrl, {
        method: "POST",
        headers: { Authorization: trimmed },
        ...(params.signal ? { signal: params.signal } : {}),
      })
    );

    if (outcome.status !== 200) {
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

    return {
      outcome: {
        ok: true,
        rail: "stripe_mpp",
        settlementId: extractReceiptSettlementId(paymentReceiptHeader),
      },
      paymentReceiptHeader,
    };
  }
}
