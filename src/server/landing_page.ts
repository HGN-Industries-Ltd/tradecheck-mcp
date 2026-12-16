import { createHash } from "node:crypto";
import type { AppConfig } from "../config.js";
import { STRIPE_MPP_MIN_AMOUNT_USD } from "../payments/types.js";
import type { SnapshotManifest } from "../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../tools/registry.js";
import { renderSiteFooter, renderTopNav } from "./site_chrome.js";

export const LANDING_PAGE_CSS = `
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
.skip-link {
  position: absolute;
  left: -9999px;
  top: 8px;
  padding: 8px 12px;
  background: var(--accent);
  color: var(--accent-fg);
  border-radius: 4px;
  text-decoration: none;
  font-weight: 600;
}
.skip-link:focus { left: 16px; z-index: 10; }
.wrap {
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px 16px 48px;
}
.top-nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding-bottom: 16px;
  margin-bottom: 24px;
  border-bottom: 1px solid var(--border);
}
.nav-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  font-weight: 600;
  color: var(--fg);
  text-decoration: none;
}
.nav-brand:hover { color: var(--accent); }
.nav-links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}
.nav-link {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 4px 10px;
  border-radius: 6px;
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--muted);
  text-decoration: none;
  transition: background-color 120ms ease, color 120ms ease;
}
.nav-link:hover {
  color: var(--fg);
  background: var(--surface-subtle);
}
.nav-link[aria-current="page"] {
  color: var(--accent);
  font-weight: 600;
  background: var(--status-bg);
}
header {
  padding-bottom: 24px;
  border-bottom: 1px solid var(--border);
}
.eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 4px;
  font-size: 0.8125rem;
  font-weight: 600;
  background: var(--status-bg);
  color: var(--status-fg);
  border: 1px solid var(--status-border);
  margin-bottom: 12px;
}
.status-badge-warn {
  background: var(--warn-bg);
  color: var(--warn-fg);
  border-color: var(--warn-border);
}
h1 {
  margin: 0 0 8px;
  font-size: 1.75rem;
  line-height: 1.25;
  letter-spacing: -0.02em;
  font-weight: 600;
}
h2 {
  margin: 0 0 12px;
  font-size: 1.125rem;
  line-height: 1.35;
  font-weight: 600;
}
h3 {
  margin: 0 0 6px;
  font-size: 0.9375rem;
  line-height: 1.35;
  font-weight: 600;
}
p { margin: 0 0 12px; }
a {
  color: var(--accent);
  text-underline-offset: 2px;
}
a:hover { color: var(--accent-hover); }
.lead {
  color: var(--muted);
  max-width: 68ch;
  margin-bottom: 20px;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.actions + .card,
.actions + .snippets,
.rail-list + .actions {
  margin-top: 16px;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 10px 16px;
  border-radius: 6px;
  font-size: 0.875rem;
  font-weight: 600;
  text-decoration: none;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  transition: background-color 120ms ease, border-color 120ms ease, transform 80ms ease;
}
.btn:hover { background: var(--surface-subtle); border-color: var(--muted); color: var(--fg); }
.btn:active { transform: translateY(1px); }
.btn:focus-visible, a:focus-visible, summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-fg);
}
.btn-primary:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: var(--accent-fg);
}
section { margin-top: 32px; }
.meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
  gap: 12px;
}
.pricing-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 12px;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 16px;
}
.tier-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tier-card.is-featured {
  border-color: var(--accent);
}
.tier-price {
  font-size: 1.375rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}
.tier-card .actions {
  margin-top: auto;
  padding-top: 8px;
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
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.rail-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
  gap: 12px;
  list-style: none;
  padding: 0;
  margin: 0;
}
.rail-title {
  font-weight: 600;
  margin-bottom: 4px;
}
.rail-detail {
  font-size: 0.875rem;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.legal-section {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 20px 24px;
  margin-top: 16px;
}
.legal-section h2 { margin-bottom: 10px; }
.legal-section ul {
  margin: 8px 0 0;
  padding-left: 20px;
}
.legal-section li { margin-bottom: 6px; }
.legal-section p:last-child { margin-bottom: 0; }
.legal-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 12px;
  margin-top: 12px;
}
.notice {
  background: var(--warn-bg);
  color: var(--warn-fg);
  border: 1px solid var(--warn-border);
  border-radius: 8px;
  padding: 12px 16px;
  font-size: 0.875rem;
}
.table-wrap {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow-x: auto;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.875rem;
  text-align: left;
}
.catalog-table {
  table-layout: fixed;
  min-width: 780px;
}
.col-tool { width: 25%; }
.col-pack { width: 12%; }
.col-price { width: 9%; }
.col-desc { width: auto; }
th, td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
  line-height: 1.45;
}
tbody tr:last-child td { border-bottom: 0; }
tbody tr:hover td { background: var(--surface-subtle); }
th {
  background: var(--surface-subtle);
  font-weight: 600;
  font-size: 0.75rem;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--muted);
  white-space: nowrap;
}
.tool-cell {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
.tool-name {
  font-family: var(--mono);
  font-size: 0.8125rem;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.desc-cell {
  color: var(--muted);
  overflow-wrap: break-word;
}
.mono {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}
.num {
  text-align: right;
  white-space: nowrap;
}
.badge {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 4px;
  font-family: var(--mono);
  font-size: 0.75rem;
  white-space: nowrap;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  color: var(--fg);
}
.badge-preview {
  font-family: var(--sans);
  font-size: 0.6875rem;
  font-weight: 600;
  background: var(--warn-bg);
  border-color: var(--warn-border);
  color: var(--warn-fg);
}
code {
  font-family: var(--mono);
  font-size: 0.85em;
  background: var(--surface-subtle);
  padding: 2px 4px;
  border-radius: 4px;
}
pre {
  margin: 0;
  padding: 16px;
  max-width: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow-x: auto;
  font-family: var(--mono);
  font-size: 0.8125rem;
  line-height: 1.5;
}
pre code {
  background: transparent;
  padding: 0;
  font-size: inherit;
}
.snippets {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}
.snippets > div {
  min-width: 0;
}
.snippet-label {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--muted);
  margin-bottom: 8px;
}
footer {
  margin-top: 40px;
  padding-top: 20px;
  border-top: 1px solid var(--border);
  font-size: 0.8125rem;
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px 16px;
}
footer a {
  color: var(--muted);
  text-decoration: none;
  text-underline-offset: 2px;
}
footer a:hover { color: var(--accent); text-decoration: underline; }
`.trim();

const LANDING_PAGE_STYLE_SHA256 = createHash("sha256")
  .update(LANDING_PAGE_CSS, "utf8")
  .digest("base64");

export const LANDING_PAGE_CSP =
  `default-src 'none'; style-src 'sha256-${LANDING_PAGE_STYLE_SHA256}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

const landingPageRenderCache = new WeakMap<
  AppConfig,
  WeakMap<DeterministicToolRegistry, { readonly cacheKey: string; readonly html: string }>
>();

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function safeExternalHref(rawUrl: string | undefined): string | null {
  if (!rawUrl || !URL.canParse(rawUrl)) {
    return null;
  }
  const parsed = new URL(rawUrl);
  return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : null;
}

export function buildCursorInstallHref(config: AppConfig): string {
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const payload = {
    url: `${baseUrl}/mcp`,
    ...(config.FREE_TRIAL_DAILY_LIMIT > 0
      ? { headers: { Authorization: "Bearer tariffbench_trial" } }
      : {}),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=tariffbench&config=${encodeURIComponent(encoded)}`;
}

export function renderLandingPage(
  config: AppConfig,
  registry: DeterministicToolRegistry,
  snapshot: SnapshotManifest
): string {
  const tools = registry.listTools();
  const cacheKey = `${snapshot.schemaVersion}|${snapshot.builtAtUtc}|${snapshot.sqliteSha256}|${tools.length}|${config.FREE_TRIAL_DAILY_LIMIT}`;
  let byRegistry = landingPageRenderCache.get(config);
  const existing = byRegistry?.get(registry);
  if (existing && existing.cacheKey === cacheKey) {
    return existing.html;
  }

  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const mcpUrl = `${baseUrl}/mcp`;
  const cursorInstallHref = buildCursorInstallHref(config);
  const checkoutHref = safeExternalHref(config.STRIPE_CHECKOUT_URL);
  const creditPackHref = safeExternalHref(config.STRIPE_CREDIT_PACK_URL);
  const stripeActive = Boolean(config.STRIPE_PROFILE_ID && config.STRIPE_SECRET_KEY);
  const bearerKeysActive = config.API_KEY_STORE_MODE !== "disabled";

  const railItems: string[] = [];
  if (config.X402_RECEIVER_ADDRESS) {
    railItems.push(
      `<li class="card"><div class="rail-title">x402 Crypto Micropayments</div><div class="rail-detail">Exact per-call pricing from $0.03 USD in USDC on <code>${escapeHtml(config.X402_NETWORK)}</code> via <code>${escapeHtml(config.X402_FACILITATOR_URL)}</code>.<br>Receiver: <code>${escapeHtml(config.X402_RECEIVER_ADDRESS)}</code></div></li>`
    );
  }
  if (stripeActive && config.STRIPE_PROFILE_ID) {
    const tempoNote = config.STRIPE_TEMPO_DEPOSIT_ADDRESS
      ? `<br>Tempo stablecoins from $0.01 USD: <code>${escapeHtml(config.STRIPE_TEMPO_DEPOSIT_ADDRESS)}</code>`
      : "";
    const checkoutNote = checkoutHref
      ? ` Browser requests route to <a href="/checkout?plan=pro_monthly">Stripe Checkout (B2B gate)</a> (<code>${escapeHtml(checkoutHref)}</code>).`
      : "";
    railItems.push(
      `<li class="card"><div class="rail-title">Stripe Machine Payments Protocol (MPP)</div><div class="rail-detail">Profile <code>${escapeHtml(config.STRIPE_PROFILE_ID)}</code> ($${STRIPE_MPP_MIN_AMOUNT_USD.toFixed(2)} USD minimum per card charge; use bulk tools at $0.75&ndash;$1.00 for $0.03&ndash;$0.05/item card economics).${checkoutNote}${tempoNote}</div></li>`
    );
  }
  if (bearerKeysActive) {
    const checkoutLinks: string[] = [];
    if (checkoutHref) {
      checkoutLinks.push(
        `<a href="/checkout?plan=pro_monthly">$29/mo Pro (1,500 calls/mo)</a> (<code>${escapeHtml(checkoutHref)}</code>)`
      );
    }
    if (creditPackHref) {
      checkoutLinks.push(
        `<a href="/checkout?plan=credit_pack">$10 Credit Pack (250 calls)</a> (<code>${escapeHtml(creditPackHref)}</code>)`
      );
    }
    const linksNote =
      checkoutLinks.length > 0
        ? ` Instant key checkout: ${checkoutLinks.join(" &middot; ")} &middot; <a href="/billing">Manage / Cancel in 1 click</a>.`
        : "";
    railItems.push(
      `<li class="card"><div class="rail-title">Bearer API Key (Auto-Provisioned)</div><div class="rail-detail">Send <code>Authorization: Bearer pmcp_live_...</code> (1 call per single tool, 10 calls per bulk/batch tool).${linksNote}</div></li>`
    );
  }
  if (config.MCP_MARKETPLACE_API_KEY) {
    railItems.push(
      `<li class="card"><div class="rail-title">MCP Marketplace License Key</div><div class="rail-detail">Send <code>x-mcp-license-key</code> header ($29/mo tier for 1,500 calls/mo).</div></li>`
    );
  }

  const pricingCards: string[] = [];
  if (config.FREE_TRIAL_DAILY_LIMIT > 0) {
    pricingCards.push(
      `<div class="card tier-card"><div class="rail-title">Free Sandbox</div><div class="tier-price">$0</div><div class="rail-detail">${config.FREE_TRIAL_DAILY_LIMIT} single-tool calls/day via browser sandbox or <code>Bearer tariffbench_trial</code>. No card required.</div><div class="actions"><a class="btn" href="/try">Try Live Demo (Free)</a></div></div>`
    );
  }
  if (creditPackHref) {
    pricingCards.push(
      `<div class="card tier-card"><div class="rail-title">Credit Pack</div><div class="tier-price">$10 <span class="rail-detail">one-time</span></div><div class="rail-detail">250 paid calls via instant <code>pmcp_live_</code> Bearer key. B2B use only; zero-billing precheck on missed lookups.</div><div class="actions"><a class="btn" href="/checkout?plan=credit_pack">Credit Pack $10 (250 calls)</a></div></div>`
    );
  }
  if (checkoutHref) {
    pricingCards.push(
      `<div class="card tier-card is-featured"><div class="rail-title">Pro Monthly</div><div class="tier-price">$29/mo</div><div class="rail-detail">1,500 paid calls/month including 25-item batch tools. Business-to-business (B2B) use only. <a href="/billing">Cancel or manage online in 1 click</a> via Stripe Customer Portal.</div><div class="actions"><a class="btn btn-primary" href="/checkout?plan=pro_monthly">Pro $29/mo (1,500 calls)</a></div></div>`
    );
  }
  const pricingSection =
    pricingCards.length > 0
      ? `<section id="pricing" aria-labelledby="pricing-heading">
        <h2 id="pricing-heading">Plans &amp; Pricing</h2>
        <div class="pricing-grid">${pricingCards.join("")}</div>
      </section>`
      : "";

  const railsSection =
    railItems.length > 0
      ? `<ul class="rail-list">${railItems.join("")}</ul>`
      : `<div class="notice"><strong>Development standby:</strong> No live payment rail is configured in this environment. Set <code>X402_RECEIVER_ADDRESS</code>, <code>STRIPE_PROFILE_ID</code>, <code>API_KEY_STORE_MODE</code>, or <code>MCP_MARKETPLACE_API_KEY</code> to enable HTTP 402 billing.</div>`;

  const stripePriceCol = stripeActive ? `<col class="col-price">` : "";
  const stripePriceColHeader = stripeActive ? `<th class="num">Stripe MPP</th>` : "";
  const toolsSection =
    tools.length > 0
      ? `<div class="table-wrap"><table class="catalog-table"><colgroup><col class="col-tool"><col class="col-pack"><col class="col-price">${stripePriceCol}<col class="col-desc"></colgroup><thead><tr><th>Tool</th><th>Pack</th><th class="num">x402 USD</th>${stripePriceColHeader}<th>Description</th></tr></thead><tbody>${tools
          .map((tool) => {
            const stripeCell = stripeActive
              ? `<td class="mono num">$${Math.max(tool.priceUsd, STRIPE_MPP_MIN_AMOUNT_USD).toFixed(2)}</td>`
              : "";
            const previewBadge =
              tool.coverageTier === "preview_sample"
                ? `<span class="badge badge-preview">Preview (sample)</span>`
                : "";
            return `<tr><td><div class="tool-cell"><span class="tool-name">${escapeHtml(tool.name)}</span>${previewBadge}</div></td><td><span class="badge">${escapeHtml(tool.packId ?? "custom")}</span></td><td class="mono num">$${tool.priceUsd.toFixed(2)}</td>${stripeCell}<td class="desc-cell">${escapeHtml(tool.description)}</td></tr>`;
          })
          .join("")}</tbody></table></div>`
      : `<div class="notice"><strong>No tools registered:</strong> Check <code>ACTIVE_PACKS</code> configuration and snapshot integrity.</div>`;

  const mcpClientConfig = JSON.stringify(
    {
      mcpServers: {
        tariffbench: {
          url: mcpUrl,
          ...(config.FREE_TRIAL_DAILY_LIMIT > 0
            ? {
                headers: {
                  Authorization: "Bearer tariffbench_trial",
                },
              }
            : {}),
        },
      },
    },
    null,
    2
  );

  const discoveryCurl = [
    `curl -sS -X POST "${mcpUrl}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`,
  ].join("\n");

  const trialCurlBlock =
    config.FREE_TRIAL_DAILY_LIMIT > 0
      ? `<div>
            <div class="snippet-label">Try a Live UK CBAM Lookup Now (${config.FREE_TRIAL_DAILY_LIMIT} Free Trial Calls/Day, No Card Required)</div>
            <pre><code>${escapeHtml(
              [
                `curl -sS -X POST "${mcpUrl}" \\`,
                `  -H "Content-Type: application/json" \\`,
                `  -H "Authorization: Bearer tariffbench_trial" \\`,
                `  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"cbam_scope_check","arguments":{"cnCode":"25231000"}}}'`,
              ].join("\n")
            )}</code></pre>
          </div>`
      : "";

  const shortSha =
    snapshot.sqliteSha256.length > 16
      ? `${snapshot.sqliteSha256.slice(0, 16)}&hellip;`
      : escapeHtml(snapshot.sqliteSha256);

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Tariffbench MCP — UK &amp; Global Trade Compliance MCP Server</title>
  <meta name="description" content="Tariffbench MCP by HGN Industries Ltd — zero-LLM deterministic UK/US tariffs, UK/EU CBAM 2027, AML country risk, dual-use export control, FCDO/OFAC sanctions, OpenAPI 3.1, NHS FHIR UK Core &amp; England GPDO MCP server.">
  <link rel="canonical" href="${escapeHtml(baseUrl)}/">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${LANDING_PAGE_CSS}</style>
</head>
<body>
  <a class="skip-link" href="#tools">Skip to tool catalog</a>
  <div class="wrap">
    ${renderTopNav("/")}
    <header>
      <div class="eyebrow">Live &middot; Zero-LLM Deterministic Fast Path &middot; ${escapeHtml(config.GCP_REGION)}</div>
      <h1>Tariffbench MCP — UK &amp; Global Trade Compliance MCP Server</h1>
      <p class="lead">By HGN Industries Ltd &mdash; deterministic UK/US customs tariffs, UK/EU CBAM 2027 (570 live HMRC CN codes), AML country/corridor risk, dual-use export control, FCDO/OFAC sanctions, OpenAPI 3.1 &amp; NHS FHIR UK Core validation, and England GPDO calculators backed by SHA-256 verified SQLite snapshots.</p>
      <div class="actions">
        <a class="btn btn-primary" href="/try">Try Live Demo (Free)</a>
        <a class="btn" href="/uk-cbam-2027">UK CBAM 2027 Checker</a>
        <a class="btn" href="${escapeHtml(cursorInstallHref)}">Add to Cursor (1-Click)</a>
      </div>
    </header>

    <main>
      <section aria-label="Service status and snapshot metadata">
        <div class="meta-grid">
          <div class="card">
            <span class="card-label">Streamable HTTP MCP Endpoint (POST)</span>
            <span class="card-value">${escapeHtml(mcpUrl)}</span>
          </div>
          <div class="card">
            <span class="card-label">Active Tools &amp; Packs</span>
            <span class="card-value">${tools.length} tools (${escapeHtml(config.ACTIVE_PACKS.join(", "))})</span>
          </div>
          <div class="card">
            <span class="card-label">Snapshot Built (UTC)</span>
            <span class="card-value">${escapeHtml(snapshot.builtAtUtc)}</span>
          </div>
          <div class="card">
            <span class="card-label">Snapshot SHA-256</span>
            <span class="card-value" title="${escapeHtml(snapshot.sqliteSha256)}">${shortSha} &middot; <a href="/status">Live status</a></span>
          </div>
        </div>
      </section>

      ${pricingSection}

      <section aria-labelledby="rails-heading">
        <h2 id="rails-heading">Payment Rails (HTTP 402 on <code>tools/call</code>)</h2>
        <p class="lead">Discovery methods (<code>initialize</code>, <code>ping</code>, <code>tools/list</code>) and pre-payment input schema validation are free. Paid <code>tools/call</code> executions settle deterministically with zero retries.</p>
        ${railsSection}
      </section>

      <section id="tools" aria-labelledby="tools-heading">
        <h2 id="tools-heading">Deterministic Tool Catalog (${tools.length})</h2>
        ${toolsSection}
      </section>

      <section id="connect" aria-labelledby="connect-heading">
        <h2 id="connect-heading">Connect an MCP Client</h2>
        <div class="actions">
          <a class="btn btn-primary" href="${escapeHtml(cursorInstallHref)}">Add to Cursor (1-Click)</a>
          <a class="btn" href="/try">Open Browser Sandbox</a>
          <a class="btn" href="/llms.txt">Read /llms.txt</a>
          <a class="btn" href="https://github.com/HGN-Industries-Ltd/tradecheck-mcp" rel="noopener noreferrer">GitHub</a>
        </div>
        <div class="snippets">
          <div>
            <div class="snippet-label">MCP Client Configuration (Streamable HTTP)</div>
            <pre><code>${escapeHtml(mcpClientConfig)}</code></pre>
          </div>
          <div>
            <div class="snippet-label">Inspect Live Tool Schemas (Free, Unauthenticated)</div>
            <pre><code>${escapeHtml(discoveryCurl)}</code></pre>
          </div>
          ${trialCurlBlock}
        </div>
      </section>
    </main>

    ${renderSiteFooter(`Official MCP Registry: <code class="mono">io.github.HGN-ind/tradecheck-mcp</code> &middot; Schema: <code class="mono">${escapeHtml(snapshot.schemaVersion)}</code>`)}
  </div>
</body>
</html>
`;

  if (!byRegistry) {
    byRegistry = new WeakMap();
    landingPageRenderCache.set(config, byRegistry);
  }
  byRegistry.set(registry, { cacheKey, html });
  return html;
}
