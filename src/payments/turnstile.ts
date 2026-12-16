import { z } from "zod";
import { strictFetchJson } from "../http/strict_fetch.js";

const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const MAX_TURNSTILE_TOKEN_BYTES = 2048;

const TurnstileVerifyResponseSchema = z.object({
  success: z.boolean(),
  "error-codes": z.array(z.string()).optional(),
  hostname: z.string().optional(),
  action: z.string().optional(),
});

export interface TurnstileVerificationResult {
  readonly ok: boolean;
  readonly errorCodes: readonly string[];
}

export async function verifyTurnstileToken(params: {
  readonly secretKey: string;
  readonly token: string;
  readonly remoteIp?: string;
  readonly expectedHostname?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<TurnstileVerificationResult> {
  const trimmedToken = params.token.trim();
  if (!trimmedToken || Buffer.byteLength(trimmedToken, "utf8") > MAX_TURNSTILE_TOKEN_BYTES) {
    return { ok: false, errorCodes: ["invalid-input-response"] };
  }

  const form = new URLSearchParams({
    secret: params.secretKey,
    response: trimmedToken,
  });
  if (params.remoteIp && params.remoteIp !== "unknown") {
    form.set("remoteip", params.remoteIp);
  }

  const parsed = await strictFetchJson(
    TURNSTILE_SITEVERIFY_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      maxRetries: 0,
      timeoutMs: 5_000,
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    },
    TurnstileVerifyResponseSchema
  );

  if (!parsed.success) {
    return { ok: false, errorCodes: parsed["error-codes"] ?? ["verification-failed"] };
  }

  if (
    params.expectedHostname &&
    parsed.hostname &&
    parsed.hostname.toLowerCase() !== params.expectedHostname.toLowerCase()
  ) {
    return { ok: false, errorCodes: ["hostname-mismatch"] };
  }

  return { ok: true, errorCodes: parsed["error-codes"] ?? [] };
}
