import type { PackId } from "../config.js";
import type { ReadOnlySnapshotStore } from "../storage/snapshot_store.js";
import { DeterministicToolRegistry } from "../tools/registry.js";
import { registerAmlPack } from "./aml/index.js";
import { registerCbamPack } from "./cbam/index.js";
import { registerExportControlPack } from "./export_control/index.js";
import { registerPlanningPack } from "./planning/index.js";
import { registerSanctionsPack } from "./sanctions/index.js";
import { registerTariffPack } from "./tariff/index.js";
import { registerValidatePack } from "./validate/index.js";

const PACK_REGISTRARS: Readonly<
  Record<PackId, (registry: DeterministicToolRegistry, store: ReadOnlySnapshotStore) => void>
> = {
  tariff: registerTariffPack,
  validate: registerValidatePack,
  sanctions: registerSanctionsPack,
  planning: registerPlanningPack,
  cbam: registerCbamPack,
  aml: registerAmlPack,
  export_control: registerExportControlPack,
};

export function composeRegistry(
  activePacks: readonly PackId[],
  store: ReadOnlySnapshotStore
): DeterministicToolRegistry {
  const registry = new DeterministicToolRegistry();
  for (const packId of activePacks) {
    PACK_REGISTRARS[packId](registry, store);
  }
  return registry;
}
