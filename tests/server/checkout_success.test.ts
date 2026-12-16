import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CHECKOUT_SUCCESS_CSP,
  CHECKOUT_SUCCESS_CSS,
  renderCheckoutSuccessPage,
} from "../../src/server/checkout_success_page.js";

describe("renderCheckoutSuccessPage", () => {
  it("computes hash-pinned zero-JS CSP matching CHECKOUT_SUCCESS_CSS", () => {
    const expectedHash = createHash("sha256")
      .update(CHECKOUT_SUCCESS_CSS, "utf8")
      .digest("base64");
    expect(CHECKOUT_SUCCESS_CSP).toBe(
      `default-src 'none'; style-src 'sha256-${expectedHash}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
    );
    expect(CHECKOUT_SUCCESS_CSP).not.toContain("unsafe-inline");
  });

  it("renders revealed state with API key, Bearer MCP config, escaped dynamic values, and zero scripts", () => {
    const html = renderCheckoutSuccessPage({
      publicBaseUrl: "https://api.paidmcp.dev/",
      result: {
        status: "revealed",
        apiKey: "pmcp_live_SecretKey1234567890abcdef1234567890",
        keyPrefix: "pmcp_live_Secret",
        tier: "pro_monthly",
        callsRemaining: 1500,
        email: "user+<script>alert(1)</script>@example.com",
      },
    });

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain(`<style>${CHECKOUT_SUCCESS_CSS}</style>`);
    expect(html).toContain("Your Tariffbench MCP Bearer API Key");
    expect(html).toContain("— Tariffbench MCP</title>");
    expect(html).toContain("Back to Tariffbench MCP");
    expect(html).toContain("&quot;tariffbench&quot;:");
    expect(html).not.toContain("PaidMCP");
    expect(html).toContain("pmcp_live_SecretKey1234567890abcdef1234567890");
    expect(html).toContain("Bearer pmcp_live_SecretKey1234567890abcdef1234567890");
    expect(html).toContain("https://api.paidmcp.dev/mcp");
    expect(html).toContain("1,500");
    expect(html).toContain("Pro Monthly");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it("renders pending state with 3-second meta refresh and already_revealed / expired states without leaking keys", () => {
    const pendingHtml = renderCheckoutSuccessPage({
      publicBaseUrl: "https://api.paidmcp.dev",
      result: { status: "pending" },
    });
    expect(pendingHtml).toContain('<meta http-equiv="refresh" content="3">');
    expect(pendingHtml).toContain("Finalizing Your Tariffbench MCP API Key");
    expect(pendingHtml).not.toContain("PaidMCP");
    expect(pendingHtml).not.toContain("<script");

    const alreadyRevealedHtml = renderCheckoutSuccessPage({
      publicBaseUrl: "https://api.paidmcp.dev",
      result: {
        status: "already_revealed",
        keyPrefix: "pmcp_live_AbCdEf",
        tier: "credit_pack",
        callsRemaining: 250,
      },
    });
    expect(alreadyRevealedHtml).toContain("pmcp_live_AbCdEf");
    expect(alreadyRevealedHtml).toContain("Credit Pack");
    expect(alreadyRevealedHtml).toContain("Tariffbench MCP stores only a SHA-256 hash");
    expect(alreadyRevealedHtml).not.toContain("PaidMCP");
    expect(alreadyRevealedHtml).not.toContain('http-equiv="refresh"');
    expect(alreadyRevealedHtml).not.toContain("<script");

    const expiredHtml = renderCheckoutSuccessPage({
      publicBaseUrl: "https://api.paidmcp.dev",
      result: {
        status: "expired",
        keyPrefix: "pmcp_live_XyZ123",
        tier: "pro_monthly",
      },
    });
    expect(expiredHtml).toContain("pmcp_live_XyZ123");
    expect(expiredHtml).toContain("expired");
    expect(expiredHtml).toContain("contact Tariffbench MCP support");
    expect(expiredHtml).not.toContain("PaidMCP");
    expect(expiredHtml).not.toContain('http-equiv="refresh"');
    expect(expiredHtml).not.toContain("<script");
  });
});
