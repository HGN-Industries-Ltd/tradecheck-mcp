import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../../tools/registry.js";
import { evaluateClassARearExtension, evaluateOutbuildingAndLoft } from "./engine.js";
import {
  GpdoClassAInputSchema,
  GpdoOutbuildingLoftInputSchema,
  type GpdoClassAInput,
  type GpdoOutbuildingLoftInput,
  type GpdoVerdictOutput,
} from "./schemas.js";

export function registerPlanningPack(
  registry: DeterministicToolRegistry,
  store: ReadOnlySnapshotStore
): void {
  registry.register<GpdoClassAInput, GpdoVerdictOutput>({
    name: "gpdo_class_a_rear_extension",
    title: "England GPDO Class A Rear Extension Check",
    description:
      "Deterministic England GPDO 2015 (SI 2015/596 Schedule 2, Part 1, Class A) rear and side extension permitted development and Prior Approval calculator.",
    priceUsd: 0.03,
    packId: "planning",
    inputSchema: GpdoClassAInputSchema,
    execute: (input) => evaluateClassARearExtension(store, input),
  });

  registry.register<GpdoOutbuildingLoftInput, GpdoVerdictOutput>({
    name: "gpdo_outbuilding_and_loft_check",
    title: "England GPDO Outbuilding & Loft Check",
    description:
      "Deterministic England GPDO 2015 (SI 2015/596 Schedule 2, Part 1, Class E outbuildings and Class B roof/loft additions) statutory compliance engine.",
    priceUsd: 0.06,
    packId: "planning",
    inputSchema: GpdoOutbuildingLoftInputSchema,
    execute: (input) => evaluateOutbuildingAndLoft(store, input),
  });
}

export * from "./engine.js";
export * from "./schemas.js";
