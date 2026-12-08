import { createHash } from "node:crypto";

export const PRIVACY_PAGE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f7f8fa;
  --surface: #ffffff;
  --surface-subtle: #f1f4f8;
  --fg: #0f172a;
  --muted: #475569;
  --border: #e2e8f0;
  --accent: #0f766e;
  --accent-soft: #ccfbf1;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0b1120;
    --surface: #111827;
    --surface-subtle: #1e293b;
    --fg: #f8fafc;
    --muted: #94a3b8;
    --border: #1f2937;
    --accent: #2dd4bf;
    --accent-soft: #134e4a;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--fg);
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
.container {
  max-width: 820px;
  margin: 0 auto;
  padding: 2.5rem 1.25rem 4rem;
}
header {
  margin-bottom: 1.75rem;
}
.eyebrow {
  display: inline-block;
  font-size: 0.75rem;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  padding: 0.2rem 0.6rem;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  margin-bottom: 0.75rem;
}
h1 {
  margin: 0 0 0.5rem;
  font-size: clamp(1.6rem, 3vw, 2.15rem);
  line-height: 1.2;
}
.subtitle {
  margin: 0;
  color: var(--muted);
  font-size: 0.98rem;
}
section {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1.25rem 1.5rem;
  margin-bottom: 1rem;
}
h2 {
  margin: 0 0 0.65rem;
  font-size: 1.1rem;
}
p {
  margin: 0 0 0.65rem;
}
p:last-child {
  margin-bottom: 0;
}
ul {
  margin: 0.25rem 0 0;
  padding-left: 1.25rem;
}
li {
  margin-bottom: 0.45rem;
}
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.88em;
  background: var(--surface-subtle);
  padding: 0.1rem 0.35rem;
  border-radius: 4px;
}
a {
  color: var(--accent);
  text-decoration: none;
}
a:hover {
  text-decoration: underline;
}
footer {
  margin-top: 2rem;
  padding-top: 1.25rem;
  border-top: 1px solid var(--border);
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.75rem;
  color: var(--muted);
  font-size: 0.85rem;
}
`.trim();

const PRIVACY_PAGE_STYLE_SHA256 = createHash("sha256")
  .update(PRIVACY_PAGE_CSS, "utf8")
  .digest("base64");

export const PRIVACY_PAGE_CSP =
  `default-src 'none'; style-src 'sha256-${PRIVACY_PAGE_STYLE_SHA256}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

const PRIVACY_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Privacy Policy — TradeCheck MCP by HGN Industries Ltd</title>
  <meta name="description" content="Privacy Policy and zero-PII data handling notice for TradeCheck MCP, operated by HGN Industries Ltd.">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${PRIVACY_PAGE_CSS}</style>
</head>
<body>
  <div class="container">
    <header>
      <span class="eyebrow">HGN Industries Ltd &middot; UK GDPR Notice</span>
      <h1>TradeCheck MCP Privacy Policy</h1>
      <p class="subtitle">Effective 3 December 2026 &middot; Operated by HGN Industries Ltd (United Kingdom) for <code>https://mcp.hgn.industries</code>.</p>
    </header>

    <main>
      <section>
        <h2>1. Zero-LLM &amp; Stateless Tool Execution</h2>
        <p>TradeCheck MCP executes every compliance lookup, tariff calculation, sanctions screen, CBAM calculation, and schema validation deterministically on a zero-LLM execution path hosted in Google Cloud Run (<code>europe-west2</code>, London).</p>
        <ul>
          <li>Tool arguments submitted to <code>POST /mcp</code> are evaluated strictly in memory against read-only statutory SQLite snapshots and are <strong>never sent to third-party LLM providers</strong> or used to train AI models.</li>
          <li>Raw tool request arguments and tool responses are not stored in our database or settlement ledger.</li>
        </ul>
      </section>

      <section>
        <h2>2. Data Processed by Access Rail</h2>
        <ul>
          <li><strong>Free Sandbox (<code>Authorization: Bearer tradecheck_trial</code>):</strong> No signup or personal account details are required. Daily quota enforcement (5 single-tool calls/day) stores only a one-way cryptographic hash (<code>SHA-256</code>) of the client network identifier and daily counter.</li>
          <li><strong>Paid Bearer API Keys (Stripe Checkout):</strong> Payment card details are collected and processed solely by Stripe under Stripe&apos;s Privacy Policy. HGN Industries Ltd receives your billing email address and Stripe Customer/Subscription identifiers solely to provision your API key, send your onboarding email, and manage active quotas or cancellations in Google Cloud Firestore (<code>europe-west2</code>). Issued API keys are stored only as cryptographic hashes (<code>SHA-256</code>) after initial one-time reveal.</li>
          <li><strong>Autonomous Agent Payments (x402 Base Mainnet USDC &amp; Stripe MPP):</strong> Settlement verification records only zero-PII ledger entries consisting of timestamp, tool name, settled USD amount, payment rail, snapshot SHA-256, and request body SHA-256 hash.</li>
        </ul>
      </section>

      <section>
        <h2>3. Infrastructure, Subprocessors &amp; Operational Logs</h2>
        <ul>
          <li><strong>Cloudflare Edge:</strong> Provides TLS termination, DDoS protection, and reverse proxy routing to London Cloud Run.</li>
          <li><strong>Google Cloud Platform (<code>europe-west2</code>, London):</strong> Hosts the stateless MCP API, Firestore quota/key records, and Cloud Storage statutory snapshots. Standard HTTP access logs (method, path, status code, latency) are retained for operational security and abuse prevention.</li>
          <li><strong>Stripe:</strong> Processes card payments, subscription billing, and Machine Payments Protocol (MPP) settlement.</li>
          <li><strong>No Advertising or Tracking Cookies:</strong> TradeCheck MCP sets no advertising cookies, analytics trackers, or third-party scripts.</li>
        </ul>
      </section>

      <section>
        <h2>4. Your Rights &amp; Contact (UK GDPR)</h2>
        <p>Under UK GDPR, you have the right to request access to, correction of, or erasure of personal data held in connection with your Stripe-provisioned Bearer API key (including key revocation and removal of your billing email from our operational store).</p>
        <p><strong>Data Controller:</strong> HGN Industries Ltd, United Kingdom &middot; Contact: <a href="mailto:ops@hgn.industries">ops@hgn.industries</a>.</p>
      </section>
    </main>

    <footer>
      <span>TradeCheck MCP &middot; HGN Industries Ltd</span>
      <span><a href="/">Overview</a> &middot; <a href="/llms.txt">/llms.txt</a> &middot; <a href="/health">/health</a> &middot; <a href="/terms">Terms</a> &middot; <a href="/refunds">Refunds</a> &middot; <a href="/support">Support</a> &middot; <a href="https://github.com/HGN-ind/tradecheck-mcp/blob/main/SECURITY.md" rel="noopener noreferrer">Security Policy</a></span>
    </footer>
  </div>
</body>
</html>
`;

export function renderPrivacyPage(): string {
  return PRIVACY_PAGE_HTML;
}
