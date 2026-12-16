import {
  FATF_CITATION,
  FATF_VERBATIM_ADAPTATION_DISCLAIMER,
  OGL_V3_ATTRIBUTIONS,
} from "../compliance/attributions.js";
import type { AppConfig } from "../config.js";
import type { SnapshotManifest } from "../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../tools/registry.js";
import { LANDING_PAGE_CSP, LANDING_PAGE_CSS, escapeHtml } from "./landing_page.js";
import { computeCanonicalToolsListDigest } from "./mcp_adapter.js";
import { COMPANY_INFO, renderSiteFooter, renderTopNav } from "./site_chrome.js";

export const STATUS_PAGE_CSS = LANDING_PAGE_CSS;
export const STATUS_PAGE_CSP = LANDING_PAGE_CSP;

const DATASET_LABELS: Readonly<Record<string, { readonly label: string; readonly tier: string }>> = {
  cbam_cn_rules: { label: "UK CBAM 2027 & EU CBAM Statutory CN Rules", tier: "Production" },
  sanctions_entries: { label: "UK FCDO & US OFAC Sanctions Entities", tier: "Production" },
  sanctions_aliases: { label: "Sanctions Screening Aliases", tier: "Production" },
  aml_country_risk: { label: "FATF / EU / UK HRTC AML Country Risk Profiles", tier: "Production" },
  export_control_entries: { label: "Dual-Use Export Control Entries", tier: "Production" },
  export_control_cn_correlations: { label: "Export Control CN Correlations", tier: "Production" },
  validation_rule_packs: { label: "OpenAPI 3.1 & NHS FHIR UK Core Rule Packs", tier: "Production" },
  gpdo_statutory_rules: { label: "England GPDO Statutory Planning Rules", tier: "Production" },
  uk_tariff_commodities: { label: "UK Global Online Tariff Commodities", tier: "Preview (sample)" },
  us_hts_commodities: { label: "USITC HTS Commodities", tier: "Preview (sample)" },
  us_trade_remedies: { label: "US Section 301 / 232 Trade Remedies", tier: "Preview (sample)" },
  uk_companies: { label: "Companies House Entity Screening Rows", tier: "Preview (sample)" },
};

export function renderStatusPage(
  config: AppConfig,
  registry: DeterministicToolRegistry,
  snapshot: SnapshotManifest,
  isReady: boolean
): string {
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const tools = registry.listTools();
  const toolsListSha256 = computeCanonicalToolsListDigest(registry);
  const previewCount = tools.filter((tool) => tool.coverageTier === "preview_sample").length;
  const productionCount = tools.length - previewCount;
  const stateLabel = isReady ? "Operational" : "Draining";
  const eyebrowClass = isReady ? "eyebrow" : "eyebrow status-badge-warn";

  const packStats = new Map<string, { count: number; previewCount: number }>();
  for (const pack of config.ACTIVE_PACKS) {
    packStats.set(pack, { count: 0, previewCount: 0 });
  }
  for (const tool of tools) {
    const key = tool.packId ?? "custom";
    const entry = packStats.get(key) ?? { count: 0, previewCount: 0 };
    entry.count += 1;
    if (tool.coverageTier === "preview_sample") {
      entry.previewCount += 1;
    }
    packStats.set(key, entry);
  }

  const packRows = Array.from(packStats.entries())
    .map(([pack, stat]) => {
      const tier =
        stat.previewCount === 0
          ? "Production"
          : stat.previewCount === stat.count
            ? "Preview (sample)"
            : "Mixed (Production + Preview)";
      return `<tr><td class="mono">${escapeHtml(pack)}</td><td class="mono num">${stat.count}</td><td><span class="badge">${tier}</span></td></tr>`;
    })
    .join("");

  const datasetEntries = Object.entries(snapshot.rowCounts ?? {});
  const datasetRows =
    datasetEntries.length > 0
      ? datasetEntries
          .map(([table, count]) => {
            const meta = DATASET_LABELS[table] ?? { label: table, tier: "Snapshot table" };
            return `<tr><td>${escapeHtml(meta.label)}<br><code class="mono">${escapeHtml(table)}</code></td><td><span class="badge">${escapeHtml(meta.tier)}</span></td><td class="mono num">${Number(count).toLocaleString("en-GB")}</td></tr>`;
          })
          .join("")
      : `<tr><td colspan="3">No dataset row counts recorded in manifest.</td></tr>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Service Status — Tariffbench MCP by ${COMPANY_INFO.legalName}</title>
  <meta name="description" content="Live operational status, SHA-256 verified SQLite snapshot telemetry, dataset row counts, and active compliance packs for Tariffbench MCP.">
  <link rel="canonical" href="${escapeHtml(baseUrl)}/status">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="256x256" href="/icon.png">
  <style>${STATUS_PAGE_CSS}</style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to service status</a>
  <div class="wrap">
    ${renderTopNav("/status")}
    <header>
      <div class="${eyebrowClass}">${stateLabel} &middot; Zero-LLM Deterministic Fast Path &middot; ${escapeHtml(config.GCP_REGION)}</div>
      <h1>Tariffbench MCP Service Status</h1>
      <p class="lead">Real-time health, cryptographic SQLite snapshot telemetry, and statutory dataset coverage for <code>${escapeHtml(baseUrl)}</code>.</p>
    </header>

    <main id="main">
      <section aria-label="Runtime status summary">
        <div class="meta-grid">
          <div class="card">
            <span class="card-label">Service State</span>
            <span class="card-value">${stateLabel}</span>
          </div>
          <div class="card">
            <span class="card-label">Active Tools</span>
            <span class="card-value">${tools.length} tools (${productionCount} production, ${previewCount} preview)</span>
          </div>
          <div class="card">
            <span class="card-label">Active Compliance Packs</span>
            <span class="card-value">${config.ACTIVE_PACKS.length} packs (${escapeHtml(config.ACTIVE_PACKS.join(", "))})</span>
          </div>
          <div class="card">
            <span class="card-label">Snapshot Built (UTC)</span>
            <span class="card-value">${escapeHtml(snapshot.builtAtUtc)}</span>
          </div>
        </div>
      </section>

      <section aria-labelledby="checksum-heading">
        <h2 id="checksum-heading">Verified Snapshot Integrity</h2>
        <div class="card">
          <p class="rail-detail">Schema version <code class="mono">${escapeHtml(snapshot.schemaVersion)}</code> &middot; Verified SHA-256 checksum:</p>
          <pre><code>${escapeHtml(snapshot.sqliteSha256)}</code></pre>
          <p class="rail-detail">Canonical <code>tools/list</code> SHA-256 digest:</p>
          <pre><code>${escapeHtml(toolsListSha256)}</code></pre>
        </div>
      </section>

      <section aria-labelledby="datasets-heading">
        <h2 id="datasets-heading">Statutory Dataset Coverage</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Dataset / SQLite Table</th><th>Coverage Tier</th><th class="num">Verified Rows</th></tr>
            </thead>
            <tbody>${datasetRows}</tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="packs-heading">
        <h2 id="packs-heading">Active Compliance Packs (${config.ACTIVE_PACKS.length})</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Pack</th><th class="num">Tools</th><th>Coverage Tier</th></tr>
            </thead>
            <tbody>${packRows}</tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="probes-heading">
        <h2 id="probes-heading">Machine-Readable Probes</h2>
        <div class="legal-section">
          <ul>
            <li><strong>Liveness JSON:</strong> <a href="/health">/health</a> returns raw JSON liveness, active packs, tool count, and snapshot checksum.</li>
            <li><strong>Readiness JSON:</strong> <a href="/ready">/ready</a> returns HTTP 200 when ready or HTTP 503 while draining during Cloud Run shutdown.</li>
            <li><strong>Discovery Manifest:</strong> <a href="/llms.txt">/llms.txt</a> publishes full machine-readable endpoints, payment rails, and tool schemas.</li>
            <li><strong>OAuth 2.1 Resource Metadata:</strong> <a href="/.well-known/oauth-protected-resource">/.well-known/oauth-protected-resource</a> publishes RFC 9728 metadata aligned with the 2026-07-28 MCP specification.</li>
          </ul>
        </div>
      </section>

      <section aria-labelledby="attributions-heading">
        <h2 id="attributions-heading">Statutory Data Licensing &amp; Regulatory Disclaimers</h2>
        <div class="legal-section">
          <ul>
            <li><strong>Open Government Licence v3.0:</strong> ${OGL_V3_ATTRIBUTIONS.hmrc} ${OGL_V3_ATTRIBUTIONS.fcdo} ${OGL_V3_ATTRIBUTIONS.companiesHouse} ${OGL_V3_ATTRIBUTIONS.gpdo} ${OGL_V3_ATTRIBUTIONS.nhsEngland}</li>
            <li><strong>FATF Country Lists (CC BY 4.0):</strong> ${FATF_CITATION} &mdash; ${FATF_VERBATIM_ADAPTATION_DISCLAIMER}</li>
            <li><strong>1 Jan 2027 Cutover Schedule:</strong> UK CBAM statutory commencement and 2027 tariff code/duty suspension updates go live on <code>2027-01-01</code>. Accuracy of every response is strictly bound to its returned <code>snapshotSha256</code> and <code>builtAtUtc</code> timestamp.</li>
          </ul>
        </div>
      </section>
    </main>

    ${renderSiteFooter(`Schema: <code class="mono">${escapeHtml(snapshot.schemaVersion)}</code>`)}
  </div>
</body>
</html>
`;
}
