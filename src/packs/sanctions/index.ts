import type { ZodType } from "zod";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../../tools/registry.js";
import { checkUkEntityCompliance, screenSanctionsBatch, screenSanctionsEntity } from "./engine.js";
import {
  SanctionsScreenBatchInputSchema,
  SanctionsScreenInputSchema,
  UkEntityComplianceInputSchema,
  type SanctionsScreenBatchInput,
  type SanctionsScreenInput,
  type UkEntityComplianceInput,
} from "./schemas.js";

export * from "./schemas.js";
export * from "./matcher.js";
export * from "./engine.js";

export function registerSanctionsPack(
  registry: DeterministicToolRegistry,
  store: ReadOnlySnapshotStore
): void {
  registry.register({
    name: "sanctions_screen_entity",
    title: "UK FCDO & US OFAC Sanctions Screener",
    description:
      "Not a Consumer Reporting Agency (US FCRA 15 U.S.C. § 1681). Deterministically screen an individual, entity, or vessel name against local UK FCDO Sanctions and US OFAC SDN snapshot records using NFKD folding, token sorting, Levenshtein, and Jaro-Winkler similarity.",
    priceUsd: 0.03,
    packId: "sanctions",
    inputSchema: SanctionsScreenInputSchema as unknown as ZodType<SanctionsScreenInput>,
    execute: (input) => screenSanctionsEntity(store, input),
  });

  registry.register({
    name: "sanctions_screen_batch",
    title: "Bulk UK FCDO & US OFAC Sanctions Screener",
    description:
      "Not a Consumer Reporting Agency (US FCRA 15 U.S.C. § 1681). Bulk deterministic UK FCDO and US OFAC SDN screening for up to 25 entity names in one call ($0.75 flat = $0.03/entity at max batch; Stripe MPP and x402 native) with per-entity match capping and deduplication.",
    priceUsd: 0.75,
    packId: "sanctions",
    inputSchema: SanctionsScreenBatchInputSchema as unknown as ZodType<SanctionsScreenBatchInput>,
    execute: (input) => screenSanctionsBatch(store, input),
  });

  registry.register({
    name: "uk_entity_compliance_check",
    title: "UK Companies House & Sanctions Compliance Check",
    description:
      "[Preview — sample UK companies dataset] Not a Consumer Reporting Agency (US FCRA 15 U.S.C. § 1681). Cross-check a UK Companies House entity and optional officers against the full live UK FCDO and US OFAC sanctions lists and preview sample statutory insolvency/status flags, returning a deterministic PASS, REVIEW, or BLOCK decision.",
    priceUsd: 0.07,
    packId: "sanctions",
    coverageTier: "preview_sample",
    inputSchema: UkEntityComplianceInputSchema as unknown as ZodType<UkEntityComplianceInput>,
    execute: (input) => checkUkEntityCompliance(store, input),
  });
}
