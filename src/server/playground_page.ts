import { createHash } from "node:crypto";
import type { AppConfig } from "../config.js";
import type { SnapshotManifest } from "../storage/snapshot_store.js";
import {
  LANDING_PAGE_CSS,
  buildCursorInstallHref,
  escapeHtml,
  safeExternalHref,
} from "./landing_page.js";
import { renderSiteFooter, renderTopNav } from "./site_chrome.js";

export type PlaygroundToolName =
  | "cbam_scope_check"
  | "cbam_emissions_estimate"
  | "sanctions_screen_entity"
  | "tariff_lookup";

export type SandboxExecutionState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "success";
      readonly toolName: string;
      readonly args: Record<string, unknown>;
      readonly result: unknown;
      readonly trialRemaining: number;
      readonly dailyLimit: number;
    }
  | {
      readonly kind: "validation_error";
      readonly toolName: string;
      readonly message: string;
    }
  | {
      readonly kind: "quota_exceeded";
      readonly toolName: string;
      readonly message: string;
    }
  | {
      readonly kind: "disabled";
      readonly message: string;
    };

export type PlaygroundExecutionState = SandboxExecutionState;

export const PLAYGROUND_PAGE_CSS = `
${LANDING_PAGE_CSS}
.tool-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
  gap: 16px;
}
.tool-grid .card {
  display: flex;
  flex-direction: column;
}
.cbam-form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  gap: 12px;
}
.form-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 12px;
  flex: 1;
}
.tool-grid .form-stack button[type="submit"] {
  margin-top: auto;
  align-self: flex-start;
}
.field {
  display: grid;
  gap: 4px;
}
.field label {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--fg);
}
.field input,
.field select {
  width: 100%;
  min-height: 44px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--mono);
  font-size: 0.875rem;
}
.field input:focus-visible,
.field select:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.result-panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 16px;
  display: grid;
  gap: 12px;
}
.result-panel.is-ok {
  border-color: var(--status-border);
}
.kv-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.example-col {
  min-width: 190px;
}
.btn { cursor: pointer; font-family: var(--sans); }
.inline-form { display: inline-flex; }
`.trim();

const PLAYGROUND_STYLE_SHA256 = createHash("sha256")
  .update(PLAYGROUND_PAGE_CSS, "utf8")
  .digest("base64");

export function buildSelfFormCsp(styleSha256Base64: string): string {
  return `default-src 'none'; style-src 'sha256-${styleSha256Base64}'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
}

export const PLAYGROUND_PAGE_CSP = buildSelfFormCsp(PLAYGROUND_STYLE_SHA256);

export function parseStrictFiniteNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function parsePlaygroundFormParams(params: URLSearchParams): {
  readonly toolName: string;
  readonly rawArgs: Record<string, unknown>;
} {
  const toolName = (params.get("tool") ?? "").trim();

  switch (toolName) {
    case "cbam_scope_check": {
      const regime = params.get("regime")?.trim();
      return {
        toolName,
        rawArgs: {
          cnCode: (params.get("cnCode") ?? "").trim(),
          ...(regime ? { regime } : {}),
        },
      };
    }
    case "cbam_emissions_estimate": {
      const regime = params.get("regime")?.trim();
      const netMassTonnes = parseStrictFiniteNumber(params.get("netMassTonnes") ?? undefined);
      const carbonPricePerTonne = parseStrictFiniteNumber(
        params.get("carbonPricePerTonne") ?? undefined
      );
      return {
        toolName,
        rawArgs: {
          cnCode: (params.get("cnCode") ?? "").trim(),
          ...(netMassTonnes !== undefined ? { netMassTonnes } : {}),
          regime: regime || "UK",
          ...(carbonPricePerTonne !== undefined ? { carbonPricePerTonne } : {}),
        },
      };
    }
    case "sanctions_screen_entity": {
      const entityType = params.get("entityType")?.trim();
      return {
        toolName,
        rawArgs: {
          queryName: (params.get("queryName") ?? "").trim(),
          ...(entityType ? { entityType } : {}),
        },
      };
    }
    case "tariff_lookup": {
      return {
        toolName,
        rawArgs: {
          jurisdiction: (params.get("jurisdiction") ?? "GB").trim(),
          code: (params.get("code") ?? "").trim(),
        },
      };
    }
    default:
      return {
        toolName: toolName || "cbam_scope_check",
        rawArgs: {},
      };
  }
}

function renderUpgradeLinks(config: AppConfig): string {
  const checkoutHref = safeExternalHref(config.STRIPE_CHECKOUT_URL);
  const creditPackHref = safeExternalHref(config.STRIPE_CREDIT_PACK_URL);
  const links: string[] = [];
  const destinations: string[] = [];
  if (checkoutHref) {
    links.push(`<a class="btn btn-primary" href="/checkout?plan=pro_monthly">Pro $29/mo (1,500 calls)</a>`);
    destinations.push(`Pro Checkout: <code>${escapeHtml(checkoutHref)}</code>`);
  }
  if (creditPackHref) {
    links.push(`<a class="btn" href="/checkout?plan=credit_pack">Credit Pack $10 (250 calls)</a>`);
    destinations.push(`Credit Pack Checkout: <code>${escapeHtml(creditPackHref)}</code>`);
  }
  if (links.length === 0) {
    return "";
  }
  return `<div class="actions">${links.join("")}</div><p class="rail-detail">B2B attestation gate routes via <a href="/checkout">/checkout</a> (${destinations.join(" &middot; ")}) &middot; <a href="/billing">Cancel online in 1 click</a>.</p>`;
}

function summarizeResultHighlights(result: unknown): string {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return "";
  }
  const obj = result as Record<string, unknown>;
  const pills: string[] = [];
  const candidateKeys: ReadonlyArray<readonly [string, string]> = [
    ["cnCode", "CN"],
    ["sector", "Sector"],
    ["description", "Description"],
    ["inScopeUk", "UK CBAM In Scope"],
    ["inScopeEu", "EU CBAM In Scope"],
    ["ukDefaultTco2ePerTonne", "UK Default tCO2e/t"],
    ["totalEmbeddedEmissionsTco2e", "Total tCO2e"],
    ["netCbamLiability", "Net Liability"],
    ["matched", "Sanctions Match"],
    ["highestScore", "Top Match Score"],
    ["normalizedCode", "Commodity"],
    ["baseDutyRatePct", "MFN Duty %"],
    ["vatRatePct", "VAT %"],
  ];
  for (const [key, label] of candidateKeys) {
    if (key in obj && obj[key] !== undefined && obj[key] !== null) {
      pills.push(`<span class="badge">${escapeHtml(label)}: ${escapeHtml(String(obj[key]))}</span>`);
    }
  }
  return pills.length > 0 ? `<div class="kv-row">${pills.join("")}</div>` : "";
}

export function renderSandboxResultSection(
  config: AppConfig,
  state: SandboxExecutionState
): string {
  if (state.kind === "idle") {
    return "";
  }

  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");

  if (state.kind === "disabled") {
    return `<section aria-live="polite"><div class="notice"><strong>Sandbox disabled:</strong> ${escapeHtml(state.message)}</div></section>`;
  }

  if (state.kind === "validation_error") {
    return `<section aria-live="polite"><div class="notice"><strong>Input validation error for <code>${escapeHtml(state.toolName)}</code>:</strong> ${escapeHtml(state.message)} (No trial quota deducted.)</div></section>`;
  }

  if (state.kind === "quota_exceeded") {
    return `<section aria-live="polite"><div class="result-panel"><div class="notice"><strong>Trial quota reached for <code>${escapeHtml(state.toolName)}</code>:</strong> ${escapeHtml(state.message)}</div>${renderUpgradeLinks(config)}<p class="rail-detail">For a complimentary 100-call B2B pilot key, email <a href="mailto:ops@hgn.industries">ops@hgn.industries</a>.</p></div></section>`;
  }

  const curlCommand = [
    `curl -sS -X POST "${baseUrl}/mcp" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Authorization: Bearer tariffbench_trial" \\`,
    `  -d '${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: state.toolName, arguments: state.args },
    })}'`,
  ].join("\n");

  return `<section aria-live="polite">
    <div class="result-panel is-ok">
      <div>
        <div class="eyebrow">Live Result &middot; <code>${escapeHtml(state.toolName)}</code> &middot; ${state.trialRemaining} of ${state.dailyLimit} free browser calls remaining today</div>
        ${summarizeResultHighlights(state.result)}
      </div>
      <div>
        <div class="snippet-label">Deterministic JSON Response</div>
        <pre><code>${escapeHtml(JSON.stringify(state.result, null, 2))}</code></pre>
      </div>
      <div>
        <div class="snippet-label">Reproduce via Streamable HTTP MCP</div>
        <pre><code>${escapeHtml(curlCommand)}</code></pre>
      </div>
    </div>
  </section>`;
}

export function renderPlaygroundPage(options: {
  readonly config: AppConfig;
  readonly snapshot: SnapshotManifest;
  readonly state: SandboxExecutionState;
  readonly formValues: Readonly<Record<string, string>>;
}): string {
  const { config, snapshot, state, formValues } = options;
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const cursorInstallHref = buildCursorInstallHref(config);

  const selectedTool = formValues["tool"] ?? "";
  const val = (tool: PlaygroundToolName, field: string, fallback: string): string =>
    selectedTool === tool && formValues[field] !== undefined ? formValues[field]! : fallback;

  const cbamRegime = val("cbam_scope_check", "regime", "BOTH");
  const entityType = val("sanctions_screen_entity", "entityType", "ANY");
  const jurisdiction = val("tariff_lookup", "jurisdiction", "GB");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Live Compliance Sandbox (/try) — Tariffbench MCP</title>
  <meta name="description" content="Run free zero-LLM deterministic UK CBAM 2027, HMRC tariff, and UK FCDO / US OFAC sanctions checks directly in your browser against SHA-256 verified statutory snapshots.">
  <link rel="canonical" href="${escapeHtml(baseUrl)}/try">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${PLAYGROUND_PAGE_CSS}</style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to sandbox</a>
  <div class="wrap">
    ${renderTopNav("/try")}
    <header>
      <div class="eyebrow">Live Zero-LLM Sandbox &middot; ${config.FREE_TRIAL_DAILY_LIMIT} Free Calls/Day &middot; Snapshot ${escapeHtml(snapshot.builtAtUtc.slice(0, 10))}</div>
      <h1>Tariffbench MCP — Interactive Compliance Sandbox</h1>
      <p class="lead">Test deterministic UK CBAM 2027 (570 HMRC CN codes), FCDO/OFAC sanctions screening, and UK/US tariff lookups directly in your browser. Zero LLM calls &mdash; every result is backed by SHA-256 snapshot <code class="mono">${escapeHtml(snapshot.sqliteSha256.slice(0, 16))}...</code>.</p>
      <div class="actions">
        <a class="btn btn-primary" href="${escapeHtml(cursorInstallHref)}">Add to Cursor (1-Click)</a>
        <a class="btn" href="/uk-cbam-2027">UK CBAM 2027 Checker</a>
        <a class="btn" href="/">Overview (All Tools)</a>
        <a class="btn" href="/llms.txt">/llms.txt</a>
      </div>
    </header>

    <main id="main">
      ${renderSandboxResultSection(config, state)}

      <section aria-labelledby="presets-heading">
        <h2 id="presets-heading">1-Click Live Examples</h2>
        <div class="actions">
          <form method="POST" action="/try" class="inline-form">
            <input type="hidden" name="tool" value="cbam_scope_check">
            <input type="hidden" name="cnCode" value="25231000">
            <input type="hidden" name="regime" value="BOTH">
            <button type="submit" class="btn">Cement Clinkers (CN 25231000)</button>
          </form>
          <form method="POST" action="/try" class="inline-form">
            <input type="hidden" name="tool" value="cbam_emissions_estimate">
            <input type="hidden" name="cnCode" value="76011010">
            <input type="hidden" name="netMassTonnes" value="100">
            <input type="hidden" name="carbonPricePerTonne" value="45">
            <button type="submit" class="btn">Aluminium Slabs 100t (CN 76011010)</button>
          </form>
          <form method="POST" action="/try" class="inline-form">
            <input type="hidden" name="tool" value="sanctions_screen_entity">
            <input type="hidden" name="queryName" value="Sberbank of Russia">
            <input type="hidden" name="entityType" value="ENTITY">
            <button type="submit" class="btn">Sanctions: Sberbank of Russia</button>
          </form>
          <form method="POST" action="/try" class="inline-form">
            <input type="hidden" name="tool" value="tariff_lookup">
            <input type="hidden" name="jurisdiction" value="GB">
            <input type="hidden" name="code" value="3209100000">
            <button type="submit" class="btn">UK Tariff 3209100000</button>
          </form>
        </div>
      </section>

      <section aria-labelledby="forms-heading">
        <h2 id="forms-heading">Custom Statutory Checks</h2>
        <div class="notice"><strong>Regulatory Scope:</strong> HGN Industries Ltd is not a licensed customs broker (<code>19 U.S.C. &sect; 1641</code>) and not a Consumer Reporting Agency (<code>15 U.S.C. &sect; 1681</code>). Tariff and UK entity datasets in this sandbox are preview samples; outputs are strictly informational and bounded to snapshot <code class="mono">${escapeHtml(snapshot.sqliteSha256.slice(0, 16))}...</code> built at ${escapeHtml(snapshot.builtAtUtc)}.</div>
        <div class="tool-grid">
          <div class="card">
            <h3><code>cbam_scope_check</code></h3>
            <p class="rail-detail">Check whether an 8-digit CN code is in scope for UK CBAM 2027 and/or EU CBAM.</p>
            <form method="POST" action="/try" class="form-stack">
              <input type="hidden" name="tool" value="cbam_scope_check">
              <div class="field">
                <label for="scope-cn">CN / Commodity Code (8 or 10 digits)</label>
                <input id="scope-cn" name="cnCode" value="${escapeHtml(val("cbam_scope_check", "cnCode", "25231000"))}" required>
              </div>
              <div class="field">
                <label for="scope-regime">Regime</label>
                <select id="scope-regime" name="regime">
                  <option value="BOTH"${cbamRegime === "BOTH" ? " selected" : ""}>BOTH (UK + EU)</option>
                  <option value="UK"${cbamRegime === "UK" ? " selected" : ""}>UK CBAM 2027</option>
                  <option value="EU"${cbamRegime === "EU" ? " selected" : ""}>EU CBAM</option>
                </select>
              </div>
              <button type="submit" class="btn btn-primary">Run CBAM Scope Check</button>
            </form>
          </div>

          <div class="card">
            <h3><code>cbam_emissions_estimate</code></h3>
            <p class="rail-detail">Calculate HMRC default embedded emissions (tCO2e) and estimated carbon liability.</p>
            <form method="POST" action="/try" class="form-stack">
              <input type="hidden" name="tool" value="cbam_emissions_estimate">
              <div class="field">
                <label for="est-cn">CN Code</label>
                <input id="est-cn" name="cnCode" value="${escapeHtml(val("cbam_emissions_estimate", "cnCode", "76011010"))}" required>
              </div>
              <div class="field">
                <label for="est-mass">Net Imported Mass (tonnes)</label>
                <input id="est-mass" name="netMassTonnes" value="${escapeHtml(val("cbam_emissions_estimate", "netMassTonnes", "100"))}" required>
              </div>
              <div class="field">
                <label for="est-price">Benchmark Carbon Price (£/tCO2e, optional)</label>
                <input id="est-price" name="carbonPricePerTonne" value="${escapeHtml(val("cbam_emissions_estimate", "carbonPricePerTonne", "45"))}">
              </div>
              <button type="submit" class="btn btn-primary">Estimate CBAM Emissions</button>
            </form>
          </div>

          <div class="card">
            <h3><code>sanctions_screen_entity</code></h3>
            <p class="rail-detail">Fuzzy screen entities, individuals, or vessels against 26k+ UK FCDO &amp; US OFAC SDN records.</p>
            <form method="POST" action="/try" class="form-stack">
              <input type="hidden" name="tool" value="sanctions_screen_entity">
              <div class="field">
                <label for="san-name">Name to Screen</label>
                <input id="san-name" name="queryName" value="${escapeHtml(val("sanctions_screen_entity", "queryName", "Sberbank of Russia"))}" required>
              </div>
              <div class="field">
                <label for="san-type">Entity Type</label>
                <select id="san-type" name="entityType">
                  <option value="ANY"${entityType === "ANY" ? " selected" : ""}>ANY</option>
                  <option value="ENTITY"${entityType === "ENTITY" ? " selected" : ""}>ENTITY</option>
                  <option value="INDIVIDUAL"${entityType === "INDIVIDUAL" ? " selected" : ""}>INDIVIDUAL</option>
                  <option value="VESSEL"${entityType === "VESSEL" ? " selected" : ""}>VESSEL</option>
                </select>
              </div>
              <button type="submit" class="btn btn-primary">Screen UK FCDO + US OFAC</button>
            </form>
          </div>

          <div class="card">
            <h3><code>tariff_lookup</code></h3>
            <p class="rail-detail">Look up UK Global Online Tariff (GB) or USITC HTS (US) duty, VAT, and Section 301/232 remedies.</p>
            <form method="POST" action="/try" class="form-stack">
              <input type="hidden" name="tool" value="tariff_lookup">
              <div class="field">
                <label for="tar-jur">Jurisdiction</label>
                <select id="tar-jur" name="jurisdiction">
                  <option value="GB"${jurisdiction === "GB" ? " selected" : ""}>GB (UK Global Tariff)</option>
                  <option value="US"${jurisdiction === "US" ? " selected" : ""}>US (USITC HTS)</option>
                </select>
              </div>
              <div class="field">
                <label for="tar-code">Commodity / HTS Code</label>
                <input id="tar-code" name="code" value="${escapeHtml(val("tariff_lookup", "code", "3209100000"))}" required>
              </div>
              <button type="submit" class="btn btn-primary">Lookup Duty &amp; VAT</button>
            </form>
          </div>
        </div>
      </section>

      <section>
        <h2>Ready for Production Volume?</h2>
        <p class="lead">Integrate all 20 deterministic tools in Cursor, Claude, or custom agents. Batch endpoints handle up to 25 items per request, or email <a href="mailto:ops@hgn.industries">ops@hgn.industries</a> for a 100-call B2B pilot key.</p>
        ${renderUpgradeLinks(config)}
      </section>
    </main>

    ${renderSiteFooter(`Official MCP Registry: <code class="mono">io.github.HGN-ind/tradecheck-mcp</code>`)}
  </div>
</body>
</html>
`;
}
