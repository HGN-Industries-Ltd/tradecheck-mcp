import { z } from "zod";

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    PAYMENT_DEFAULT_PRICE_USD: z.coerce.number().positive().default(0.03),
    HTTP_MAX_RETRIES: z.coerce.number().int().default(0),
    X402_RECEIVER_ADDRESS: z.string().trim().optional(),
    X402_NETWORK: z.enum(["base", "solana"]).default("base"),
    STRIPE_SECRET_KEY: z.string().trim().optional(),
    STRIPE_PROFILE_ID: z.string().trim().optional(),
    MCP_MARKETPLACE_API_KEY: z.string().trim().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.HTTP_MAX_RETRIES !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["HTTP_MAX_RETRIES"],
        message: "HTTP_MAX_RETRIES must be 0 to prevent runaway retry spend.",
      });
    }
    if (data.NODE_ENV === "production") {
      const hasX402 = Boolean(data.X402_RECEIVER_ADDRESS);
      const hasStripe = Boolean(data.STRIPE_SECRET_KEY && data.STRIPE_PROFILE_ID);
      const hasMarketplace = Boolean(data.MCP_MARKETPLACE_API_KEY);
      if (!hasX402 && !hasStripe && !hasMarketplace) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Production mode requires at least one payment rail configured (x402, Stripe MPP, or MCP Marketplace).",
        });
      }
    }
  });

export type AppConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  return EnvSchema.parse(env);
}
