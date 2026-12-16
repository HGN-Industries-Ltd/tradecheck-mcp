import { CORPORATE_DISCLOSURE } from "../compliance/attributions.js";
import { LANDING_PAGE_CSP, LANDING_PAGE_CSS } from "./landing_page.js";
import { COMPANY_INFO, renderSiteFooter, renderTopNav } from "./site_chrome.js";

export const PRIVACY_PAGE_CSS = LANDING_PAGE_CSS;
export const PRIVACY_PAGE_CSP = LANDING_PAGE_CSP;

const PRIVACY_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Privacy Policy — Tariffbench MCP by ${COMPANY_INFO.legalName}</title>
  <meta name="description" content="UK GDPR & DUAA 2025 Privacy Policy, verified transatlantic subprocessors, zero-tracking notice, and data protection complaints procedure for Tariffbench MCP (${CORPORATE_DISCLOSURE}).">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${PRIVACY_PAGE_CSS}</style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to privacy policy</a>
  <div class="wrap">
    ${renderTopNav("/privacy")}
    <header>
      <div class="eyebrow">${COMPANY_INFO.legalName} &middot; UK GDPR &amp; DUAA 2025 Notice</div>
      <h1>Tariffbench MCP Privacy Policy</h1>
      <p class="lead">Effective 16 December 2026 &middot; Controller: ${CORPORATE_DISCLOSURE} for <code>https://mcp.hgn.industries</code>.</p>
    </header>

    <main id="main">
      <section class="legal-section">
        <h2>1. Data Controller &amp; Corporate Identity</h2>
        <p><strong>Data Controller:</strong> ${COMPANY_INFO.legalName}, a private company limited by shares registered in ${COMPANY_INFO.registrationPlace} (Company Number <code>${COMPANY_INFO.companyNumber}</code>).</p>
        <p><strong>Registered Office:</strong> ${COMPANY_INFO.registeredOffice}. Privacy &amp; Data Protection Contact: <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>.</p>
      </section>

      <section class="legal-section">
        <h2>2. Zero-LLM &amp; Stateless Tool Execution</h2>
        <p>Tariffbench MCP executes every compliance lookup, tariff calculation, sanctions screen, CBAM calculation, and schema validation deterministically on a zero-LLM execution path hosted in Google Cloud Run (<code>europe-west2</code>, London, United Kingdom).</p>
        <ul>
          <li>Tool arguments submitted to <code>POST /mcp</code> are evaluated strictly in memory against read-only statutory SQLite snapshots and are <strong>never sent to third-party LLM providers</strong> or used to train AI models.</li>
          <li>Raw tool request arguments and tool responses are not stored in our operational database or settlement ledger.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>3. Personal Data Processed &amp; UK GDPR Lawful Bases</h2>
        <ul>
          <li><strong>Free Sandbox (<code>/try</code>, <code>/uk-cbam-2027</code>, <code>Bearer tariffbench_trial</code>):</strong> No signup or personal account details are required. Daily quota enforcement and rate limiting store only a one-way cryptographic hash (<code>SHA-256</code>) of the client network identifier and daily counter. <em>Lawful basis:</em> Legitimate Interests (UK GDPR Art. 6(1)(f)) to prevent abuse and protect service availability.</li>
          <li><strong>Paid Bearer API Keys (Stripe Checkout):</strong> Payment card details are collected and processed solely by Stripe. ${COMPANY_INFO.legalName} receives your billing email address, invoice metadata, and Stripe Customer/Subscription identifiers to provision your <code>pmcp_live_</code> key, send onboarding emails, and manage quotas, renewals, refunds, or revocations in Google Cloud Firestore (<code>europe-west2</code>). Issued API keys are stored strictly as irreversible <code>SHA-256</code> hashes after one-time reveal. <em>Lawful basis:</em> Performance of a Contract (Art. 6(1)(b)) and Legal Obligation (Art. 6(1)(c)) for UK tax and accounting records.</li>
          <li><strong>Autonomous Agent Payments (x402 Base Mainnet USDC &amp; Stripe MPP):</strong> Settlement verification records zero-PII ledger entries consisting of timestamp, tool name, settled USD amount, payment rail, snapshot SHA-256, and request body SHA-256 hash. <em>Lawful basis:</em> Performance of a Contract (Art. 6(1)(b)) and Legitimate Interests (Art. 6(1)(f)).</li>
          <li><strong>Direct Support &amp; B2B Pilot Correspondence (<a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>):</strong> Email address, sender headers, and support correspondence details needed to resolve technical or billing requests. <em>Lawful basis:</em> Performance of a Contract (Art. 6(1)(b)) and Legitimate Interests (Art. 6(1)(f)).</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>4. Subprocessors, International Transfers &amp; Zero Cookies</h2>
        <ul>
          <li><strong>Google Cloud Platform (<code>europe-west2</code>, London, UK / Google LLC):</strong> Hosts stateless Cloud Run compute, Firestore key/quota records, Cloud Logging security telemetry, and verified SQLite snapshots. Executed Google Cloud DPA; active EU-US Data Privacy Framework (DPF) + UK Extension certification (verified Dec 2026).</li>
          <li><strong>Cloudflare, Inc.:</strong> Global TLS termination, DDoS mitigation, and reverse proxy edge routing. Executed Cloudflare DPA; active EU-US DPF + UK Extension certification (verified Dec 2026).</li>
          <li><strong>Stripe, Inc. / Stripe Payments UK Ltd:</strong> Processes B2B card payments, subscription billing, 1-click Stripe Customer Portal management, refunds, and Machine Payments Protocol (MPP) settlements. Executed Stripe DPA; active EU-US DPF + UK Extension certification (verified Dec 2026).</li>
          <li><strong>Resend (Transactional SMTP Relay):</strong> Delivers one-time API key onboarding emails to the billing address provided at Stripe Checkout. Executed Resend DPA; active EU-US DPF + UK Extension certification (verified Dec 2026).</li>
          <li><strong>On-Chain Public Networks (Opt-In x402 Only):</strong> Wallet addresses and USDC settlement transactions broadcast to Base Mainnet by third-party agents are inherently public on the blockchain ledger.</li>
          <li><strong>International Transfers &amp; UK Adequacy:</strong> Primary compute and persistence operate in London (<code>europe-west2</code>). Flows from the EEA to the UK rely on the European Commission <strong>EU-to-UK adequacy</strong> decision (valid through December 2031). Where US subprocessor transfers occur under the UK Data (Use and Access) Act 2025 (<strong>DUAA 2025</strong>) / UK GDPR, transfers rely on active EU-US <strong>Data Privacy Framework</strong> + UK Extension certifications, supplemented by our documented UK <strong>data protection test</strong> transfer risk assessment and dual-regime 2021 EU Standard Contractual Clauses + UK International Data Transfer Addendum (<strong>IDTA</strong>).</li>
          <li><strong>Zero Non-Essential Cookies or Trackers (PECR Compliant):</strong> Tariffbench MCP sets zero cookies (essential or non-essential), zero advertising tags, zero analytics beacons, and zero third-party browser scripts or remote fonts.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>5. Data Retention Schedule</h2>
        <ul>
          <li><strong>Free Sandbox Quota Hashes:</strong> Automatically expire and are purged within 48 hours of each UTC day window.</li>
          <li><strong>Operational HTTP &amp; Security Logs:</strong> Retained for up to 30 days in GCP Cloud Logging for diagnostics and abuse mitigation.</li>
          <li><strong>Bearer API Key Records &amp; Billing Emails:</strong> Retained while the key/subscription remains active; deleted or anonymised within 30 days of a verified erasure or account closure request (except hashed revocation records required to block revoked credentials).</li>
          <li><strong>Accounting, VAT, x402 GBP &amp; Stripe Billing Records:</strong> Retained for <strong>6 years</strong> from the end of the relevant financial year as required by HMRC and the UK Companies Act 2006.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>6. Your Rights, DUAA Stop-the-Clock DSARs &amp; Data Protection Complaints Procedure</h2>
        <p>Under the UK GDPR, Data Protection Act 2018, and Data (Use and Access) Act 2025 (<strong>DUAA 2025</strong>), you have the right to request access, rectification, erasure, restriction of processing, data portability, and to object to processing based on legitimate interests. Submit Data Subject Access Requests (DSARs) to <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>.</p>
        <p><strong>DUAA 2025 Stop-the-Clock DSAR Process:</strong> We respond within one calendar month of receiving a valid request; under DUAA 2025 rules, the statutory response clock pauses (<strong>stop-the-clock</strong>) while we await reasonable identity verification or clarification of a broad request.</p>
        <p><strong>Mandatory Data Protection Complaints Procedure (Post-19 June 2026):</strong> If you are dissatisfied with how we handle personal data, please raise a complaint with us first by emailing <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a> or writing to our registered office (${CORPORATE_DISCLOSURE}). We will <strong>acknowledge your complaint within 30 days</strong>, investigate promptly without undue delay, keep you informed of progress, and notify you of the outcome in writing.</p>
        <p>If your complaint remains unresolved, you have the right to lodge a complaint with the UK supervisory authority: <strong>Information Commissioner&apos;s Office, 4th Floor, No.3 Circle Square, 5 Hawkshaw Street, Manchester, M1 7BL, United Kingdom</strong> &middot; Tel: <code>0303 123 1113</code> &middot; Online: <a href="https://ico.org.uk/make-a-complaint/" rel="noopener noreferrer">https://ico.org.uk/make-a-complaint/</a> (<a href="https://ico.org.uk" rel="noopener noreferrer">https://ico.org.uk</a>).</p>
        <p>Enterprise and B2B customers requiring a signed UK GDPR Article 28 <strong>Data Processing Addendum (DPA)</strong> can request one from <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a>.</p>
      </section>

      <section class="legal-section">
        <h2>7. EU GDPR Article 27 Representative &amp; Record of Processing Activities (Article 30)</h2>
        <p>HGN Industries Ltd is established in Edinburgh, United Kingdom, and offers Tariffbench MCP strictly for business-to-business API integration without actively targeting EU consumers or establishing an EU monitoring branch. Written appointment of an EU GDPR <strong>Article 27</strong> Representative is <strong>pending</strong> and will be published here prior to any active commercial targeting of EU-resident individuals.</p>
        <p>All Tariffbench MCP personal data flows are documented in HGN Industries Ltd&apos;s statutory UK GDPR <strong>Article 30</strong> Record of Processing Activities (RoPA).</p>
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
