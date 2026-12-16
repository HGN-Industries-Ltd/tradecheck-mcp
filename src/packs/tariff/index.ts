import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../../tools/registry.js";
import {
  CurrencyMismatchError,
  calculateFreightLandedCost,
  calculateFreightLandedCostBatch,
  lookupTariff,
  lookupTariffBatch,
} from "./engine.js";
import {
  FreightLandedCostBatchInputSchema,
  FreightLandedCostBatchItemResultSchema,
  FreightLandedCostBatchOutputSchema,
  FreightLandedCostInputSchema,
  FreightLandedCostOutputSchema,
  MAX_FREIGHT_LANDED_COST_BATCH_ITEMS,
  MAX_TARIFF_LOOKUP_BATCH_ITEMS,
  TariffLookupBatchInputSchema,
  TariffLookupBatchItemResultSchema,
  TariffLookupBatchOutputSchema,
  TariffLookupInputSchema,
  TariffLookupOutputSchema,
  TariffRemedySchema,
  type FreightLandedCostBatchInput,
  type FreightLandedCostBatchItemResult,
  type FreightLandedCostBatchOutput,
  type FreightLandedCostInput,
  type FreightLandedCostOutput,
  type TariffLookupBatchInput,
  type TariffLookupBatchItemResult,
  type TariffLookupBatchOutput,
  type TariffLookupInput,
  type TariffLookupOutput,
  type TariffRemedy,
} from "./schemas.js";

export {
  CurrencyMismatchError,
  FreightLandedCostBatchInputSchema,
  FreightLandedCostBatchItemResultSchema,
  FreightLandedCostBatchOutputSchema,
  FreightLandedCostInputSchema,
  FreightLandedCostOutputSchema,
  MAX_FREIGHT_LANDED_COST_BATCH_ITEMS,
  MAX_TARIFF_LOOKUP_BATCH_ITEMS,
  TariffLookupBatchInputSchema,
  TariffLookupBatchItemResultSchema,
  TariffLookupBatchOutputSchema,
  TariffLookupInputSchema,
  TariffLookupOutputSchema,
  TariffRemedySchema,
  calculateFreightLandedCost,
  calculateFreightLandedCostBatch,
  lookupTariff,
  lookupTariffBatch,
  type FreightLandedCostBatchInput,
  type FreightLandedCostBatchItemResult,
  type FreightLandedCostBatchOutput,
  type FreightLandedCostInput,
  type FreightLandedCostOutput,
  type TariffLookupBatchInput,
  type TariffLookupBatchItemResult,
  type TariffLookupBatchOutput,
  type TariffLookupInput,
  type TariffLookupOutput,
  type TariffRemedy,
};

export function registerTariffPack(
  registry: DeterministicToolRegistry,
  store: ReadOnlySnapshotStore
): void {
  registry.register<TariffLookupInput, TariffLookupOutput>({
    name: "tariff_lookup",
    title: "UK & US Customs Tariff Lookup",
    description:
      "[Preview — sample dataset: 4 UK & 4 US benchmark codes] Not a licensed customs broker (19 U.S.C. § 1641; CBP Ruling H290535); deterministic lookup on user-supplied UK Global Online Tariff (10-digit commodity) and USITC HTS codes returning MFN duty, VAT, preferential rates, and Section 301/232 remedies.",
    priceUsd: 0.03,
    packId: "tariff",
    coverageTier: "preview_sample",
    inputSchema: TariffLookupInputSchema,
    precheck: (input) => {
      if (input.jurisdiction === "GB") {
        store.getUkCommodity(input.code);
      } else {
        store.getUsHts(input.code);
      }
    },
    execute: (input) => lookupTariff(store, input),
  });

  registry.register<FreightLandedCostInput, FreightLandedCostOutput>({
    name: "freight_landed_cost",
    title: "UK & US Freight Landed Cost Calculator",
    description:
      "[Preview — sample dataset: 4 UK & 4 US benchmark codes] Not a licensed customs broker (19 U.S.C. § 1641; CBP Ruling H290535); deterministic landed cost arithmetic on user-supplied commodity/HTS codes covering CIF/FOB valuation, £135 UK de minimis, VAT, preferential rates, Section 301/232 stacking, US MPF, and Ocean HMF.",
    priceUsd: 0.07,
    packId: "tariff",
    coverageTier: "preview_sample",
    inputSchema: FreightLandedCostInputSchema,
    precheck: (input) => {
      if ((input.destination === "GB" && input.currency !== "GBP") || (input.destination === "US" && input.currency !== "USD")) {
        throw new CurrencyMismatchError(input.destination, input.currency);
      }
      if (input.destination === "GB") {
        store.getUkCommodity(input.code);
      } else {
        store.getUsHts(input.code);
      }
    },
    execute: (input) => calculateFreightLandedCost(store, input),
  });

  registry.register<TariffLookupBatchInput, TariffLookupBatchOutput>({
    name: "tariff_lookup_batch",
    title: "Bulk UK & US Customs Tariff Lookup",
    description:
      "[Preview — sample dataset: 4 UK & 4 US benchmark codes] Not a licensed customs broker (19 U.S.C. § 1641); bulk deterministic UK Global Online Tariff and USITC HTS lookup on user-supplied commodity codes for up to 25 codes in one call ($0.75 flat = $0.03/code at max batch; Stripe MPP and x402 native).",
    priceUsd: 0.75,
    packId: "tariff",
    coverageTier: "preview_sample",
    inputSchema: TariffLookupBatchInputSchema,
    execute: (input) => lookupTariffBatch(store, input),
  });

  registry.register<FreightLandedCostBatchInput, FreightLandedCostBatchOutput>({
    name: "freight_landed_cost_batch",
    title: "Bulk UK & US Freight Landed Cost Calculator",
    description:
      "[Preview — sample dataset: 4 UK & 4 US benchmark codes] Not a licensed customs broker (19 U.S.C. § 1641); bulk deterministic UK/US landed cost arithmetic on user-supplied codes for up to 20 shipments in one call ($1.00 flat = $0.05/shipment at max batch; Stripe MPP and x402 native) with per-row error isolation.",
    priceUsd: 1.0,
    packId: "tariff",
    coverageTier: "preview_sample",
    inputSchema: FreightLandedCostBatchInputSchema,
    execute: (input) => calculateFreightLandedCostBatch(store, input),
  });
}
