import type { AppConfig } from "../config.js";
import { escapeHtml, safeExternalHref } from "./landing_page.js";
import { PLAYGROUND_PAGE_CSP, PLAYGROUND_PAGE_CSS } from "./playground_page.js";
import { COMPANY_INFO, renderSiteFooter, renderTopNav } from "./site_chrome.js";

export type CheckoutPlan = "pro_monthly" | "credit_pack";

export const BILLING_PAGE_CSP = PLAYGROUND_PAGE_CSP;

export function buildCheckoutPageCsp(
  config?: Pick<AppConfig, "TURNSTILE_SITE_KEY">
): string {
  if (!config?.TURNSTILE_SITE_KEY) {
    return BILLING_PAGE_CSP;
  }
  return `${BILLING_PAGE_CSP}; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com`;
}

export function renderCheckoutGatePage(params: {
  readonly config: AppConfig;
  readonly plan: CheckoutPlan;
  readonly errorMessage?: string;
  readonly cancelled?: boolean;
  readonly turnstileSiteKey?: string;
}): string {
  const { config, plan, errorMessage, cancelled, turnstileSiteKey } = params;
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const isPro = plan === "pro_monthly";
  const planTitle = isPro ? "Pro Monthly Plan" : "Credit Pack";
  const planPrice = isPro ? "$29 USD/month (auto-renews monthly until cancelled)" : "$10 USD one-time";
  const planCalls = isPro
    ? "1,500 API calls per month (1 call per single tool; 10 calls per batch tool)"
    : "250 API calls (no automatic renewal)";
  const otherPlan: CheckoutPlan = isPro ? "credit_pack" : "pro_monthly";
  const otherPlanLabel = isPro
    ? "Switch to $10 Credit Pack (250 calls)"
    : "Switch to $29/mo Pro Plan (1,500 calls/mo)";

  const alertHtml = errorMessage
    ? `<div class="notice" role="alert"><strong>Attestation Required:</strong> ${escapeHtml(errorMessage)}</div>`
    : cancelled
      ? `<div class="notice" role="status"><strong>Checkout Cancelled:</strong> No payment was processed.</div>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(planTitle)} Checkout — Tariffbench MCP by ${COMPANY_INFO.legalName}</title>
  <meta name="description" content="Pre-contract B2B checkout confirmation and Stripe redirect for Tariffbench MCP by ${COMPANY_INFO.legalName}.">
  <link rel="canonical" href="${escapeHtml(baseUrl)}/checkout">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${PLAYGROUND_PAGE_CSS}</style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to checkout</a>
  <div class="wrap">
    ${renderTopNav("/checkout")}
    <header>
      <div class="eyebrow">Business-to-Business (B2B) Checkout Gate &middot; ${COMPANY_INFO.legalName}</div>
      <h1>Subscribe or Purchase API Credits</h1>
      <p class="lead">Review the key commercial terms, renewal details, and mandatory B2B scope attestation before proceeding to Stripe Checkout.</p>
    </header>

    <main id="main">
      ${alertHtml}
      <section class="card" aria-labelledby="plan-summary-heading">
        <h2 id="plan-summary-heading">Selected Plan: ${escapeHtml(planTitle)}</h2>
        <ul>
          <li><strong>Pricing &amp; Renewal:</strong> ${escapeHtml(planPrice)}.</li>
          <li><strong>Call Allowance:</strong> ${escapeHtml(planCalls)}. Zero-billing precheck guarantees missed snapshot keys never consume credits.</li>
          <li><strong>1-Click Online Cancellation:</strong> Pro Monthly subscriptions can be cancelled online anytime via <a href="/billing">/billing</a> (Stripe Customer Portal) with zero email or phone friction.</li>
          <li><strong>Service Boundaries:</strong> Informational deterministic software outputs only. Not a licensed customs broker (<code>19 U.S.C. &sect; 1641</code>), not a Consumer Reporting Agency (<code>15 U.S.C. &sect; 1681</code>), and not a medical device.</li>
        </ul>
        <p class="rail-detail"><a href="/checkout?plan=${otherPlan}">${escapeHtml(otherPlanLabel)}</a></p>
      </section>

      <section class="card" aria-labelledby="attestation-heading">
        <h2 id="attestation-heading">Mandatory Pre-Checkout B2B Attestation</h2>
        <form method="POST" action="/checkout" class="form-stack">
          <input type="hidden" name="plan" value="${plan}">
          <div class="field">
            <label for="b2b-attestation">
              <input type="checkbox" id="b2b-attestation" name="b2b_attestation" value="confirmed" required>
              I confirm that I am purchasing Tariffbench MCP strictly in a business-to-business (B2B) or commercial capacity, have reviewed the renewal and 1-click cancellation terms on <a href="/billing">/billing</a>, and agree to the <a href="/terms">Terms of Service</a>, <a href="/refunds">Refund Policy</a>, and <a href="/privacy">Privacy Policy</a>.
            </label>
          </div>${
            turnstileSiteKey
              ? `\n          <div class="cf-turnstile" data-sitekey="${escapeHtml(turnstileSiteKey)}"></div>\n          <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`
              : ""
          }
          <div class="actions">
            <button type="submit" class="btn btn-primary">Proceed to Stripe Checkout</button>
            <a class="btn" href="/">Back to Overview</a>
          </div>
        </form>
      </section>
    </main>

    ${renderSiteFooter()}
  </div>
</body>
</html>
`;
}

export function renderBillingPortalPage(params: {
  readonly config: AppConfig;
  readonly errorMessage?: string;
}): string {
  const { config, errorMessage } = params;
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const hostedPortalUrl = safeExternalHref(config.STRIPE_BILLING_PORTAL_URL);

  const errorHtml = errorMessage
    ? `<div class="notice" role="alert"><strong>Billing Portal Error:</strong> ${escapeHtml(errorMessage)}</div>`
    : "";

  const hostedButton = hostedPortalUrl
    ? `<div class="actions"><a class="btn btn-primary" href="${escapeHtml(hostedPortalUrl)}" rel="noopener noreferrer">Open Stripe Customer Portal (Email Login)</a></div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>1-Click Billing &amp; Cancellation — Tariffbench MCP by ${COMPANY_INFO.legalName}</title>
  <meta name="description" content="Manage or cancel your Tariffbench MCP subscription online in one step via the Stripe Customer Portal.">
  <link rel="canonical" href="${escapeHtml(baseUrl)}/billing">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${PLAYGROUND_PAGE_CSS}</style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to billing portal</a>
  <div class="wrap">
    ${renderTopNav("/billing")}
    <header>
      <div class="eyebrow">UK DMCC Act / SCRs 2026 &middot; Instant Self-Service Cancellation</div>
      <h1>Manage Subscription &amp; Cancel Online</h1>
      <p class="lead">Cancel your Pro Monthly plan, update payment methods, or download VAT invoices online in one step via Stripe Customer Portal.</p>
    </header>

    <main id="main">
      ${errorHtml}
      <section class="card" aria-labelledby="key-portal-heading">
        <h2 id="key-portal-heading">Direct Stripe Billing Portal Session (By API Key)</h2>
        <p class="rail-detail">Enter your active <code>pmcp_live_...</code> Bearer API key to launch your authenticated Stripe Customer Portal session immediately. Your API key is hashed with <code>SHA-256</code> solely to locate your Stripe Customer ID and is never logged or stored in plaintext.</p>
        <form method="POST" action="/billing/portal" class="form-stack">
          <div class="field">
            <label for="billing-api-key">Bearer API Key</label>
            <input id="billing-api-key" name="apiKey" type="password" autocomplete="off" placeholder="pmcp_live_..." required>
          </div>
          <div class="actions">
            <button type="submit" class="btn btn-primary">Open 1-Click Billing &amp; Cancel Portal</button>
          </div>
        </form>
        ${hostedButton}
      </section>

      <section class="legal-section">
        <h2>Cancellation &amp; Refund Summary</h2>
        <ul>
          <li><strong>Pro Monthly (\$29/mo):</strong> Cancelling takes effect at the end of the current paid monthly billing period with no further charges. Remaining paid monthly credits stay usable until period end.</li>
          <li><strong>Refund Requests:</strong> See the full <a href="/refunds">Refund &amp; Cancellation Policy</a> or email <a href="mailto:${COMPANY_INFO.contactEmail}">${COMPANY_INFO.contactEmail}</a> for refund eligibility checks on unused purchases within 14 days.</li>
        </ul>
      </section>
    </main>

    ${renderSiteFooter()}
  </div>
</body>
</html>
`;
}
