import type { ZodType } from "zod";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../../tools/registry.js";
import { checkCbamBatch, checkCbamScope, estimateCbamEmissions } from "./engine.js";
import {
  CbamBatchCheckInputSchema,
  CbamEmissionsEstimateInputSchema,
  CbamScopeCheckInputSchema,
  type CbamBatchCheckInput,
  type CbamEmissionsEstimateInput,
  type CbamScopeCheckInput,
} from "./schemas.js";

export * from "./schemas.js";
export * from "./engine.js";

export function registerCbamPack(
  registry: DeterministicToolRegistry,
  store: ReadOnlySnapshotStore
): void {
  registry.register({
    name: "cbam_scope_check",
    title: "UK & EU CBAM CN Code Scope Check",
    description:
      "Deterministic UK CBAM (HMRC Force of Law Notice, 16 Oct 2026) and EU CBAM (Regulation (EU) 2023/956 Annex I) CN code scope check returning sector, HMRC default tCO2e/t value, markup percentage, and EU emissions boundary.",
    priceUsd: 0.05,
    packId: "cbam",
    inputSchema: CbamScopeCheckInputSchema as unknown as ZodType<CbamScopeCheckInput>,
    execute: (input) => checkCbamScope(store, input),
  });

  registry.register({
    name: "cbam_emissions_estimate",
    title: "UK & EU CBAM Embedded Emissions Estimator",
    description:
      "Deterministic CBAM embedded emissions (tCO2e) and net carbon liability calculator using verified actual emissions or official HMRC UK CBAM default values with origin carbon price relief capping.",
    priceUsd: 0.07,
    packId: "cbam",
    inputSchema: CbamEmissionsEstimateInputSchema as unknown as ZodType<CbamEmissionsEstimateInput>,
    execute: (input) => estimateCbamEmissions(store, input),
  });

  registry.register({
    name: "cbam_batch_check",
    title: "Bulk UK & EU CBAM Scope & Emissions Check",
    description:
      "Bulk deterministic UK and EU CBAM scope and default embedded emissions screening for up to 25 CN line items in one call ($0.75 flat).",
    priceUsd: 0.75,
    packId: "cbam",
    inputSchema: CbamBatchCheckInputSchema as unknown as ZodType<CbamBatchCheckInput>,
    execute: (input) => checkCbamBatch(store, input),
  });
}
