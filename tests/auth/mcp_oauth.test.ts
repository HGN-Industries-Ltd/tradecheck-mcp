import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  MCP_OAUTH_SPEC_VERSION,
  buildProtectedResourceMetadata,
  buildWwwAuthenticateResourceMetadataHeader,
  validateAuthorizationCallbackIss,
  validateClientIdMetadataDocumentUrl,
  validateOAuthAccessTokenClaims,
  validatePkceS256,
} from "../../src/auth/mcp_oauth.js";

describe("MCP OAuth 2.1 (2026-07-28 Spec) Compliance", () => {
  it("builds RFC 9728 Protected Resource Metadata in standby and active modes", () => {
    const standbyConfig = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
    });
    const standbyMeta = buildProtectedResourceMetadata(standbyConfig);
    expect(standbyMeta.resource).toBe("https://mcp.hgn.industries/mcp");
    expect(standbyMeta.authorization_servers).toEqual([]);
    expect(standbyMeta.mcp_spec_version).toBe(MCP_OAUTH_SPEC_VERSION);
    expect(standbyMeta.oauth_requirements.dynamic_client_registration_supported).toBe(false);
    expect(standbyMeta.oauth_requirements.client_registration_method).toBe(
      "client_id_metadata_document"
    );

    const activeConfig = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries/",
      MCP_OAUTH_ISSUER: "https://auth.hgn.industries",
      MCP_OAUTH_SCOPES: "mcp:tools:read, mcp:tools:call",
    });
    const activeMeta = buildProtectedResourceMetadata(activeConfig);
    expect(activeMeta.authorization_servers).toEqual(["https://auth.hgn.industries"]);
    expect(activeMeta.scopes_supported).toEqual(["mcp:tools:read", "mcp:tools:call"]);
  });

  it("formats RFC 9728 WWW-Authenticate Bearer resource_metadata header", () => {
    expect(buildWwwAuthenticateResourceMetadataHeader("https://mcp.hgn.industries/")).toBe(
      'Bearer resource_metadata="https://mcp.hgn.industries/.well-known/oauth-protected-resource"'
    );
    expect(
      buildWwwAuthenticateResourceMetadataHeader(
        "https://mcp.hgn.industries",
        "invalid_token",
        "Audience mismatch"
      )
    ).toBe(
      'Bearer resource_metadata="https://mcp.hgn.industries/.well-known/oauth-protected-resource", error="invalid_token", error_description="Audience mismatch"'
    );
  });

  it("enforces PKCE S256 strictly and rejects plain method or bad verifier", () => {
    const verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~";
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");

    expect(
      validatePkceS256({
        codeChallengeMethod: "S256",
        codeVerifier: verifier,
        codeChallenge: challenge,
      })
    ).toEqual({ ok: true });

    expect(
      validatePkceS256({
        codeChallengeMethod: "plain",
        codeVerifier: verifier,
        codeChallenge: verifier,
      }).ok
    ).toBe(false);

    expect(
      validatePkceS256({
        codeChallengeMethod: "S256",
        codeVerifier: "too_short",
        codeChallenge: challenge,
      }).ok
    ).toBe(false);
  });

  it("validates RFC 9207 iss, CIMD HTTPS client_id URLs, and RFC 8707 audience-bound token claims", () => {
    expect(
      validateAuthorizationCallbackIss({
        callbackIss: "https://auth.hgn.industries/",
        expectedIssuer: "https://auth.hgn.industries/",
      })
    ).toEqual({ ok: true });
    expect(
      validateAuthorizationCallbackIss({
        callbackIss: "https://evil.example",
        expectedIssuer: "https://auth.hgn.industries",
      }).ok
    ).toBe(false);

    expect(
      validateClientIdMetadataDocumentUrl("https://app.example.com/oauth/client.json")
    ).toEqual({ ok: true });
    expect(validateClientIdMetadataDocumentUrl("http://app.example.com/client.json").ok).toBe(
      false
    );
    expect(validateClientIdMetadataDocumentUrl("https://127.0.0.1/client.json").ok).toBe(false);
    expect(validateClientIdMetadataDocumentUrl("https://app.example.com/").ok).toBe(false);

    const validClaims = validateOAuthAccessTokenClaims(
      {
        iss: "https://auth.hgn.industries",
        aud: "https://mcp.hgn.industries/mcp",
        exp: 2000,
        nbf: 1000,
      },
      {
        expectedIssuer: "https://auth.hgn.industries",
        expectedResource: "https://mcp.hgn.industries/mcp",
        nowSec: 1500,
      }
    );
    expect(validClaims).toEqual({ ok: true });

    // Token passthrough / wrong audience MUST fail
    const wrongAud = validateOAuthAccessTokenClaims(
      {
        iss: "https://auth.hgn.industries",
        aud: ["https://other-api.example.com"],
        exp: 2000,
      },
      {
        expectedIssuer: "https://auth.hgn.industries",
        expectedResource: "https://mcp.hgn.industries/mcp",
        nowSec: 1500,
      }
    );
    expect(wrongAud.ok).toBe(false);

    // Additional edge cases: malformed CIMD, userinfo/hash, localhost, PKCE length/mismatch, iss missing, nbf future, expired token
    expect(validateClientIdMetadataDocumentUrl("not-a-url").ok).toBe(false);
    expect(validateClientIdMetadataDocumentUrl("https://user:pass@app.example.com/c.json").ok).toBe(false);
    expect(validateClientIdMetadataDocumentUrl("https://app.example.com/c.json#frag").ok).toBe(false);
    expect(validateClientIdMetadataDocumentUrl("https://localhost/c.json").ok).toBe(false);
    expect(
      validateAuthorizationCallbackIss({
        callbackIss: "",
        expectedIssuer: "https://auth.hgn.industries",
      }).ok
    ).toBe(false);
    expect(
      validatePkceS256({
        codeChallengeMethod: "S256",
        codeVerifier: "a".repeat(50),
        codeChallenge: "mismatch",
      }).ok
    ).toBe(false);
    expect(
      validateOAuthAccessTokenClaims(
        { iss: "https://other", aud: "https://mcp.hgn.industries/mcp", exp: 2000 },
        { expectedIssuer: "https://auth.hgn.industries", expectedResource: "https://mcp.hgn.industries/mcp", nowSec: 1500 }
      ).ok
    ).toBe(false);
    expect(
      validateOAuthAccessTokenClaims(
        { iss: "https://auth.hgn.industries", aud: "https://mcp.hgn.industries/mcp", exp: 1000 },
        { expectedIssuer: "https://auth.hgn.industries", expectedResource: "https://mcp.hgn.industries/mcp", nowSec: 1500 }
      ).ok
    ).toBe(false);
    expect(
      validateOAuthAccessTokenClaims(
        { iss: "https://auth.hgn.industries", aud: "https://mcp.hgn.industries/mcp", exp: 2000, nbf: 1800 },
        { expectedIssuer: "https://auth.hgn.industries", expectedResource: "https://mcp.hgn.industries/mcp", nowSec: 1500 }
      ).ok
    ).toBe(false);
  });
});
