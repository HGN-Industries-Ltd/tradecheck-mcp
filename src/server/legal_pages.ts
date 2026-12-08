import { PRIVACY_PAGE_CSP, PRIVACY_PAGE_CSS } from "./privacy_page.js";

export const LEGAL_PAGE_CSP = PRIVACY_PAGE_CSP;

interface LegalDocumentSpec {
  readonly title: string;
  readonly description: string;
  readonly eyebrow: string;
  readonly heading: string;
  readonly subtitle: string;
  readonly bodyHtml: string;
}

function renderLegalDocument(doc: LegalDocumentSpec): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${doc.title}</title>
  <meta name="description" content="${doc.description}">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${PRIVACY_PAGE_CSS}</style>
</head>
<body>
  <div class="container">
    <header>
      <span class="eyebrow">${doc.eyebrow}</span>
      <h1>${doc.heading}</h1>
      <p class="subtitle">${doc.subtitle}</p>
    </header>

    <main>
${doc.bodyHtml}
    </main>

    <footer>
      <span>TradeCheck MCP &middot; HGN Industries Ltd</span>
      <span><a href="/">Overview</a> &middot; <a href="/try">Live Sandbox</a> &middot; <a href="/llms.txt">/llms.txt</a> &middot; <a href="/privacy">Privacy Policy</a> &middot; <a href="/terms">Terms</a> &middot; <a href="/refunds">Refunds</a> &middot; <a href="/support">Support</a></span>
    </footer>
  </div>
</body>
</html>
`;
}

const TERMS_PAGE_HTML = renderLegalDocument({
  title: "Terms of Service — TradeCheck MCP by HGN Industries Ltd",
  description:
    "Terms of Service governing TradeCheck MCP API keys, pay-per-call settlement, dataset coverage, and acceptable use.",
  eyebrow: "HGN Industries Ltd &middot; Terms of Service",
  heading: "TradeCheck MCP Terms of Service",
  subtitle:
    "Effective 8 December 2026 &middot; Provided by HGN Industries Ltd (United Kingdom) for <code>https://mcp.hgn.industries</code>.",
  bodyHtml: `      <section>
        <h2>1. Service Scope &amp; Informational Nature</h2>
        <p>TradeCheck MCP provides deterministic, zero-LLM compliance data lookups across UK/US trade tariffs, UK/EU CBAM 2027 statutory CN rules, sanctions lists, AML country risk indicators, dual-use export controls, OpenAPI/FHIR validation, and England GPDO rules.</p>
        <ul>
          <li>Tool outputs are provided strictly as automated compliance and engineering reference data based on our published statutory snapshots, and do <strong>not</strong> constitute legal, customs brokerage, tax, or financial advice.</li>
          <li>Live dataset distinctions between Production datasets and Preview sample datasets are documented on <code>/</code> and <code>/llms.txt</code>.</li>
        </ul>
      </section>

      <section>
        <h2>2. Plans, Metering &amp; Zero-Billing Precheck</h2>
        <ul>
          <li><strong>Free Sandbox (<code>Bearer tradecheck_trial</code>):</strong> Limited to 5 single-tool calls per day for evaluation. No card or account signup required.</li>
          <li><strong>Credit Pack (\$10 one-time):</strong> Grants 250 API call credits for issued <code>pmcp_live_</code> Bearer keys.</li>
          <li><strong>Pro Monthly (\$29/mo):</strong> Grants 1,500 API call credits per monthly billing cycle (auto-renews until cancelled).</li>
          <li><strong>Credit Metering:</strong> Standard single-item lookups consume 1 credit; batch tools priced at \$0.50 USD or above consume 10 credits per successful call.</li>
          <li><strong>Pay-Per-Call Protocol Rails:</strong> Supports x402 Base Mainnet USDC and Stripe Machine Payments Protocol (MPP) per-call settlement.</li>
          <li><strong>Zero-Billing Precheck:</strong> Requests that fail precheck due to an unlisted snapshot lookup (<code>SnapshotMissError</code>) or currency mismatch (<code>CurrencyMismatchError</code>) return <code>X-TradeCheck-Billed: false</code> and consume zero paid credits or trial quota.</li>
        </ul>
      </section>

      <section>
        <h2>3. Acceptable Use &amp; Security</h2>
        <ul>
          <li>You are responsible for keeping your <code>pmcp_live_</code> API keys confidential. Do not share secret keys publicly or attempt to bypass rate limits, payment gates, or origin protections.</li>
          <li>Automated scraping designed to mirror entire statutory databases or abuse unauthenticated discovery endpoints is prohibited and subject to rate limiting or key revocation.</li>
        </ul>
      </section>

      <section>
        <h2>4. Liability &amp; Governing Law</h2>
        <p>To the maximum extent permitted by applicable law, HGN Industries Ltd provides the service &ldquo;as is&rdquo; and excludes liability for indirect, consequential, or trading losses arising from reliance on automated lookup outputs. Total aggregate liability is capped at the fees paid by you to HGN Industries Ltd for TradeCheck MCP in the preceding 3 months.</p>
        <p>These Terms are governed by and construed in accordance with the laws of England and Wales, and the courts of England and Wales have exclusive jurisdiction. Contact: <a href="mailto:ops@hgn.industries">ops@hgn.industries</a>.</p>
      </section>`,
});

const REFUNDS_PAGE_HTML = renderLegalDocument({
  title: "Refund & Cancellation Policy — TradeCheck MCP by HGN Industries Ltd",
  description:
    "Refund, cancellation, and zero-billing precheck policy for TradeCheck MCP Credit Pack, Pro Monthly, and pay-per-call users.",
  eyebrow: "HGN Industries Ltd &middot; Billing &amp; Refunds",
  heading: "Refund &amp; Cancellation Policy",
  subtitle:
    "Effective 8 December 2026 &middot; Transparent billing rules for TradeCheck MCP (<code>https://mcp.hgn.industries</code>).",
  bodyHtml: `      <section>
        <h2>1. Automatic Zero-Billing on Missed Lookups</h2>
        <p>Before debiting any paid credit, trial call, or settlement balance, TradeCheck MCP runs a deterministic precheck:</p>
        <ul>
          <li>Unlisted lookup keys (<code>SnapshotMissError</code>) or unsupported currency inputs (<code>CurrencyMismatchError</code>) return <code>X-TradeCheck-Billed: false</code> with <code>isError: true</code> and never deduct credits or trial quota.</li>
        </ul>
      </section>

      <section>
        <h2>2. Credit Pack &amp; Pro Monthly Refunds</h2>
        <ul>
          <li><strong>Credit Pack (\$10 / 250 calls):</strong> Eligible for a full refund within <strong>14 days</strong> of purchase if zero paid tool calls have been consumed against the issued API key.</li>
          <li><strong>Pro Monthly (\$29/mo / 1,500 calls):</strong> Cancel anytime before your next billing renewal date to stop future charges; no partial refunds for partially used billing months. First-time Pro Monthly purchases with zero paid tool calls consumed are eligible for a full refund within <strong>14 days</strong> of initial checkout.</li>
          <li><strong>Verified Billing Errors &amp; Duplicate Charges:</strong> Any duplicate charge or verified billing malfunction is refunded in full via Stripe within 2 business days of confirmation.</li>
        </ul>
      </section>

      <section>
        <h2>3. Pay-Per-Call Protocols (x402 USDC &amp; Stripe MPP)</h2>
        <p>Because on-chain USDC transfers and settled MPP micro-charges are irreversible upon execution of a valid, billed tool response, settled per-call responses are non-refundable unless caused by a verified duplicate charge or server-side settlement defect.</p>
      </section>

      <section>
        <h2>4. How to Request Cancellation or a Refund</h2>
        <p>Email <a href="mailto:ops@hgn.industries">ops@hgn.industries</a> from your billing email address with your Stripe Checkout Session ID, receipt reference, or subscription ID. Requests are handled within 1 business day (UK business hours).</p>
      </section>`,
});

const SUPPORT_PAGE_HTML = renderLegalDocument({
  title: "Support — TradeCheck MCP by HGN Industries Ltd",
  description:
    "Technical support, live status endpoints, API key assistance, and security contact for TradeCheck MCP.",
  eyebrow: "HGN Industries Ltd &middot; Developer Support",
  heading: "TradeCheck MCP Support",
  subtitle:
    "Operated by HGN Industries Ltd (United Kingdom) &middot; Direct engineering and billing support for <code>https://mcp.hgn.industries</code>.",
  bodyHtml: `      <section>
        <h2>1. Direct Support &amp; Response Hours</h2>
        <ul>
          <li><strong>Email Support:</strong> <a href="mailto:ops@hgn.industries">ops@hgn.industries</a> (target response within 1 business day, Monday&ndash;Friday UK business hours).</li>
          <li><strong>B2B Pilot &amp; Enterprise Volume:</strong> Email <a href="mailto:ops@hgn.industries">ops@hgn.industries</a> for 100-call evaluation keys, higher rate limits, or Stripe subscription billing changes.</li>
          <li><strong>Key Loss or Revocation:</strong> TradeCheck MCP hashes API keys with <code>SHA-256</code> and cannot recover lost plaintext keys; email us from your Stripe billing address to revoke a compromised key and issue a replacement.</li>
        </ul>
      </section>

      <section>
        <h2>2. Live Status &amp; Self-Service Diagnostics</h2>
        <ul>
          <li><strong>Liveness &amp; Snapshot Version:</strong> <a href="/health">/health</a> reports active packs, tool count, and the live verified SQLite snapshot SHA-256 timestamp.</li>
          <li><strong>Readiness Probe:</strong> <a href="/ready">/ready</a> confirms runtime readiness and GCS snapshot sync state.</li>
          <li><strong>Zero-JS Sandbox:</strong> Test live compliance queries in your browser without signup on <a href="/try">/try</a> or check statutory CN codes on <a href="/uk-cbam-2027">/uk-cbam-2027</a>.</li>
          <li><strong>Machine Manifest:</strong> Integration specs and client endpoints are published at <a href="/llms.txt">/llms.txt</a>.</li>
        </ul>
      </section>

      <section>
        <h2>3. Open Source Issues &amp; Security Disclosures</h2>
        <ul>
          <li><strong>Source &amp; Bug Reports:</strong> <a href="https://github.com/HGN-ind/tradecheck-mcp" rel="noopener noreferrer">https://github.com/HGN-ind/tradecheck-mcp</a></li>
          <li><strong>Vulnerability Reporting:</strong> Follow the coordinated disclosure instructions in <a href="https://github.com/HGN-ind/tradecheck-mcp/blob/main/SECURITY.md" rel="noopener noreferrer">SECURITY.md</a> or email <a href="mailto:ops@hgn.industries">ops@hgn.industries</a>.</li>
        </ul>
      </section>`,
});

export function renderTermsPage(): string {
  return TERMS_PAGE_HTML;
}

export function renderRefundsPage(): string {
  return REFUNDS_PAGE_HTML;
}

export function renderSupportPage(): string {
  return SUPPORT_PAGE_HTML;
}
