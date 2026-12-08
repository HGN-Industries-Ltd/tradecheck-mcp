import { LANDING_PAGE_CSP, LANDING_PAGE_CSS } from "./landing_page.js";
import { COMPANY_INFO, renderSiteFooter, renderTopNav } from "./site_chrome.js";

export const PRIVACY_PAGE_CSS = LANDING_PAGE_CSS;
export const PRIVACY_PAGE_CSP = LANDING_PAGE_CSP;

const PRIVACY_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Privacy Policy — TradeCheck MCP by ${COMPANY_INFO.legalName}</title>
  <meta name="description" content="UK GDPR Privacy Policy and zero-PII data handling notice for TradeCheck MCP, operated by ${COMPANY_INFO.legalName} (${COMPANY_INFO.companyNumber}).">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${PRIVACY_PAGE_CSS}</style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to privacy policy</a>
  <div class="wrap">
    ${renderTopNav("/privacy")}
    <header>
      <div class="eyebrow">${COMPANY_INFO.legalName} &middot; UK GDPR Notice</div>
      <h1>TradeCheck MCP Privacy Policy</h1>
      <p class="lead">Effective 8 December 2026 &middot; Operated by ${COMPANY_INFO.legalName} (${COMPANY_INFO.registrationPlace}, Company No. ${COMPANY_INFO.companyNumber}) for <code>https://mcp.hgn.industries</code>.</p>
    </header>

    <main id="main">
      <section class="legal-section">
        <h2>1. Data Controller &amp; Corporate Identity</h2>
        <p><strong>Data Controller:</strong> ${COMPANY_INFO.legalName}, a private company limited by shares registered in ${COMPANY_INFO.registrationPlace} (Company Number <code>${COMPANY_INFO.companyNumber}</code>).</p>
        <p><strong>Registered Office:</strong> ${COMPANY_INFO.registeredOffice}. Privacy &amp; Data Protection Contact: <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>.</p>
      </section>

      <section class="legal-section">
        <h2>2. Zero-LLM &amp; Stateless Tool Execution</h2>
        <p>TradeCheck MCP executes every compliance lookup, tariff calculation, sanctions screen, CBAM calculation, and schema validation deterministically on a zero-LLM execution path hosted in Google Cloud Run (<code>europe-west2</code>, London, United Kingdom).</p>
        <ul>
          <li>Tool arguments submitted to <code>POST /mcp</code> are evaluated strictly in memory against read-only statutory SQLite snapshots and are <strong>never sent to third-party LLM providers</strong> or used to train AI models.</li>
          <li>Raw tool request arguments and tool responses are not stored in our operational database or settlement ledger.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>3. Personal Data Processed &amp; UK GDPR Lawful Bases</h2>
        <ul>
          <li><strong>Free Sandbox (<code>/try</code>, <code>/uk-cbam-2027</code>, <code>Bearer tradecheck_trial</code>):</strong> No signup or personal account details are required. Daily quota enforcement and rate limiting store only a one-way cryptographic hash (<code>SHA-256</code>) of the client network identifier and daily counter. <em>Lawful basis:</em> Legitimate Interests (UK GDPR Art. 6(1)(f)) to prevent abuse and protect service availability.</li>
          <li><strong>Paid Bearer API Keys (Stripe Checkout):</strong> Payment card details are collected and processed solely by Stripe. ${COMPANY_INFO.legalName} receives your billing email address, invoice metadata, and Stripe Customer/Subscription identifiers to provision your <code>pmcp_live_</code> key, send onboarding emails, and manage quotas, renewals, refunds, or revocations in Google Cloud Firestore (<code>europe-west2</code>). Issued API keys are stored strictly as irreversible <code>SHA-256</code> hashes after one-time reveal. <em>Lawful basis:</em> Performance of a Contract (Art. 6(1)(b)) and Legal Obligation (Art. 6(1)(c)) for UK tax and accounting records.</li>
          <li><strong>Autonomous Agent Payments (x402 Base Mainnet USDC &amp; Stripe MPP):</strong> Settlement verification records zero-PII ledger entries consisting of timestamp, tool name, settled USD amount, payment rail, snapshot SHA-256, and request body SHA-256 hash. <em>Lawful basis:</em> Performance of a Contract (Art. 6(1)(b)) and Legitimate Interests (Art. 6(1)(f)).</li>
          <li><strong>Direct Support &amp; B2B Pilot Correspondence (<a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>):</strong> Email address, sender headers, and support correspondence details needed to resolve technical or billing requests. <em>Lawful basis:</em> Performance of a Contract (Art. 6(1)(b)) and Legitimate Interests (Art. 6(1)(f)).</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>4. Subprocessors, International Transfers &amp; Cookies</h2>
        <ul>
          <li><strong>Google Cloud Platform (<code>europe-west2</code>, London, UK):</strong> Hosts stateless Cloud Run compute, Firestore key/quota records, and verified SQLite snapshots. HTTP access logs (method, path, status code, latency) are processed for operational security.</li>
          <li><strong>Cloudflare Edge:</strong> Global TLS termination, DDoS mitigation, and reverse proxy routing.</li>
          <li><strong>Stripe:</strong> Processes card payments, subscription billing, refunds, and Machine Payments Protocol (MPP) settlements.</li>
          <li><strong>Transactional Email Relay (SMTP):</strong> Delivers one-time API key onboarding emails to the billing address provided at Stripe Checkout.</li>
          <li><strong>On-Chain Public Networks (Opt-In x402 Only):</strong> Wallet addresses and USDC settlement transactions broadcast to Base Mainnet by third-party agents are inherently public on the blockchain ledger.</li>
          <li><strong>International Transfers:</strong> Where personal data is processed outside the UK (including US subprocessor infrastructure operated by Stripe or Cloudflare), transfers rely on UK adequacy regulations (including the UK Extension to the EU-US Data Privacy Framework / UK-US Data Bridge), Standard Contractual Clauses with the UK International Data Transfer Addendum (<strong>IDTA</strong>), or equivalent statutory safeguards under UK GDPR Art. 46.</li>
          <li><strong>No Advertising or Tracking Cookies:</strong> TradeCheck MCP sets zero advertising cookies, analytics trackers, or third-party browser scripts.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>5. Data Retention Schedule</h2>
        <ul>
          <li><strong>Free Sandbox Quota Hashes:</strong> Automatically expire and are purged within 48 hours of each UTC day window.</li>
          <li><strong>Operational HTTP &amp; Security Logs:</strong> Retained for up to 30 days in GCP Cloud Logging for diagnostics and abuse mitigation.</li>
          <li><strong>Bearer API Key Records &amp; Billing Emails:</strong> Retained while the key/subscription remains active; deleted or anonymised within 30 days of a verified erasure or account closure request (except hashed revocation records required to block revoked credentials).</li>
          <li><strong>Accounting, VAT &amp; Stripe Billing Records:</strong> Retained for <strong>6 years</strong> from the end of the relevant financial year as required by HMRC and the UK Companies Act 2006.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>6. Your UK GDPR Rights, ICO Complaints &amp; B2B DPA</h2>
        <p>Under the UK GDPR and the Data Protection Act 2018, you have the right to request access, rectification, erasure, restriction of processing, data portability, and to object to processing based on legitimate interests. Submit requests to <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>.</p>
        <p>You also have the right to lodge a complaint with the UK supervisory authority, the <strong>Information Commissioner&apos;s Office (ICO)</strong>, at <a href="https://ico.org.uk" rel="noopener noreferrer">https://ico.org.uk</a> (Tel: 0303 123 1113).</p>
        <p>Enterprise and B2B customers requiring a signed UK GDPR Article 28 <strong>Data Processing Addendum (DPA)</strong> can request one from <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>.</p>
      </section>
    </main>

    ${renderSiteFooter()}
  </div>
</body>
</html>
`;

export function renderPrivacyPage(): string {
  return PRIVACY_PAGE_HTML;
}
