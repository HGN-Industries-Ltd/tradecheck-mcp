import type { AppConfig } from "../config.js";
import type { CbamSectorSummary, SnapshotManifest } from "../storage/snapshot_store.js";
import { buildCursorInstallHref, escapeHtml, safeExternalHref } from "./landing_page.js";
import {
  PLAYGROUND_PAGE_CSP,
  PLAYGROUND_PAGE_CSS,
  type SandboxExecutionState,
  parseStrictFiniteNumber,
  renderSandboxResultSection,
} from "./playground_page.js";

export const CBAM_PAGE_CSP = PLAYGROUND_PAGE_CSP;

export function parseCbamFormParams(params: URLSearchParams): {
  readonly toolName: "cbam_scope_check" | "cbam_emissions_estimate";
  readonly rawArgs: Record<string, unknown>;
} {
  const cnCode = (params.get("cnCode") ?? "").trim();
  const rawMass = params.get("netMassTonnes")?.trim() ?? "";
  const rawRegime = params.get("regime")?.trim();

  if (rawMass.length > 0) {
    const netMassTonnes = parseStrictFiniteNumber(rawMass);
    const carbonPricePerTonne = parseStrictFiniteNumber(
      params.get("carbonPricePerTonne") ?? undefined
    );
    return {
      toolName: "cbam_emissions_estimate",
      rawArgs: {
        cnCode,
        ...(netMassTonnes !== undefined ? { netMassTonnes } : {}),
        regime: rawRegime === "EU" ? "EU" : "UK",
        ...(carbonPricePerTonne !== undefined ? { carbonPricePerTonne } : {}),
      },
    };
  }

  return {
    toolName: "cbam_scope_check",
    rawArgs: {
      cnCode,
      regime: rawRegime === "UK" || rawRegime === "EU" ? rawRegime : "BOTH",
    },
  };
}

export function renderCbamPage(options: {
  readonly config: AppConfig;
  readonly snapshot: SnapshotManifest;
  readonly sectorSummaries: readonly CbamSectorSummary[];
  readonly state: SandboxExecutionState;
  readonly formValues: Readonly<Record<string, string>>;
}): string {
  const { config, snapshot, sectorSummaries, state, formValues } = options;
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const cursorInstallHref = buildCursorInstallHref(config);
  const checkoutHref = safeExternalHref(config.STRIPE_CHECKOUT_URL);
  const creditPackHref = safeExternalHref(config.STRIPE_CREDIT_PACK_URL);
  const totalUkCodes = sectorSummaries.reduce((acc, row) => acc + row.ukInScopeCount, 0);

  const sectorRows = sectorSummaries
    .map((row) => {
      const rangeText =
        row.minUkDefaultTco2e !== null && row.maxUkDefaultTco2e !== null
          ? `${row.minUkDefaultTco2e.toFixed(3)} &ndash; ${row.maxUkDefaultTco2e.toFixed(3)}`
          : "Actuals / Out of UK scope";
      return `<tr>
        <td class="mono">${escapeHtml(row.sector)}</td>
        <td class="mono num">${row.ukInScopeCount}</td>
        <td class="mono num">${row.euInScopeCount}</td>
        <td class="mono num">${rangeText}</td>
        <td><code class="mono">${escapeHtml(row.sampleCnCode)}</code> &mdash; ${escapeHtml(row.sampleDescription)}</td>
      </tr>`;
    })
    .join("");

  const presets: ReadonlyArray<readonly [string, string]> = [
    ["72081000", "Iron & Steel (72081000)"],
    ["76011010", "Aluminium (76011010)"],
    ["25231000", "Cement (25231000)"],
    ["28080000", "Fertilisers (28080000)"],
    ["28041000", "Hydrogen (28041000)"],
  ];

  const presetButtons = presets
    .map(
      ([cnCode, label]) => `<form method="POST" action="/uk-cbam-2027" class="inline-form">
            <input type="hidden" name="cnCode" value="${escapeHtml(cnCode)}">
            <button type="submit" class="btn">${escapeHtml(label)}</button>
          </form>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>UK CBAM 2027 CN Code &amp; Emissions Checker — TradeCheck MCP</title>
  <meta name="description" content="Free UK CBAM 2027 (1 January 2027) CN code scope checker and HMRC Force-of-Law default embedded emissions calculator covering ${totalUkCodes} statutory CN codes across steel, aluminium, cement, fertilisers, and hydrogen.">
  <link rel="canonical" href="${escapeHtml(baseUrl)}/uk-cbam-2027">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${PLAYGROUND_PAGE_CSS}</style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="eyebrow">UK CBAM Go-Live: 1 January 2027 &middot; HMRC Force-of-Law Snapshot (${escapeHtml(snapshot.builtAtUtc.slice(0, 10))})</div>
      <h1>UK CBAM 2027 Statutory CN Code &amp; Emissions Checker</h1>
      <p class="lead">Verify whether an 8-digit Combined Nomenclature (CN) code falls under the <strong>UK Carbon Border Adjustment Mechanism</strong> (${totalUkCodes} statutory CN codes, &pound;50,000 12-month import threshold) or EU Reg (EU) 2023/956, using live HMRC Oct 2026 default <code>tCO2e/t</code> values.</p>
      <div class="actions">
        <a class="btn btn-primary" href="${escapeHtml(cursorInstallHref)}">Add to Cursor (1-Click)</a>
        <a class="btn" href="/try">Full Sandbox (/try)</a>
        <a class="btn" href="/">All 20 MCP Tools</a>
      </div>
    </header>

    <main>
      ${renderSandboxResultSection(config, state)}

      <section aria-labelledby="checker-heading">
        <h2 id="checker-heading">Check Any 8-Digit CN Code (${config.FREE_TRIAL_DAILY_LIMIT} Free Browser Lookups/Day)</h2>
        <div class="actions">
          ${presetButtons}
        </div>
        <div class="card">
          <form method="POST" action="/uk-cbam-2027" class="form-stack">
            <div class="tool-grid">
              <div class="field">
                <label for="cbam-cn">8- or 10-Digit CN / Commodity Code</label>
                <input id="cbam-cn" name="cnCode" placeholder="e.g. 72081000 or 2523.10.00" value="${escapeHtml(formValues["cnCode"] ?? "72081000")}" required>
              </div>
              <div class="field">
                <label for="cbam-mass">Net Mass in Tonnes (leave blank for Scope Check only)</label>
                <input id="cbam-mass" name="netMassTonnes" placeholder="e.g. 100" value="${escapeHtml(formValues["netMassTonnes"] ?? "")}">
              </div>
              <div class="field">
                <label for="cbam-price">Benchmark Carbon Price £/tCO2e (optional, used with Tonnes)</label>
                <input id="cbam-price" name="carbonPricePerTonne" placeholder="e.g. 45" value="${escapeHtml(formValues["carbonPricePerTonne"] ?? "")}">
              </div>
            </div>
            <div>
              <button type="submit" class="btn btn-primary">Check UK CBAM 2027 Scope &amp; Emissions</button>
            </div>
          </form>
        </div>
      </section>

      <section aria-labelledby="sectors-heading">
        <h2 id="sectors-heading">Live Statutory Sector Coverage (Snapshot SHA-256: <code class="mono">${escapeHtml(snapshot.sqliteSha256.slice(0, 12))}...</code>)</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>CBAM Sector</th>
                <th class="num">UK CN Codes</th>
                <th class="num">EU CN Codes</th>
                <th class="num">UK Default tCO2e/t Range</th>
                <th>Example Statutory CN Code</th>
              </tr>
            </thead>
            <tbody>${sectorRows}</tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="rules-heading">
        <h2 id="rules-heading">Key UK CBAM 2027 vs EU CBAM Differences</h2>
        <ul class="rail-list">
          <li class="card">
            <div class="rail-title">5 UK Sectors (&pound;50,000 Threshold)</div>
            <div class="rail-detail">UK CBAM covers Iron &amp; Steel, Aluminium, Fertilisers, Cement, and Hydrogen starting 1 Jan 2027. Electricity (<code>27160000</code>) is in scope for EU CBAM only, not UK CBAM 2027.</div>
          </li>
          <li class="card">
            <div class="rail-title">HMRC Oct 2026 Default Values</div>
            <div class="rail-detail">When installation-verified emissions are unavailable, HMRC publishes statutory default intensities (<code>tCO2e/t</code>) with statutory markup built in &mdash; returned deterministically by <code>cbam_scope_check</code> and <code>cbam_emissions_estimate</code>.</div>
          </li>
          <li class="card">
            <div class="rail-title">Bulk Automation (25 Lines/Call)</div>
            <div class="rail-detail">Screen entire BOMs or customs manifests deterministically via <code>cbam_batch_check</code> on <code class="mono">${escapeHtml(baseUrl)}/mcp</code>. Request a 100-call B2B pilot key at <a href="mailto:ops@hgn.industries">ops@hgn.industries</a>.</div>
          </li>
        </ul>
        <div class="actions">
          ${checkoutHref ? `<a class="btn btn-primary" href="${escapeHtml(checkoutHref)}" rel="noopener noreferrer">Pro $29/mo (1,500 calls)</a>` : ""}
          ${creditPackHref ? `<a class="btn" href="${escapeHtml(creditPackHref)}" rel="noopener noreferrer">Credit Pack $10 (250 calls)</a>` : ""}
        </div>
      </section>
    </main>

    <footer>
      <span>UK CBAM 2027 Reference &middot; Built ${escapeHtml(snapshot.builtAtUtc)} &middot; HGN Industries Ltd</span>
      <span><a href="/">Home</a> &middot; <a href="/try">Live Sandbox</a> &middot; <a href="/llms.txt">/llms.txt</a> &middot; <a href="/privacy">Privacy Policy</a> &middot; <a href="/terms">Terms</a> &middot; <a href="/refunds">Refunds</a> &middot; <a href="/support">Support</a></span>
    </footer>
  </div>
</body>
</html>
`;
}
