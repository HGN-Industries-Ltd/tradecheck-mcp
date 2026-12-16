import { z } from "zod";

export const ALL_PACK_IDS = [
  "tariff",
  "validate",
  "sanctions",
  "planning",
  "cbam",
  "aml",
  "export_control",
] as const;
export const PackIdSchema = z.enum(ALL_PACK_IDS);
export type PackId = z.infer<typeof PackIdSchema>;

const optionalTrimmedString = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().min(1).optional()
);

const optionalHttpsOrHttpUrl = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().url().optional()
);

function parseActivePacks(raw: string, ctx: z.RefinementCtx): readonly PackId[] {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "all") {
    return [...ALL_PACK_IDS];
  }
  const tokens = normalized
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) {
    ctx.addIssue({
      code: "custom",
      message: "ACTIVE_PACKS must be 'all' or a comma-separated list of valid pack IDs.",
    });
    return z.NEVER;
  }
  const seen = new Set<PackId>();
  const resolved: PackId[] = [];
  for (const token of tokens) {
    const parsed = PackIdSchema.safeParse(token);
    if (!parsed.success) {
      ctx.addIssue({
        code: "custom",
        message: `Unknown pack '${token}'. Expected one of: ${ALL_PACK_IDS.join(", ")}.`,
      });
      return z.NEVER;
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data);
      resolved.push(parsed.data);
    }
  }
  return resolved;
}

function isHttpsUrl(value: string): boolean {
  return new URL(value).protocol === "https:";
}

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    PUBLIC_BASE_URL: z.string().trim().url().default("http://localhost:8080"),
    GCP_REGION: z.string().trim().min(1).default("europe-west2"),
    ACTIVE_PACKS: z.string().default("all").transform(parseActivePacks),
    PAYMENT_DEFAULT_PRICE_USD: z.coerce.number().positive().default(0.03),
    HTTP_MAX_RETRIES: z.coerce.number().int().default(0),
    SNAPSHOT_SQLITE_PATH: z.string().trim().min(1).default("data/paidmcp.sqlite"),
    SNAPSHOT_MANIFEST_PATH: z.string().trim().min(1).default("data/snapshot_manifest.json"),
    GCS_SNAPSHOT_BUCKET: optionalTrimmedString,
    GCS_SNAPSHOT_REFRESH_INTERVAL_MS: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.coerce.number().int().min(0).default(3_600_000)
    ),
    GCS_LEDGER_BUCKET: optionalTrimmedString,
    LEDGER_LOCAL_PATH: z.string().trim().min(1).default("/tmp/paidmcp_ledger.jsonl"),
    X402_RECEIVER_ADDRESS: optionalTrimmedString,
    X402_NETWORK: z.enum(["base", "solana"]).default("base"),
    X402_FACILITATOR_URL: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().trim().url().default("https://x402.org/facilitator")
    ),
    STRIPE_SECRET_KEY: optionalTrimmedString,
    STRIPE_PROFILE_ID: optionalTrimmedString,
    MPP_SECRET_KEY: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().trim().min(16).optional()
    ),
    STRIPE_CHECKOUT_URL: optionalHttpsOrHttpUrl,
    STRIPE_CREDIT_PACK_URL: optionalHttpsOrHttpUrl,
    STRIPE_BILLING_PORTAL_URL: optionalHttpsOrHttpUrl,
    STRIPE_WEBHOOK_SECRET: optionalTrimmedString,
    STRIPE_PRO_PRICE_ID: optionalTrimmedString,
    STRIPE_CREDIT_PACK_PRICE_ID: optionalTrimmedString,
    STRIPE_PRO_PAYMENT_LINK_ID: optionalTrimmedString,
    STRIPE_CREDIT_PACK_PAYMENT_LINK_ID: optionalTrimmedString,
    STRIPE_TEMPO_DEPOSIT_ADDRESS: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z
        .string()
        .trim()
        .regex(/^0x[0-9a-fA-F]{40}$/, "STRIPE_TEMPO_DEPOSIT_ADDRESS must be a 0x-prefixed 40-hex EVM address.")
        .optional()
    ),
    API_KEY_STORE_MODE: z.enum(["disabled", "memory", "firestore"]).default("disabled"),
    FREE_TRIAL_DAILY_LIMIT: z.coerce.number().int().min(0).max(50).default(0),
    FREE_TRIAL_GLOBAL_DAILY_CAP: z.coerce.number().int().min(1).max(10000).default(500),
    GCP_PROJECT_ID: optionalTrimmedString,
    SMTP_HOST: optionalTrimmedString,
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    SMTP_USERNAME: optionalTrimmedString,
    SMTP_PASSWORD: optionalTrimmedString,
    DEAD_LETTER_FROM_EMAIL: optionalTrimmedString,
    MCP_MARKETPLACE_API_KEY: optionalTrimmedString,
    MCP_MARKETPLACE_VERIFY_URL: optionalHttpsOrHttpUrl,
    MCP_OAUTH_ISSUER: optionalHttpsOrHttpUrl,
    MCP_OAUTH_SCOPES: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().trim().min(1).default("mcp:tools:read,mcp:tools:call")
    ),
    MCP_OAUTH_JWKS_URI: optionalHttpsOrHttpUrl,
    EDGE_ORIGIN_SECRET: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().trim().min(16).optional()
    ),
    ALLOWED_HOSTS: optionalTrimmedString,
    ALLOWED_ORIGINS: optionalTrimmedString,
    TURNSTILE_SITE_KEY: optionalTrimmedString,
    TURNSTILE_SECRET_KEY: optionalTrimmedString,
    CLAIM_TOKEN_SECRET: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().trim().min(32).optional()
    ),
    SANDBOX_IP_PEPPER: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().trim().min(16).optional()
    ),
    SNAPSHOT_SIGNING_PUBLIC_KEY_PEM: optionalTrimmedString,
    X402_SETTLEMENT_MAX_CONCURRENT: z.coerce.number().int().min(1).max(100).default(10),
    X402_SETTLEMENT_LEASE_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
    PRECHECK_MISS_MAX_PER_MIN: z.coerce.number().int().min(1).max(1000).default(15),
  })
  .superRefine((data, ctx) => {
    if (data.HTTP_MAX_RETRIES !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["HTTP_MAX_RETRIES"],
        message: "HTTP_MAX_RETRIES must be 0 to prevent runaway retry spend.",
      });
    }

    const hasAnyStripeMppSecret = Boolean(
      data.STRIPE_SECRET_KEY ||
        data.STRIPE_PROFILE_ID ||
        data.MPP_SECRET_KEY ||
        data.STRIPE_TEMPO_DEPOSIT_ADDRESS
    );
    if (
      hasAnyStripeMppSecret &&
      (!data.STRIPE_SECRET_KEY ||
        !data.STRIPE_PROFILE_ID ||
        !data.MPP_SECRET_KEY ||
        !data.STRIPE_CHECKOUT_URL)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["STRIPE_SECRET_KEY"],
        message:
          "Stripe MPP requires STRIPE_SECRET_KEY, STRIPE_PROFILE_ID, MPP_SECRET_KEY, and STRIPE_CHECKOUT_URL.",
      });
    }
    if (data.STRIPE_WEBHOOK_SECRET && data.API_KEY_STORE_MODE === "disabled") {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEY_STORE_MODE"],
        message:
          "STRIPE_WEBHOOK_SECRET requires API_KEY_STORE_MODE to be 'firestore' or 'memory'.",
      });
    }
    const hasAnySmtpSetting = Boolean(
      data.SMTP_HOST || data.SMTP_USERNAME || data.SMTP_PASSWORD || data.DEAD_LETTER_FROM_EMAIL
    );
    if (
      hasAnySmtpSetting &&
      (!data.SMTP_HOST || !data.SMTP_USERNAME || !data.SMTP_PASSWORD || !data.DEAD_LETTER_FROM_EMAIL)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["SMTP_HOST"],
        message:
          "SMTP welcome email requires SMTP_HOST, SMTP_USERNAME, SMTP_PASSWORD, and DEAD_LETTER_FROM_EMAIL.",
      });
    }
    if (data.MCP_MARKETPLACE_API_KEY && !data.MCP_MARKETPLACE_VERIFY_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["MCP_MARKETPLACE_VERIFY_URL"],
        message:
          "MCP Marketplace rail requires MCP_MARKETPLACE_VERIFY_URL when MCP_MARKETPLACE_API_KEY is set.",
      });
    }
    if (data.MCP_MARKETPLACE_VERIFY_URL && !data.MCP_MARKETPLACE_API_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["MCP_MARKETPLACE_API_KEY"],
        message:
          "MCP Marketplace rail requires MCP_MARKETPLACE_API_KEY when MCP_MARKETPLACE_VERIFY_URL is set.",
      });
    }

    if (data.TURNSTILE_SITE_KEY && !data.TURNSTILE_SECRET_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["TURNSTILE_SECRET_KEY"],
        message: "TURNSTILE_SECRET_KEY is required when TURNSTILE_SITE_KEY is set.",
      });
    }
    if (data.TURNSTILE_SECRET_KEY && !data.TURNSTILE_SITE_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["TURNSTILE_SITE_KEY"],
        message: "TURNSTILE_SITE_KEY is required when TURNSTILE_SECRET_KEY is set.",
      });
    }

    if (data.NODE_ENV === "production") {
      if (data.X402_RECEIVER_ADDRESS && data.X402_NETWORK !== "base") {
        ctx.addIssue({
          code: "custom",
          path: ["X402_NETWORK"],
          message: "Production x402 is pinned exclusively to Base Mainnet ('base' / eip155:8453).",
        });
      }
      const httpsFields: ReadonlyArray<readonly [string, string | undefined]> = [
        ["PUBLIC_BASE_URL", data.PUBLIC_BASE_URL],
        ["X402_FACILITATOR_URL", data.X402_FACILITATOR_URL],
        ["STRIPE_CHECKOUT_URL", data.STRIPE_CHECKOUT_URL],
        ["STRIPE_CREDIT_PACK_URL", data.STRIPE_CREDIT_PACK_URL],
        ["STRIPE_BILLING_PORTAL_URL", data.STRIPE_BILLING_PORTAL_URL],
        ["MCP_MARKETPLACE_VERIFY_URL", data.MCP_MARKETPLACE_VERIFY_URL],
        ["MCP_OAUTH_ISSUER", data.MCP_OAUTH_ISSUER],
        ["MCP_OAUTH_JWKS_URI", data.MCP_OAUTH_JWKS_URI],
      ];
      for (const [field, urlValue] of httpsFields) {
        if (urlValue !== undefined && !isHttpsUrl(urlValue)) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: `Production ${field} must use the https:// protocol.`,
          });
        }
      }

      if (data.API_KEY_STORE_MODE === "memory") {
        ctx.addIssue({
          code: "custom",
          path: ["API_KEY_STORE_MODE"],
          message:
            "Production mode forbids API_KEY_STORE_MODE='memory'; use 'firestore' or 'disabled'.",
        });
      }

      if (
        data.STRIPE_WEBHOOK_SECRET &&
        !data.STRIPE_PRO_PRICE_ID &&
        !data.STRIPE_CREDIT_PACK_PRICE_ID &&
        !data.STRIPE_PRO_PAYMENT_LINK_ID &&
        !data.STRIPE_CREDIT_PACK_PAYMENT_LINK_ID
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["STRIPE_PRO_PRICE_ID"],
          message:
            "Production STRIPE_WEBHOOK_SECRET requires at least one Tariffbench allowlist var (STRIPE_PRO_PRICE_ID, STRIPE_CREDIT_PACK_PRICE_ID, STRIPE_PRO_PAYMENT_LINK_ID, or STRIPE_CREDIT_PACK_PAYMENT_LINK_ID).",
        });
      }

      const hasX402 = Boolean(data.X402_RECEIVER_ADDRESS && data.X402_FACILITATOR_URL);
      const hasStripe = Boolean(
        data.STRIPE_SECRET_KEY &&
          data.STRIPE_PROFILE_ID &&
          data.MPP_SECRET_KEY &&
          data.STRIPE_CHECKOUT_URL
      );
      const hasMarketplace = Boolean(
        data.MCP_MARKETPLACE_API_KEY && data.MCP_MARKETPLACE_VERIFY_URL
      );
      const hasBearerApiKeys = data.API_KEY_STORE_MODE === "firestore";
      if (!hasX402 && !hasStripe && !hasMarketplace && !hasBearerApiKeys) {
        ctx.addIssue({
          code: "custom",
          message:
            "Production mode requires at least one payment rail configured (x402, Stripe MPP, Bearer API keys, or MCP Marketplace).",
        });
      }
    }
  });

export type AppConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  return EnvSchema.parse(env);
}
