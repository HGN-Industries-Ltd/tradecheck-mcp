import type { ZodType } from "zod";
import {
  FATF_CITATION,
  FATF_VERBATIM_ADAPTATION_DISCLAIMER,
} from "../../compliance/attributions.js";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../../tools/registry.js";
import {
  assessAmlCountryRisk,
  assessAmlCountryRiskBatch,
  screenAmlCorridor,
} from "./engine.js";
import {
  AmlCorridorScreenInputSchema,
  AmlCountryRiskBatchInputSchema,
  AmlCountryRiskInputSchema,
  type AmlCorridorScreenInput,
  type AmlCountryRiskBatchInput,
  type AmlCountryRiskInput,
} from "./schemas.js";

export * from "./schemas.js";
export * from "./engine.js";

export function registerAmlPack(
  registry: DeterministicToolRegistry,
  store: ReadOnlySnapshotStore
): void {
  registry.register({
    name: "aml_country_risk",
    title: "FATF, UK MLR & EU AML Country Risk Check",
    description:
      `Deterministic jurisdiction AML & sanctions risk assessment covering FATF Black/Grey Lists (Oct 2026), UK MLR 2017 HRTC (SI 2024/69), EU Non-Cooperative Tax List (Oct 2026), UK/EU arms embargoes, and US OFAC comprehensive embargoes. Source: ${FATF_CITATION}. ${FATF_VERBATIM_ADAPTATION_DISCLAIMER}`,
    priceUsd: 0.04,
    packId: "aml",
    inputSchema: AmlCountryRiskInputSchema as unknown as ZodType<AmlCountryRiskInput>,
    execute: (input) => assessAmlCountryRisk(store, input),
  });

  registry.register({
    name: "aml_corridor_screen",
    title: "Cross-Border Payment & Trade Corridor AML Screen",
    description:
      `Deterministic multi-leg cross-border payment or trade corridor AML/embargo risk screener evaluating origin, up to 5 intermediaries, and destination jurisdictions. Source: ${FATF_CITATION}. ${FATF_VERBATIM_ADAPTATION_DISCLAIMER}`,
    priceUsd: 0.06,
    packId: "aml",
    inputSchema: AmlCorridorScreenInputSchema as unknown as ZodType<AmlCorridorScreenInput>,
    execute: (input) => screenAmlCorridor(store, input),
  });

  registry.register({
    name: "aml_country_risk_batch",
    title: "Bulk Jurisdiction AML & Embargo Risk Screen",
    description:
      `Bulk deterministic AML and country risk screening for up to 25 ISO 3166-1 alpha-2 jurisdictions in one call ($0.75 flat). Source: ${FATF_CITATION}. ${FATF_VERBATIM_ADAPTATION_DISCLAIMER}`,
    priceUsd: 0.75,
    packId: "aml",
    inputSchema: AmlCountryRiskBatchInputSchema as unknown as ZodType<AmlCountryRiskBatchInput>,
    execute: (input) => assessAmlCountryRiskBatch(store, input),
  });
}
