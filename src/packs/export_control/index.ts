import type { ZodType } from "zod";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../../tools/registry.js";
import {
  lookupExportControl,
  screenExportControl,
  screenExportControlBatch,
} from "./engine.js";
import {
  ExportControlBatchScreenInputSchema,
  ExportControlLookupInputSchema,
  ExportControlScreenInputSchema,
  type ExportControlBatchScreenInput,
  type ExportControlLookupInput,
  type ExportControlScreenInput,
} from "./schemas.js";

export * from "./schemas.js";
export * from "./engine.js";

export function registerExportControlPack(
  registry: DeterministicToolRegistry,
  store: ReadOnlySnapshotStore
): void {
  registry.register({
    name: "export_control_lookup",
    title: "UK & EU Dual-Use & Military List Lookup",
    description:
      "Deterministic lookup across Regulation (EU) 2021/821 Annex I Dual-Use Categories 0-9 and UK Export Control Order 2008 Schedule 2 (UK Military List) entries by control code, category, or keyword.",
    priceUsd: 0.05,
    packId: "export_control",
    inputSchema:
      ExportControlLookupInputSchema as unknown as ZodType<ExportControlLookupInput>,
    execute: (input) => lookupExportControl(store, input),
  });

  registry.register({
    name: "export_control_screen",
    title: "Strategic Export Control & Destination Embargo Screen",
    description:
      "Deterministic strategic export screening cross-referencing destination UK arms embargoes, Russia/Belarus dual-use bans, and OFAC embargoes against exact control codes and indicative TARIC CN correlations.",
    priceUsd: 0.07,
    packId: "export_control",
    inputSchema:
      ExportControlScreenInputSchema as unknown as ZodType<ExportControlScreenInput>,
    execute: (input) => screenExportControl(store, input),
  });

  registry.register({
    name: "export_control_batch_screen",
    title: "Bulk Strategic Export Control & Embargo Screen",
    description:
      "Bulk deterministic strategic export control and destination embargo screening for up to 25 items in one call ($0.75 flat).",
    priceUsd: 0.75,
    packId: "export_control",
    inputSchema:
      ExportControlBatchScreenInputSchema as unknown as ZodType<ExportControlBatchScreenInput>,
    execute: (input) => screenExportControlBatch(store, input),
  });
}
