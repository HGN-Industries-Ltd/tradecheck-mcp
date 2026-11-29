import type { ZodType } from "zod";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../../tools/registry.js";
import { checkUkEntityCompliance, screenSanctionsEntity } from "./engine.js";
import {
  SanctionsScreenInputSchema,
  UkEntityComplianceInputSchema,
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
    description:
      "Deterministically screen an individual, entity, or vessel name against local UK FCDO Sanctions and US OFAC SDN snapshot records using NFKD folding, token sorting, Levenshtein, and Jaro-Winkler similarity.",
    priceUsd: 0.03,
    packId: "sanctions",
    inputSchema: SanctionsScreenInputSchema as unknown as ZodType<SanctionsScreenInput>,
    execute: (input) => screenSanctionsEntity(store, input),
  });

  registry.register({
    name: "uk_entity_compliance_check",
    description:
      "Cross-check a UK Companies House entity and optional officers against UK FCDO and US OFAC sanctions lists and statutory insolvency/status flags, returning a deterministic PASS, REVIEW, or BLOCK decision.",
    priceUsd: 0.07,
    packId: "sanctions",
    inputSchema: UkEntityComplianceInputSchema as unknown as ZodType<UkEntityComplianceInput>,
    execute: (input) => checkUkEntityCompliance(store, input),
  });
}
