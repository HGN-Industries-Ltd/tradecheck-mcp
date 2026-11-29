import { z } from "zod";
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

export function renderLlmsTxt(
  config: AppConfig,
  registry: DeterministicToolRegistry,
  snapshot: SnapshotManifest
): string {
  const baseUrl = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const lines: string[] = [
    "# PaidMCP — Deterministic UK & Global Compliance MCP Server",
    "",
    "> 100% deterministic, zero-LLM execution path backed by verified read-only SQLite snapshots.",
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
    const checkoutNote = config.STRIPE_CHECKOUT_URL
      ? ` Browser requests (\`Accept: text/html\`) redirect to \`${config.STRIPE_CHECKOUT_URL}\`.`
      : "";
    rails.push(
      `- **Stripe Machine Payments Protocol (MPP):** Profile \`${config.STRIPE_PROFILE_ID}\`. Handshake headers: \`WWW-Authenticate\` (Shared Payment Token) -> \`Authorization\` -> \`Payment-Receipt\`.${checkoutNote}`
    );
  }
  if (config.MCP_MARKETPLACE_API_KEY) {
    rails.push(
      `- **MCP Marketplace License Key:** Send \`x-mcp-license-key\` header ($29/mo subscription tier for 1,500 calls/mo, 85% rev share).`
    );
  }
  if (rails.length === 0) {
    rails.push(
      `- **Development Mode:** Configure \`X402_RECEIVER_ADDRESS\`, \`STRIPE_PROFILE_ID\`, or \`MCP_MARKETPLACE_API_KEY\` to advertise active production rails.`
    );
  }
  lines.push(...rails, "", "## Deterministic Tools");

  for (const tool of registry.listTools()) {
    const jsonSchema = z.toJSONSchema(tool.inputSchema, { target: "draft-7" });
    const required = extractRequiredFields(jsonSchema);
    const reqSummary = required.length > 0 ? required.join(", ") : "see tools/list schema";
    lines.push(
      `### \`${tool.name}\` ($${tool.priceUsd.toFixed(2)} USD/call | pack: \`${tool.packId}\`)`,
      `- **Description:** ${tool.description}`,
      `- **Required Inputs:** \`${reqSummary}\``,
      ""
    );
  }

  return lines.join("\n").trimEnd() + "\n";
}
