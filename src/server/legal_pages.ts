import { PRIVACY_PAGE_CSP, PRIVACY_PAGE_CSS } from "./privacy_page.js";
import { COMPANY_INFO, type ActiveNavPath, renderSiteFooter, renderTopNav } from "./site_chrome.js";

export const LEGAL_PAGE_CSP = PRIVACY_PAGE_CSP;

interface LegalDocumentSpec {
  readonly activePath: ActiveNavPath;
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
  <a class="skip-link" href="#main">Skip to content</a>
  <div class="wrap">
    ${renderTopNav(doc.activePath)}
    <header>
      <div class="eyebrow">${doc.eyebrow}</div>
      <h1>${doc.heading}</h1>
      <p class="lead">${doc.subtitle}</p>
    </header>

    <main id="main">
${doc.bodyHtml}
    </main>

    ${renderSiteFooter()}
  </div>
</body>
</html>
`;
}

const TERMS_PAGE_HTML = renderLegalDocument({
  activePath: "/terms",
  title: `Terms of Service — TradeCheck MCP by ${COMPANY_INFO.legalName}`,
  description:
    "Business-to-business Terms of Service governing TradeCheck MCP API keys, pay-per-call settlement, compliance disclaimers, liability caps, and Scots law jurisdiction.",
  eyebrow: `${COMPANY_INFO.legalName} &middot; Terms of Service`,
  heading: "TradeCheck MCP Terms of Service",
  subtitle: `Effective 8 December 2026 &middot; Provided by ${COMPANY_INFO.legalName} (${COMPANY_INFO.registrationPlace}, Company No. ${COMPANY_INFO.companyNumber}) for <code>https://mcp.hgn.industries</code>.`,
  bodyHtml: `      <section class="legal-section">
        <h2>1. Contracting Entity &amp; Business-to-Business (B2B) Scope</h2>
        <p>These Terms of Service form a legally binding agreement between <strong>${COMPANY_INFO.legalName}</strong> (registered in ${COMPANY_INFO.registrationPlace}, Company Number <code>${COMPANY_INFO.companyNumber}</code>, Registered Office: ${COMPANY_INFO.registeredOffice}) and the customer organisation or professional user accessing TradeCheck MCP.</p>
        <p>TradeCheck MCP is designed and offered strictly as a <strong>business-to-business (B2B)</strong> compliance and engineering data API/MCP service for trade, legal, engineering, and software teams.</p>
      </section>

      <section class="legal-section">
        <h2>2. Service Scope, No Advice &amp; No Sole-Reliance Disclaimer</h2>
        <p>TradeCheck MCP provides deterministic, zero-LLM compliance data lookups across UK/US customs tariffs, UK/EU CBAM 2027 statutory CN rules, sanctions lists, AML country risk indicators, dual-use export controls, OpenAPI 3.1/NHS FHIR UK Core validation, and England GPDO planning calculations.</p>
        <ul>
          <li><strong>Informational Data Only:</strong> Tool outputs are automated engineering and reference calculations derived from published statutory snapshots and do <strong>not</strong> constitute legal, customs brokerage, tax, export-licensing, regulatory, clinical, architectural, or financial advice.</li>
          <li><strong>No Sole Reliance (Human-in-the-Loop):</strong> You must independently verify all critical outputs with qualified customs brokers, legal counsel, compliance officers, or competent authorities before submitting HMRC/EU CBAM returns, customs declarations, export licence applications, sanctions clearances, or planning/clinical filings. Never use TradeCheck MCP outputs on a basis of sole reliance where statutory penalties, regulatory enforcement, or safety risks apply.</li>
          <li><strong>Upstream Data &amp; Coverage Tiers:</strong> Snapshots reflect upstream government feeds (GOV.UK, HMRC, FCDO, OFAC, USITC) at the build timestamp published on <code>/status</code> and <code>/llms.txt</code> and are subject to upstream publication timing, amendments, or temporary lag. Distinctions between Production datasets and Preview sample datasets are documented on <code>/</code>, <code>/status</code>, and <code>/llms.txt</code>.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>3. Plans, Metering, Payment Rails &amp; Zero-Billing Precheck</h2>
        <ul>
          <li><strong>Free Sandbox (<code>Bearer tradecheck_trial</code>):</strong> Limited evaluation quota per day for single-item tools without signup or payment card.</li>
          <li><strong>Credit Pack (\$10 one-time):</strong> Grants 250 API call credits for issued <code>pmcp_live_</code> Bearer keys.</li>
          <li><strong>Pro Monthly (\$29/mo):</strong> Grants 1,500 API call credits per monthly billing cycle (auto-renews via Stripe until cancelled).</li>
          <li><strong>Credit Metering:</strong> Standard single-item lookups consume 1 credit; batch tools priced at \$0.50 USD or above consume 10 credits per billed call.</li>
          <li><strong>Pay-Per-Call Protocol Rails:</strong> Supports x402 Base Mainnet USDC and Stripe Machine Payments Protocol (MPP) per-call settlement.</li>
          <li><strong>Zero-Billing Precheck:</strong> Requests that fail precheck due to an unlisted snapshot lookup (<code>SnapshotMissError</code>) or currency mismatch (<code>CurrencyMismatchError</code>) return <code>X-TradeCheck-Billed: false</code> and consume zero paid credits or trial quota.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>4. Acceptable Use, Security &amp; Suspension</h2>
        <ul>
          <li>You are responsible for keeping your <code>pmcp_live_</code> API keys confidential, rotating compromised keys immediately, and all activity occurring under your credentials.</li>
          <li>Do not bypass rate limits, payment gates, origin protections, or sanctions controls, attempt unauthorised access, or scrape/mirror entire statutory databases for redistribution as a competing bulk feed.</li>
          <li>${COMPANY_INFO.legalName} may suspend or revoke access immediately if fraud, chargeback, refund reversal, material breach, or abusive traffic is detected.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>5. Service Availability &amp; No Uncontracted SLA</h2>
        <p>Except as expressly agreed in a separate signed Enterprise Agreement, TradeCheck MCP is provided on an &ldquo;as is&rdquo; and &ldquo;as available&rdquo; basis without any uptime guarantee, service-level credit, or warranty of uninterrupted or error-free operation.</p>
      </section>

      <section class="legal-section">
        <h2>6. Limitation of Liability &amp; Statutory Carve-Out</h2>
        <p><strong>Non-Excludable Liability:</strong> Nothing in these Terms limits or excludes either party&apos;s liability for death or personal injury caused by negligence, fraud or fraudulent misrepresentation, or any other liability that cannot lawfully be excluded or limited under the <strong>Unfair Contract Terms Act 1977</strong> or other applicable UK law.</p>
        <p><strong>Excluded Losses &amp; Aggregate Cap:</strong> Subject to the preceding paragraph, ${COMPANY_INFO.legalName} excludes all implied terms and warranties to the fullest extent permitted by law and shall not be liable in contract, delict/tort (including negligence), breach of statutory duty, or otherwise for any loss of profit, revenue, business, contracts, goodwill, data, customs duties, tax assessments, regulatory fines/penalties, or indirect or consequential losses arising out of or in connection with TradeCheck MCP. Total aggregate liability of ${COMPANY_INFO.legalName} for all claims in connection with these Terms shall not exceed the total fees actually paid by you for TradeCheck MCP in the <strong>3 months</strong> immediately preceding the event giving rise to the claim (or &pound;50 GBP for Free Sandbox use).</p>
      </section>

      <section class="legal-section">
        <h2>7. Customer Indemnity</h2>
        <p>You agree to indemnify and hold harmless ${COMPANY_INFO.legalName} against any third-party claims, regulatory investigations, customs or tax penalties, losses, and reasonable legal costs arising out of your breach of these Terms, misuse of API credentials, violation of applicable export/sanctions laws, or reliance on automated lookup outputs without required independent verification.</p>
      </section>

      <section class="legal-section">
        <h2>8. Intellectual Property &amp; Governing Law</h2>
        <p>${COMPANY_INFO.legalName} retains all intellectual property rights in the TradeCheck MCP software, schemas, documentation, and service branding. Underlying UK government statutory data includes public-sector information licensed under the Open Government Licence v3.0.</p>
        <p>These Terms and any dispute or claim (including non-contractual disputes or claims) arising out of or in connection with them are governed by and construed in accordance with <strong>Scots law</strong>, and the <strong>courts of Scotland</strong> have exclusive jurisdiction. Notices &amp; Support: <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>.</p>
      </section>`,
});

const REFUNDS_PAGE_HTML = renderLegalDocument({
  activePath: "/refunds",
  title: `Refund & Cancellation Policy — TradeCheck MCP by ${COMPANY_INFO.legalName}`,
  description:
    "Refund, cancellation, automatic key revocation, and zero-billing precheck policy for TradeCheck MCP Credit Pack, Pro Monthly, and pay-per-call users.",
  eyebrow: `${COMPANY_INFO.legalName} &middot; Billing &amp; Refunds`,
  heading: "Refund &amp; Cancellation Policy",
  subtitle: `Effective 8 December 2026 &middot; Operated by ${COMPANY_INFO.legalName} (${COMPANY_INFO.registrationPlace}, Company No. ${COMPANY_INFO.companyNumber}, Registered Office: ${COMPANY_INFO.registeredOffice}).`,
  bodyHtml: `      <section class="legal-section">
        <h2>1. Automatic Zero-Billing on Missed Lookups</h2>
        <p>Before debiting any paid credit, trial call, or settlement balance, TradeCheck MCP executes a deterministic precheck:</p>
        <ul>
          <li>Unlisted lookup keys (<code>SnapshotMissError</code>) or unsupported currency inputs (<code>CurrencyMismatchError</code>) return <code>X-TradeCheck-Billed: false</code> with <code>isError: true</code> and never deduct credits or trial quota.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>2. Credit Pack &amp; Pro Monthly Refunds</h2>
        <ul>
          <li><strong>Credit Pack (\$10 / 250 calls):</strong> Eligible for a full refund within <strong>14 days</strong> of purchase if zero paid tool calls have been consumed against the issued API key.</li>
          <li><strong>Pro Monthly (\$29/mo / 1,500 calls):</strong> Cancel anytime before your next billing renewal date to stop future charges; no partial refunds for partially used billing months. First-time Pro Monthly purchases with zero paid tool calls consumed are eligible for a full refund within <strong>14 days</strong> of initial checkout.</li>
          <li><strong>Digital Content &amp; Statutory Notice:</strong> TradeCheck MCP is a B2B API service. Where statutory cancellation rules under the UK <strong>Consumer Contracts</strong> (Information, Cancellation and Additional Charges) Regulations 2013 apply, purchasing an instant API key constitutes consent to immediate supply of digital content and acknowledgement that the statutory 14-day cancellation right ends once your first paid tool call begins executing.</li>
          <li><strong>Verified Billing Errors &amp; Duplicate Charges:</strong> Any duplicate charge or verified billing malfunction is refunded in full via Stripe within 2 business days of confirmation.</li>
          <li><strong>Automatic Credential Revocation:</strong> Issuing a refund or receiving a chargeback automatically <strong>revokes</strong> the corresponding <code>pmcp_live_</code> API key via Stripe webhook (<code>charge.refunded</code>), returning HTTP <code>402</code> on subsequent calls.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>3. Pay-Per-Call Protocols (x402 USDC &amp; Stripe MPP)</h2>
        <p>Because on-chain USDC transfers and settled MPP micro-charges are irreversible upon execution of a valid, billed tool response, settled per-call responses are non-refundable unless caused by a verified duplicate charge or server-side settlement defect.</p>
      </section>

      <section class="legal-section">
        <h2>4. How to Request Cancellation or a Refund</h2>
        <p>Email <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a> from your billing email address with your Stripe Checkout Session ID, receipt reference, or subscription ID. Requests are handled within 1 business day (UK business hours).</p>
      </section>`,
});

const SUPPORT_PAGE_HTML = renderLegalDocument({
  activePath: "/support",
  title: `Support — TradeCheck MCP by ${COMPANY_INFO.legalName}`,
  description:
    "Technical support, live status dashboard, API key assistance, and security contact for TradeCheck MCP.",
  eyebrow: `${COMPANY_INFO.legalName} &middot; Developer Support`,
  heading: "TradeCheck MCP Support",
  subtitle: `Operated by ${COMPANY_INFO.legalName} (${COMPANY_INFO.registrationPlace}, Company No. ${COMPANY_INFO.companyNumber}) &middot; Registered Office: ${COMPANY_INFO.registeredOffice}.`,
  bodyHtml: `      <section class="legal-section">
        <h2>1. Direct Support &amp; Response Hours</h2>
        <ul>
          <li><strong>Email Support:</strong> <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a> (target response within 1 business day, Monday&ndash;Friday UK business hours).</li>
          <li><strong>B2B Pilot &amp; Enterprise Volume:</strong> Email <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a> for 100-call evaluation keys, higher rate limits, signed UK GDPR DPAs, or Stripe invoice billing changes.</li>
          <li><strong>Key Loss or Revocation:</strong> TradeCheck MCP hashes API keys with <code>SHA-256</code> and cannot recover lost plaintext keys; email us from your Stripe billing address to revoke a compromised key and issue a replacement.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>2. Live Status &amp; Self-Service Diagnostics</h2>
        <ul>
          <li><strong>Operational Status Dashboard:</strong> <a href="/status">/status</a> displays live service readiness, active compliance packs, tool counts, verified SQLite snapshot SHA-256, and dataset row counts.</li>
          <li><strong>Machine-Readable Liveness &amp; Readiness JSON:</strong> <a href="/health">/health</a> returns raw JSON liveness metadata and <a href="/ready">/ready</a> confirms Cloud Run readiness state.</li>
          <li><strong>Zero-JS Sandbox:</strong> Test live compliance queries in your browser without signup on <a href="/try">/try</a> or check statutory CN codes on <a href="/uk-cbam-2027">/uk-cbam-2027</a>.</li>
          <li><strong>Machine Manifest:</strong> Integration specs and client endpoints are published at <a href="/llms.txt">/llms.txt</a>.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>3. Open Source Issues &amp; Security Disclosures</h2>
        <ul>
          <li><strong>Source &amp; Bug Reports:</strong> <a href="${COMPANY_INFO.githubUrl}" rel="noopener noreferrer">${COMPANY_INFO.githubUrl}</a></li>
          <li><strong>Vulnerability Reporting:</strong> Follow the coordinated disclosure instructions in <a href="${COMPANY_INFO.securityPolicyUrl}" rel="noopener noreferrer">SECURITY.md</a> or email <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>.</li>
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
