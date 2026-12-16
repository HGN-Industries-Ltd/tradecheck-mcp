import { z, type ZodType } from "zod";
import {
  CORPORATE_DISCLOSURE,
  CUSTOMS_NON_BROKER_NOTICE,
  FATF_CITATION,
  FATF_VERBATIM_ADAPTATION_DISCLAIMER,
  FCRA_NON_CRA_NOTICE,
  OGL_V3_ATTRIBUTIONS,
  SNOMED_NON_CLINICAL_NOTICE,
} from "../compliance/attributions.js";
import type { AppConfig } from "../config.js";
import type { SnapshotManifest } from "../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../tools/registry.js";
import {
  buildMcpToolDescriptor,
  computeToolsListDigestFromDescriptors,
} from "./mcp_adapter.js";

function extractRequiredFields(schema: unknown): string[] {
  if (typeof schema === "object" && schema !== null && "required" in schema) {
    const req = (schema as { required?: unknown }).required;
    if (Array.isArray(req)) {
      return req.filter((item): item is string => typeof item === "string");
    }
  }
  return [];
}

const requiredFieldsCache = new WeakMap<object, readonly string[]>();
const llmsTxtRenderCache = new WeakMap<
  AppConfig,
  WeakMap<DeterministicToolRegistry, { readonly cacheKey: string; readonly rendered: string }>
>();

function getCachedRequiredFields(inputSchema: ZodType<unknown>): readonly string[] {
  const cached = requiredFieldsCache.get(inputSchema);
  if (cached) {
    return cached;
  }
  const jsonSchema = z.toJSONSchema(inputSchema, { target: "draft-7" });
  const required = extractRequiredFields(jsonSchema);
  requiredFieldsCache.set(inputSchema, required);
  return required;
}

export function renderLlmsTxt(
  config: AppConfig,
  registry: DeterministicToolRegistry,
  snapshot: SnapshotManifest
): string {
  const cacheKey = `${snapshot.schemaVersion}|${snapshot.builtAtUtc}|${snapshot.sqliteSha256}|${registry.listNames().length}|${config.FREE_TRIAL_DAILY_LIMIT}`;
  let byRegistry = llmsTxtRenderCache.get(config);
  const existing = byRegistry?.get(registry);
  if (existing && existing.cacheKey === cacheKey) {
    return existing.rendered;
  }

  const tools = registry.listTools();
  const toolsListSha256 = computeToolsListDigestFromDescriptors(tools.map(buildMcpToolDescriptor));
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const tryTrialSuffix =
    config.FREE_TRIAL_DAILY_LIMIT > 0
      ? `, ${config.FREE_TRIAL_DAILY_LIMIT} free calls/day`
      : "";
  const rc = snapshot.rowCounts ?? {};
  const lines: string[] = [
    "# Tariffbench MCP — Deterministic UK & Global Trade Compliance MCP Server",
    "",
    "> Operated by HGN Industries Ltd (Registered in Scotland, Company No. SC910709). 100% deterministic, zero-LLM execution path backed by verified read-only SQLite snapshots.",
    "",
    "## Service Metadata",
    `- **Operator:** ${CORPORATE_DISCLOSURE}`,
    `- **Base URL:** ${baseUrl}`,
    `- **Region:** ${config.GCP_REGION}`,
    `- **Active Packs:** ${config.ACTIVE_PACKS.join(", ")}`,
    `- **Snapshot Schema:** ${snapshot.schemaVersion}`,
    `- **Snapshot Built (UTC):** ${snapshot.builtAtUtc}`,
    `- **Snapshot SHA-256:** ${snapshot.sqliteSha256}`,
    `- **Tools List SHA-256:** ${toolsListSha256}`,
    "",
    "## Dataset Coverage",
    `- **Production Datasets (Live Full Coverage):** UK CBAM 2027 HMRC CN Rules (${rc["cbam_cn_rules"] ?? 0} rows), UK FCDO & US OFAC Sanctions (${rc["sanctions_entries"] ?? 0} entries / ${rc["sanctions_aliases"] ?? 0} aliases), AML Country & Corridor Risk (${rc["aml_country_risk"] ?? 0} countries), Dual-Use Export Control (${rc["export_control_entries"] ?? 0} entries / ${rc["export_control_cn_correlations"] ?? 0} CN correlations), OpenAPI 3.1 & NHS FHIR UK Core (${rc["validation_rule_packs"] ?? 0} rule packs), England GPDO Statutory Rules (${rc["gpdo_statutory_rules"] ?? 0} classes).`,
    `- **Preview (sample dataset):** UK/US Tariff & Landed Cost benchmarks (${rc["uk_tariff_commodities"] ?? 0} UK commodities, ${rc["us_hts_commodities"] ?? 0} US HTS codes, ${rc["us_trade_remedies"] ?? 0} Section 301/232 remedies) and Companies House local entity rows (${rc["uk_companies"] ?? 0} UK companies for \`uk_entity_compliance_check\`, paired with full live sanctions screening). Unlisted lookup keys return deterministic \`SnapshotMissError\` without billing paid credits or free-trial quota.`,
    "",
    "## Endpoints",
    `- \`GET ${baseUrl}/\` — Human-readable service overview, tool catalog & MCP client quickstart`,
    `- \`GET ${baseUrl}/try\` — Interactive browser sandbox (zero-JS live compliance checks${tryTrialSuffix})`,
    `- \`GET ${baseUrl}/uk-cbam-2027\` — UK CBAM 2027 statutory CN code scope & embedded emissions checker (570 HMRC Force-of-Law codes)`,
    `- \`GET ${baseUrl}/status\` — Human-readable operational status, snapshot SHA-256 & dataset coverage`,
    `- \`GET ${baseUrl}/privacy\` — Privacy Policy & UK GDPR notice (HGN Industries Ltd, SC910709)`,
    `- \`GET ${baseUrl}/terms\` — Terms of Service, plan metering & governing law (Scots law)`,
    `- \`GET ${baseUrl}/refunds\` — Refund, cancellation & zero-billing precheck policy`,
    `- \`GET ${baseUrl}/support\` — Support hours, API key recovery & live status diagnostics`,
    `- \`GET ${baseUrl}/checkout\` — Pre-checkout B2B attestation gate for Pro Monthly & Credit Pack`,
    `- \`GET ${baseUrl}/billing\` — 1-click online subscription management & Stripe Customer Portal cancellation`,
    `- \`GET ${baseUrl}/.well-known/oauth-protected-resource\` — RFC 9728 OAuth 2.1 Protected Resource Metadata (MCP 2026-07-28 spec)`,
    `- \`GET ${baseUrl}/health\` — Unauthenticated liveness & snapshot checksum metadata`,
    `- \`GET ${baseUrl}/ready\` — Unauthenticated readiness check (returns 503 while draining)`,
    `- \`GET ${baseUrl}/llms.txt\` — Machine-readable discovery manifest (Stripe Directory & agent hosts)`,
    `- \`POST ${baseUrl}/mcp\` — Streamable HTTP MCP transport (\`initialize\`, \`ping\`, \`tools/list\` are free; \`tools/call\` is payment-gated via HTTP 402)`,
    "",
    "## Regulatory Boundaries & Open Data Attributions",
    `- **US 19 U.S.C. § 1641 (Customs-Business Boundary):** ${CUSTOMS_NON_BROKER_NOTICE}`,
    `- **US FCRA (15 U.S.C. § 1681):** ${FCRA_NON_CRA_NOTICE}`,
    `- **NHS FHIR & SNOMED CT Licensing:** ${SNOMED_NON_CLINICAL_NOTICE} ${OGL_V3_ATTRIBUTIONS.nhsEngland}`,
    `- **UK Public Sector Data (OGL v3.0):** ${OGL_V3_ATTRIBUTIONS.hmrc} ${OGL_V3_ATTRIBUTIONS.fcdo} ${OGL_V3_ATTRIBUTIONS.companiesHouse} ${OGL_V3_ATTRIBUTIONS.gpdo}`,
    `- **FATF Attribution (CC BY 4.0):** ${FATF_CITATION}. ${FATF_VERBATIM_ADAPTATION_DISCLAIMER}`,
    `- **Zero Cookies & DUAA 2025:** Zero cookies/trackers; DUAA 2025 30-day complaints procedure & stop-the-clock DSAR workflow published at ${baseUrl}/privacy.`,
    "",
    "## Payment Rails (HTTP 402 on `tools/call`)",
  ];

  const rails: string[] = [];
  if (config.X402_RECEIVER_ADDRESS) {
    rails.push(
      `- **x402 (Crypto Micropayments):** USDC on \`${config.X402_NETWORK}\` to \`${config.X402_RECEIVER_ADDRESS}\` via facilitator \`${config.X402_FACILITATOR_URL}\`. Handshake headers: \`PAYMENT-REQUIRED\` -> \`PAYMENT-SIGNATURE\` -> \`PAYMENT-RESPONSE\`.`
    );
  }
  if (config.STRIPE_PROFILE_ID) {
    const tempoNote = config.STRIPE_TEMPO_DEPOSIT_ADDRESS
      ? ` Stripe Tempo stablecoin micropayments enabled from $0.01 USD (exact per-call pricing; deposit \`${config.STRIPE_TEMPO_DEPOSIT_ADDRESS}\`).`
      : "";
    const checkoutNote = config.STRIPE_CHECKOUT_URL
      ? ` Browser requests (\`Accept: text/html\`) redirect to \`${config.STRIPE_CHECKOUT_URL}\`.`
      : "";
    rails.push(
      `- **Stripe Machine Payments Protocol (MPP):** Profile \`${config.STRIPE_PROFILE_ID}\` ($0.50 USD minimum per card charge; use bulk tools at $0.75-$1.00 or x402 for $0.03-$0.07 micropayments).${tempoNote} Handshake headers: \`WWW-Authenticate\` (Shared Payment Token) -> \`Authorization\` -> \`Payment-Receipt\`.${checkoutNote}`
    );
  }
  if (config.API_KEY_STORE_MODE !== "disabled") {
    const checkoutOptions: string[] = [];
    if (config.STRIPE_CHECKOUT_URL) {
      checkoutOptions.push(`$29/mo Pro (1,500 calls/mo): \`${config.STRIPE_CHECKOUT_URL}\``);
    }
    if (config.STRIPE_CREDIT_PACK_URL) {
      checkoutOptions.push(`$10 Credit Pack (250 calls): \`${config.STRIPE_CREDIT_PACK_URL}\``);
    }
    const checkoutSummary =
      checkoutOptions.length > 0 ? ` Instant checkout: ${checkoutOptions.join(" | ")}.` : "";
    rails.push(
      `- **Bearer API Key (Auto-Provisioned):** Send \`Authorization: Bearer pmcp_live_...\` (1 call per single tool, 10 calls per bulk/batch tool).${checkoutSummary}`
    );
  }
  if (config.FREE_TRIAL_DAILY_LIMIT > 0) {
    rails.push(
      `- **Free Trial Sandbox (No Card Required):** Send \`Authorization: Bearer tariffbench_trial\` for up to ${config.FREE_TRIAL_DAILY_LIMIT} free single-item tool calls/day per IP (< $0.50 tools only). Unauthenticated \`tools/call\` requests always return standard HTTP 402 challenges for x402 & Stripe MPP agents.`
    );
  }
  if (config.MCP_MARKETPLACE_API_KEY) {
    rails.push(
      `- **MCP Marketplace License Key:** Send \`x-mcp-license-key\` header ($29/mo subscription tier for 1,500 calls/mo).`
    );
  }
  if (rails.length === 0) {
    rails.push(
      `- **Development Mode:** Configure \`X402_RECEIVER_ADDRESS\`, \`STRIPE_PROFILE_ID\`, \`API_KEY_STORE_MODE\`, or \`MCP_MARKETPLACE_API_KEY\` to advertise active production rails.`
    );
  }
  lines.push(...rails, "", "## Deterministic Tools");

  for (const tool of tools) {
    const required = getCachedRequiredFields(tool.inputSchema);
    const reqSummary = required.length > 0 ? required.join(", ") : "see tools/list schema";
    lines.push(
      `### \`${tool.name}\` ($${tool.priceUsd.toFixed(2)} USD/call | pack: \`${tool.packId}\`)`,
      `- **Description:** ${tool.description}`,
      ...(tool.coverageTier === "preview_sample"
        ? [`- **Coverage:** Preview (sample dataset)`]
        : []),
      `- **Required Inputs:** \`${reqSummary}\``,
      ""
    );
  }

  const rendered = lines.join("\n").trimEnd() + "\n";
  if (!byRegistry) {
    byRegistry = new WeakMap();
    llmsTxtRenderCache.set(config, byRegistry);
  }
  byRegistry.set(registry, { cacheKey, rendered });
  return rendered;
}
