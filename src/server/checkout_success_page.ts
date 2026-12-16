import { createHash } from "node:crypto";
import type { ApiKeyTier, RevealCheckoutKeyResult } from "../payments/api_key_store.js";
import { renderSiteFooter } from "./site_chrome.js";

export const CHECKOUT_SUCCESS_CSS = `
:root {
  --bg: #f8fafc;
  --surface: #ffffff;
  --surface-subtle: #f1f5f9;
  --fg: #0f172a;
  --muted: #475569;
  --border: #cbd5e1;
  --accent: #0f766e;
  --accent-hover: #115e59;
  --accent-fg: #ffffff;
  --status-bg: #ecfdf5;
  --status-fg: #065f46;
  --status-border: #a7f3d0;
  --warn-bg: #fffbeb;
  --warn-fg: #92400e;
  --warn-border: #fde68a;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0b1120;
    --surface: #111827;
    --surface-subtle: #1e293b;
    --fg: #f8fafc;
    --muted: #94a3b8;
    --border: #334155;
    --accent: #14b8a6;
    --accent-hover: #2dd4bf;
    --accent-fg: #042f2e;
    --status-bg: #064e3b;
    --status-fg: #a7f3d0;
    --status-border: #047857;
    --warn-bg: #451a03;
    --warn-fg: #fde68a;
    --warn-border: #92400e;
  }
}
*, *::before, *::after { box-sizing: border-box; }
html { color-scheme: light dark; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: var(--sans);
  font-size: 0.9375rem;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
.wrap {
  max-width: 820px;
  margin: 0 auto;
  padding: 28px 16px 48px;
}
header {
  padding-bottom: 20px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 24px;
}
.eyebrow {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 4px;
  font-size: 0.8125rem;
  font-weight: 600;
  background: var(--status-bg);
  color: var(--status-fg);
  border: 1px solid var(--status-border);
  margin-bottom: 12px;
}
h1 {
  margin: 0 0 8px;
  font-size: 1.625rem;
  line-height: 1.25;
  letter-spacing: -0.02em;
  font-weight: 600;
}
h2 {
  margin: 24px 0 10px;
  font-size: 1.0625rem;
  font-weight: 600;
}
p { margin: 0 0 12px; }
.lead { color: var(--muted); }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 16px;
  margin-bottom: 16px;
}
.notice {
  background: var(--warn-bg);
  color: var(--warn-fg);
  border: 1px solid var(--warn-border);
  border-radius: 8px;
  padding: 12px 16px;
  font-size: 0.875rem;
  margin-bottom: 16px;
}
.meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}
.card-label {
  display: block;
  font-size: 0.8125rem;
  color: var(--muted);
  margin-bottom: 4px;
}
.card-value {
  font-family: var(--mono);
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}
pre {
  margin: 0 0 16px;
  padding: 14px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow-x: auto;
  font-family: var(--mono);
  font-size: 0.8125rem;
  line-height: 1.5;
}
code {
  font-family: var(--mono);
  font-size: 0.85em;
  background: var(--surface-subtle);
  padding: 2px 4px;
  border-radius: 4px;
}
pre code {
  background: transparent;
  padding: 0;
  font-size: inherit;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 20px;
}
.btn {
  display: inline-flex;
  align-items: center;
  padding: 8px 14px;
  border-radius: 6px;
  font-size: 0.875rem;
  font-weight: 600;
  text-decoration: none;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
}
.btn:hover { background: var(--surface-subtle); }
.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-fg);
}
.btn-primary:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
}
`.trim();

const CHECKOUT_SUCCESS_STYLE_SHA256 = createHash("sha256")
  .update(CHECKOUT_SUCCESS_CSS, "utf8")
  .digest("base64");

export const CHECKOUT_SUCCESS_CSP =
  `default-src 'none'; style-src 'sha256-${CHECKOUT_SUCCESS_STYLE_SHA256}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function tierDisplayName(tier: ApiKeyTier): string {
  return tier === "pro_monthly" ? "Pro Monthly" : "Credit Pack";
}

export function renderCheckoutSuccessPage(params: {
  readonly result: RevealCheckoutKeyResult;
  readonly publicBaseUrl: string;
}): string {
  const mcpUrl = `${params.publicBaseUrl.replace(/\/+$/, "")}/mcp`;
  const { result } = params;

  const refreshMeta =
    result.status === "pending" ? '\n  <meta http-equiv="refresh" content="3">' : "";

  let eyebrow = "Tariffbench MCP API Key";
  let title = "Checkout Complete";
  let bodyContent = "";

  if (result.status === "revealed") {
    eyebrow = "Payment Confirmed &middot; One-Time Key Reveal";
    title = "Your Tariffbench MCP Bearer API Key";
    const mcpConfigJson = JSON.stringify(
      {
        mcpServers: {
          tariffbench: {
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${result.apiKey}`,
            },
          },
        },
      },
      null,
      2
    );
    const curlExample = [
      `curl -sS -X POST "${mcpUrl}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "Authorization: Bearer ${result.apiKey}" \\`,
      `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tariff_lookup","arguments":{"jurisdiction":"GB","code":"3209100000"}}}'`,
    ].join("\n");

    const emailNote = result.email
      ? `<p class="lead">A backup copy is also sent to <code>${escapeHtml(result.email)}</code> when welcome email delivery is enabled.</p>`
      : "";

    bodyContent = `
      <div class="notice"><strong>Save this key now:</strong> For your security, the full API key is displayed only once and has now been purged from temporary checkout storage. Refreshing this page will not show it again.</div>
      <div class="meta-grid">
        <div class="card">
          <span class="card-label">Plan Tier</span>
          <span class="card-value">${escapeHtml(tierDisplayName(result.tier))}</span>
        </div>
        <div class="card">
          <span class="card-label">Included Balance</span>
          <span class="card-value">${escapeHtml(result.callsRemaining.toLocaleString("en-US"))} calls</span>
        </div>
        <div class="card">
          <span class="card-label">Key Prefix</span>
          <span class="card-value">${escapeHtml(result.keyPrefix)}&hellip;</span>
        </div>
      </div>
      ${emailNote}
      <h2>Bearer API Key</h2>
      <pre><code>${escapeHtml(result.apiKey)}</code></pre>
      <h2>Claude Desktop / Cursor MCP Configuration</h2>
      <pre><code>${escapeHtml(mcpConfigJson)}</code></pre>
      <h2>Verify with curl (1 call per single tool, 10 calls per bulk tool)</h2>
      <pre><code>${escapeHtml(curlExample)}</code></pre>
    `;
  } else if (result.status === "already_revealed") {
    eyebrow = "Already Claimed";
    title = "API Key Previously Revealed";
    bodyContent = `
      <div class="card">
        <p>The one-time reveal for your <strong>${escapeHtml(tierDisplayName(result.tier))}</strong> key (prefix <code>${escapeHtml(result.keyPrefix)}&hellip;</code>, initial grant <code>${escapeHtml(result.callsRemaining.toLocaleString("en-US"))}</code> calls) has already been completed.</p>
        <p class="lead">Tariffbench MCP stores only a SHA-256 hash of active API keys and cannot redisplay a previously revealed key. Check your saved credentials or Stripe Checkout confirmation email.</p>
      </div>
    `;
  } else if (result.status === "pending") {
    eyebrow = "Provisioning In Progress";
    title = "Finalizing Your Tariffbench MCP API Key";
    bodyContent = `
      <div class="card">
        <p>Waiting for Stripe payment confirmation webhook to finish provisioning your API key.</p>
        <p class="lead">This page refreshes automatically every 3 seconds. Do not close this tab if you want to copy your key directly here.</p>
      </div>
    `;
  } else {
    eyebrow = "Reveal Window Expired";
    title = "One-Time Reveal Window Expired";
    bodyContent = `
      <div class="notice"><strong>Reveal expired:</strong> The 15-minute one-time reveal window for your <strong>${escapeHtml(tierDisplayName(result.tier))}</strong> key (prefix <code>${escapeHtml(result.keyPrefix)}&hellip;</code>) has expired and the temporary plaintext copy has been cleared.</div>
      <div class="card">
        <p class="lead">Check your Stripe Checkout email inbox for your welcome email copy, or contact Tariffbench MCP support with your key prefix and Stripe receipt.</p>
      </div>
    `;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${refreshMeta}
  <title>${escapeHtml(title)} — Tariffbench MCP</title>
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${CHECKOUT_SUCCESS_CSS}</style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="eyebrow">${eyebrow}</div>
      <h1>${escapeHtml(title)}</h1>
    </header>
    <main>
      ${bodyContent}
      <div class="actions">
        <a class="btn btn-primary" href="/">Back to Tariffbench MCP</a>
        <a class="btn" href="/billing">Manage Billing / Cancel in 1 Click</a>
        <a class="btn" href="/llms.txt">View /llms.txt</a>
      </div>
    </main>
    ${renderSiteFooter()}
  </div>
</body>
</html>
`;
}
