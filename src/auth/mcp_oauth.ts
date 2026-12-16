import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { AppConfig } from "../config.js";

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
