import { z, type ZodType } from "zod";
import type { AppConfig } from "../config.js";
import type { SnapshotManifest } from "../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../tools/registry.js";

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
  const cacheKey = `${snapshot.schemaVersion}|${snapshot.builtAtUtc}|${snapshot.sqliteSha256}|${registry.listNames().length}`;
  let byRegistry = llmsTxtRenderCache.get(config);
  const existing = byRegistry?.get(registry);
  if (existing && existing.cacheKey === cacheKey) {
    return existing.rendered;
  }

  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const lines: string[] = [
    "# TradeCheck MCP — Deterministic UK & Global Trade Compliance MCP Server",
    "",
    "> Operated by HGN Industries Ltd. 100% deterministic, zero-LLM execution path backed by verified read-only SQLite snapshots.",
    "",
    "## Service Metadata",
    `- **Base URL:** ${baseUrl}`,
    `- **Region:** ${config.GCP_REGION}`,
    `- **Active Packs:** ${config.ACTIVE_PACKS.join(", ")}`,
    `- **Snapshot Schema:** ${snapshot.schemaVersion}`,
    `- **Snapshot Built (UTC):** ${snapshot.builtAtUtc}`,
    `- **Snapshot SHA-256:** ${snapshot.sqliteSha256}`,
    "",
    "## Endpoints",
    `- \`GET ${baseUrl}/\` — Human-readable service overview, tool catalog & MCP client quickstart`,
    `- \`GET ${baseUrl}/try\` — Interactive browser sandbox (zero-JS live compliance checks, 5 free calls/day)`,
    `- \`GET ${baseUrl}/uk-cbam-2027\` — UK CBAM 2027 statutory CN code scope & embedded emissions checker (570 HMRC Force-of-Law codes)`,
    `- \`GET ${baseUrl}/privacy\` — Privacy Policy & zero-PII data handling notice (HGN Industries Ltd)`,
    `- \`GET ${baseUrl}/health\` — Unauthenticated liveness & snapshot checksum metadata`,
    `- \`GET ${baseUrl}/llms.txt\` — Machine-readable discovery manifest (Stripe Directory & agent hosts)`,
    `- \`POST ${baseUrl}/mcp\` — Streamable HTTP MCP transport (\`initialize\`, \`ping\`, \`tools/list\` are free; \`tools/call\` is payment-gated via HTTP 402)`,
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
      `- **Free Trial Sandbox (No Card Required):** Send \`Authorization: Bearer tradecheck_trial\` for up to ${config.FREE_TRIAL_DAILY_LIMIT} free single-item tool calls/day per IP (< $0.50 tools only). Unauthenticated \`tools/call\` requests always return standard HTTP 402 challenges for x402 & Stripe MPP agents.`
    );
  }
  if (config.MCP_MARKETPLACE_API_KEY) {
    rails.push(
      `- **MCP Marketplace License Key:** Send \`x-mcp-license-key\` header ($29/mo subscription tier for 1,500 calls/mo, 85% rev share).`
    );
  }
  if (rails.length === 0) {
    rails.push(
      `- **Development Mode:** Configure \`X402_RECEIVER_ADDRESS\`, \`STRIPE_PROFILE_ID\`, \`API_KEY_STORE_MODE\`, or \`MCP_MARKETPLACE_API_KEY\` to advertise active production rails.`
    );
  }
  lines.push(...rails, "", "## Deterministic Tools");

  for (const tool of registry.listTools()) {
    const required = getCachedRequiredFields(tool.inputSchema);
    const reqSummary = required.length > 0 ? required.join(", ") : "see tools/list schema";
    lines.push(
      `### \`${tool.name}\` ($${tool.priceUsd.toFixed(2)} USD/call | pack: \`${tool.packId}\`)`,
      `- **Description:** ${tool.description}`,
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
