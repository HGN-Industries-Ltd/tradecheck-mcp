import { createHash, createPublicKey, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { strictFetchJson } from "../http/strict_fetch.js";

export const MCP_OAUTH_SPEC_VERSION = "2026-07-28" as const;

const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly scopes_supported: readonly string[];
  readonly bearer_methods_supported: readonly ["header"];
  readonly resource_documentation: string;
  readonly mcp_spec_version: typeof MCP_OAUTH_SPEC_VERSION;
  readonly oauth_requirements: {
    readonly pkce_code_challenge_methods_supported: readonly ["S256"];
    readonly rfc8707_resource_indicator_required: true;
    readonly rfc9207_iss_verification_required: true;
    readonly token_passthrough_prohibited: true;
    readonly client_registration_method: "client_id_metadata_document";
    readonly dynamic_client_registration_supported: false;
  };
}

export type ValidationCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export function buildProtectedResourceMetadata(config: AppConfig): ProtectedResourceMetadata {
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const scopes = config.MCP_OAUTH_SCOPES.split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);

  return {
    resource: `${baseUrl}/mcp`,
    authorization_servers: config.MCP_OAUTH_ISSUER ? [config.MCP_OAUTH_ISSUER.replace(/\/+$/, "")] : [],
    scopes_supported: scopes,
    bearer_methods_supported: ["header"],
    resource_documentation: `${baseUrl}/llms.txt`,
    mcp_spec_version: MCP_OAUTH_SPEC_VERSION,
    oauth_requirements: {
      pkce_code_challenge_methods_supported: ["S256"],
      rfc8707_resource_indicator_required: true,
      rfc9207_iss_verification_required: true,
      token_passthrough_prohibited: true,
      client_registration_method: "client_id_metadata_document",
      dynamic_client_registration_supported: false,
    },
  };
}

export function buildWwwAuthenticateResourceMetadataHeader(
  publicBaseUrl: string,
  error?: string,
  errorDescription?: string
): string {
  const baseUrl = publicBaseUrl.replace(/\/+$/, "");
  const parts = [`Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`];
  if (error) {
    parts.push(`error="${error.replaceAll('"', '\\"')}"`);
  }
  if (errorDescription) {
    parts.push(`error_description="${errorDescription.replaceAll('"', '\\"')}"`);
  }
  return parts.join(", ");
}

export function validatePkceS256(params: {
  readonly codeChallengeMethod: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
}): ValidationCheckResult {
  if (params.codeChallengeMethod !== "S256") {
    return {
      ok: false,
      reason: "OAuth 2.1 requires PKCE code_challenge_method 'S256' ('plain' is prohibited).",
    };
  }
  if (!PKCE_VERIFIER_RE.test(params.codeVerifier)) {
    return {
      ok: false,
      reason: "PKCE code_verifier must be 43-128 unreserved RFC 7636 characters.",
    };
  }
  const computed = createHash("sha256").update(params.codeVerifier, "ascii").digest("base64url");
  const computedBuf = Buffer.from(computed, "utf8");
  const challengeBuf = Buffer.from(params.codeChallenge, "utf8");
  if (
    computedBuf.byteLength !== challengeBuf.byteLength ||
    !timingSafeEqual(computedBuf, challengeBuf)
  ) {
    return { ok: false, reason: "PKCE S256 code_verifier does not match code_challenge." };
  }
  return { ok: true };
}

export function validateAuthorizationCallbackIss(params: {
  readonly callbackIss: string | undefined;
  readonly expectedIssuer: string;
}): ValidationCheckResult {
  if (!params.callbackIss || params.callbackIss.trim().length === 0) {
    return { ok: false, reason: "Missing RFC 9207 'iss' parameter on authorization response." };
  }
  const actual = params.callbackIss.trim().replace(/\/+$/, "");
  const expected = params.expectedIssuer.trim().replace(/\/+$/, "");
  if (actual !== expected) {
    return {
      ok: false,
      reason: `RFC 9207 issuer mismatch: expected '${expected}', got '${actual}'.`,
    };
  }
  return { ok: true };
}

export function validateClientIdMetadataDocumentUrl(clientIdUrl: string): ValidationCheckResult {
  let parsed: URL;
  try {
    parsed = new URL(clientIdUrl);
  } catch {
    return { ok: false, reason: "CIMD client_id must be a valid HTTPS URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "CIMD client_id URL must use https://." };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return { ok: false, reason: "CIMD client_id URL must not contain userinfo or fragments." };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || isIP(host) !== 0) {
    return {
      ok: false,
      reason: "CIMD client_id URL must use a public DNS hostname, not localhost or an IP literal.",
    };
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    return { ok: false, reason: "CIMD client_id URL must include a non-root metadata document path." };
  }
  return { ok: true };
}

export function validateOAuthAccessTokenClaims(
  claims: {
    readonly iss?: string;
    readonly aud?: string | readonly string[];
    readonly exp?: number;
    readonly nbf?: number;
  },
  options: {
    readonly expectedIssuer: string;
    readonly expectedResource: string;
    readonly nowSec?: number;
  }
): ValidationCheckResult {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const expectedIss = options.expectedIssuer.replace(/\/+$/, "");
  const actualIss = claims.iss?.replace(/\/+$/, "");
  if (!actualIss || actualIss !== expectedIss) {
    return { ok: false, reason: "Token issuer ('iss') does not match configured Authorization Server." };
  }

  const audiences = Array.isArray(claims.aud)
    ? claims.aud
    : typeof claims.aud === "string"
      ? [claims.aud]
      : [];
  const normalizedTarget = options.expectedResource.replace(/\/+$/, "");
  const audMatches = audiences.some((aud) => aud.replace(/\/+$/, "") === normalizedTarget);
  if (!audMatches) {
    return {
      ok: false,
      reason: `RFC 8707 audience binding failed: token is not issued for resource '${normalizedTarget}' (token passthrough prohibited).`,
    };
  }

  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= nowSec) {
    return { ok: false, reason: "Access token has expired or lacks a numeric 'exp' claim." };
  }
  if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > nowSec)) {
    return { ok: false, reason: "Access token is not yet valid ('nbf' is in the future)." };
  }
  return { ok: true };
}

const CIMD_PRIVATE_BLOCKLIST = new BlockList();
CIMD_PRIVATE_BLOCKLIST.addSubnet("0.0.0.0", 8, "ipv4");
CIMD_PRIVATE_BLOCKLIST.addSubnet("10.0.0.0", 8, "ipv4");
CIMD_PRIVATE_BLOCKLIST.addSubnet("100.64.0.0", 10, "ipv4");
CIMD_PRIVATE_BLOCKLIST.addSubnet("127.0.0.0", 8, "ipv4");
CIMD_PRIVATE_BLOCKLIST.addSubnet("169.254.0.0", 16, "ipv4");
CIMD_PRIVATE_BLOCKLIST.addSubnet("172.16.0.0", 12, "ipv4");
CIMD_PRIVATE_BLOCKLIST.addSubnet("192.168.0.0", 16, "ipv4");
CIMD_PRIVATE_BLOCKLIST.addSubnet("224.0.0.0", 4, "ipv4");
CIMD_PRIVATE_BLOCKLIST.addSubnet("240.0.0.0", 4, "ipv4");
CIMD_PRIVATE_BLOCKLIST.addAddress("::", "ipv6");
CIMD_PRIVATE_BLOCKLIST.addAddress("::1", "ipv6");
CIMD_PRIVATE_BLOCKLIST.addSubnet("fc00::", 7, "ipv6");
CIMD_PRIVATE_BLOCKLIST.addSubnet("fe80::", 10, "ipv6");
CIMD_PRIVATE_BLOCKLIST.addSubnet("ff00::", 8, "ipv6");

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const version = isIP(ip);
  if (version === 0) {
    return true;
  }
  if (version === 4) {
    return CIMD_PRIVATE_BLOCKLIST.check(ip, "ipv4");
  }
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const mappedV4 = lower.slice("::ffff:".length);
    if (isIP(mappedV4) === 4) {
      return CIMD_PRIVATE_BLOCKLIST.check(mappedV4, "ipv4");
    }
  }
  return CIMD_PRIVATE_BLOCKLIST.check(ip, "ipv6");
}

export async function validateClientIdMetadataDocumentUrlWithDns(
  clientIdUrl: string,
  resolveHostFn?: (hostname: string) => Promise<ReadonlyArray<{ readonly address: string }>>
): Promise<ValidationCheckResult> {
  const syntaxCheck = validateClientIdMetadataDocumentUrl(clientIdUrl);
  if (!syntaxCheck.ok) {
    return syntaxCheck;
  }
  const hostname = new URL(clientIdUrl).hostname.replace(/^\[|\]$/g, "");
  let resolved: ReadonlyArray<{ readonly address: string }>;
  try {
    resolved = resolveHostFn
      ? await resolveHostFn(hostname)
      : await lookup(hostname, { all: true });
  } catch {
    return { ok: false, reason: "CIMD hostname DNS resolution failed." };
  }
  if (resolved.length === 0) {
    return { ok: false, reason: "CIMD hostname resolved to zero IP addresses." };
  }
  for (const record of resolved) {
    if (isBlockedIpAddress(record.address)) {
      return {
        ok: false,
        reason: "CIMD hostname resolves to a blocked private, loopback, or link-local IP address.",
      };
    }
  }
  return { ok: true };
}

interface JwkRecord {
  readonly kty?: string;
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
  readonly [key: string]: unknown;
}

const ALLOWED_JWT_ALGS = new Set(["RS256", "ES256", "EdDSA"]);
const JWKS_CACHE_TTL_MS = 300_000;
const JwksResponseSchema = z.object({
  keys: z.array(z.record(z.string(), z.unknown())),
});
const jwksCache = new Map<string, { readonly expiresAtMs: number; readonly keys: readonly JwkRecord[] }>();

export type OAuthJwtVerificationResult =
  | {
      readonly ok: true;
      readonly subject?: string;
      readonly scopes: readonly string[];
      readonly claims: Record<string, unknown>;
    }
  | { readonly ok: false; readonly reason: string };

export async function verifyOAuthJwtAccessToken(
  token: string,
  options: {
    readonly issuer: string;
    readonly jwksUri: string;
    readonly expectedResource: string;
    readonly fetchImpl?: typeof fetch;
    readonly nowEpochSeconds?: number;
  }
): Promise<OAuthJwtVerificationResult> {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, reason: "Malformed OAuth JWT access token." };
  }
  const [headerB64, payloadB64, sigB64] = parts;

  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as Record<string, unknown>;
    claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "Invalid OAuth JWT base64url JSON encoding." };
  }

  const alg = typeof header["alg"] === "string" ? header["alg"] : "";
  if (!ALLOWED_JWT_ALGS.has(alg)) {
    return {
      ok: false,
      reason: `Unsupported or insecure JWT algorithm '${alg || "none"}'; expected RS256, ES256, or EdDSA.`,
    };
  }
  const kid = typeof header["kid"] === "string" ? header["kid"] : undefined;

  const nowMs = (options.nowEpochSeconds ?? Math.floor(Date.now() / 1000)) * 1000;
  let cached = jwksCache.get(options.jwksUri);
  const findCandidateKeys = (keys: readonly JwkRecord[]): readonly JwkRecord[] =>
    keys.filter((k) => {
      if (k.use && k.use !== "sig") {
        return false;
      }
      if (kid && k.kid !== kid) {
        return false;
      }
      if (k.alg && k.alg !== alg) {
        return false;
      }
      return true;
    });

  if (!cached || cached.expiresAtMs <= nowMs || (kid && findCandidateKeys(cached.keys).length === 0)) {
    try {
      const jwks = await strictFetchJson(
        options.jwksUri,
        {
          method: "GET",
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        },
        JwksResponseSchema
      );
      const keys = jwks.keys as readonly JwkRecord[];
      cached = { expiresAtMs: nowMs + JWKS_CACHE_TTL_MS, keys };
      jwksCache.set(options.jwksUri, cached);
    } catch {
      return { ok: false, reason: "Failed to fetch Authorization Server JWKS." };
    }
  }

  const candidates = findCandidateKeys(cached.keys);
  if (candidates.length === 0) {
    return { ok: false, reason: "No matching signing JWK found in JWKS." };
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
  const signatureBytes = Buffer.from(sigB64, "base64url");
  let signatureValid = false;

  for (const jwk of candidates) {
    try {
      const keyObj = createPublicKey({
        key: jwk as unknown as import("node:crypto").JsonWebKey,
        format: "jwk",
      });
      if (alg === "RS256") {
        signatureValid = cryptoVerify("sha256", signingInput, keyObj, signatureBytes);
      } else if (alg === "ES256") {
        signatureValid = cryptoVerify(
          "sha256",
          signingInput,
          { key: keyObj, dsaEncoding: "ieee-p1363" },
          signatureBytes
        );
      } else {
        signatureValid = cryptoVerify(null, signingInput, keyObj, signatureBytes);
      }
      if (signatureValid) {
        break;
      }
    } catch {
      continue;
    }
  }

  if (!signatureValid) {
    return { ok: false, reason: "OAuth JWT signature verification failed." };
  }

  const claimCheck = validateOAuthAccessTokenClaims(
    {
      ...(typeof claims["iss"] === "string" ? { iss: claims["iss"] } : {}),
      ...(typeof claims["aud"] === "string" || Array.isArray(claims["aud"])
        ? { aud: claims["aud"] as string | string[] }
        : {}),
      ...(typeof claims["exp"] === "number" ? { exp: claims["exp"] } : {}),
      ...(typeof claims["nbf"] === "number" ? { nbf: claims["nbf"] } : {}),
    },
    {
      expectedIssuer: options.issuer,
      expectedResource: options.expectedResource,
      nowSec: Math.floor(nowMs / 1000),
    }
  );
  if (!claimCheck.ok) {
    return claimCheck;
  }

  const scopeStr = typeof claims["scope"] === "string" ? claims["scope"] : "";
  const scopes = scopeStr
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const subject = typeof claims["sub"] === "string" ? claims["sub"] : undefined;

  return {
    ok: true,
    ...(subject !== undefined ? { subject } : {}),
    scopes,
    claims,
  };
}
