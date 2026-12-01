export type PaymentRail = "x402" | "stripe_mpp" | "mcp_marketplace_key" | "bearer_api_key";

export const STRIPE_MPP_MIN_AMOUNT_USD = 0.5;

export type Http402Challenge =
  | {
      readonly rail: "x402";
      readonly network: "base" | "solana";
      readonly amountUsd: number;
      readonly receiverAddress: string;
    }
  | {
      readonly rail: "stripe_mpp";
      readonly amountUsd: number;
      readonly profileId: string;
      readonly browserCheckoutUrl: string;
      readonly tempoEnabled?: boolean;
      readonly tempoAmountUsd?: number;
      readonly tempoDepositAddress?: string;
    }
  | {
      readonly rail: "mcp_marketplace_key";
      readonly headerName: "x-mcp-license-key";
      readonly priceUsd: number;
    }
  | {
      readonly rail: "bearer_api_key";
      readonly headerName: "authorization";
      readonly scheme: "Bearer";
      readonly callCost: number;
      readonly proCheckoutUrl?: string;
      readonly creditPackUrl?: string;
    };

export type PaymentProof =
  | {
      readonly rail: "x402";
      readonly signatureHeader: string;
      readonly network: "base" | "solana";
    }
  | {
      readonly rail: "stripe_mpp";
      readonly sharedPaymentToken: string;
    }
  | {
      readonly rail: "mcp_marketplace_key";
      readonly licenseKey: string;
    }
  | {
      readonly rail: "bearer_api_key";
      readonly apiKey: string;
    };

export type VerificationOutcome =
  | {
      readonly ok: true;
      readonly rail: PaymentRail;
      readonly settlementId: string;
    }
  | {
      readonly ok: false;
      readonly rail: PaymentRail;
      readonly reason: string;
    };
