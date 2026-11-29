import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../../tools/registry.js";
import {
  CurrencyMismatchError,
  calculateFreightLandedCost,
  lookupTariff,
} from "./engine.js";
import {
  FreightLandedCostInputSchema,
  FreightLandedCostOutputSchema,
  TariffLookupInputSchema,
  TariffLookupOutputSchema,
  TariffRemedySchema,
  type FreightLandedCostInput,
  type FreightLandedCostOutput,
  type TariffLookupInput,
  type TariffLookupOutput,
  type TariffRemedy,
} from "./schemas.js";

export {
  CurrencyMismatchError,
  FreightLandedCostInputSchema,
  FreightLandedCostOutputSchema,
  TariffLookupInputSchema,
  TariffLookupOutputSchema,
  TariffRemedySchema,
  calculateFreightLandedCost,
  lookupTariff,
  type FreightLandedCostInput,
  type FreightLandedCostOutput,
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
    description:
      "Deterministic UK Global Online Tariff (10-digit commodity) and USITC HTS lookup returning MFN duty, VAT, preferential rates, and Section 301/232 remedies.",
    priceUsd: 0.03,
    packId: "tariff",
    inputSchema: TariffLookupInputSchema,
    execute: (input) => lookupTariff(store, input),
  });

  registry.register<FreightLandedCostInput, FreightLandedCostOutput>({
    name: "freight_landed_cost",
    description:
      "Deterministic UK/US landed cost calculator in integer minor units covering CIF/FOB valuation, £135 UK de minimis, VAT, preferential rates, Section 301/232 stacking, US MPF, and Ocean HMF.",
    priceUsd: 0.07,
    packId: "tariff",
    inputSchema: FreightLandedCostInputSchema,
    execute: (input) => calculateFreightLandedCost(store, input),
  });
}
