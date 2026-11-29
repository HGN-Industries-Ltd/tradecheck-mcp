import { describe, expect, it } from "vitest";
import { ALL_PACK_IDS, ReadOnlySnapshotStore, composeRegistry } from "../src/index.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("composeRegistry", () => {
  it("registers all 8 deterministic tools when all 4 packs are active", () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(ALL_PACK_IDS, store);
      expect(registry.listNames()).toEqual([
        "freight_landed_cost",
        "gpdo_class_a_rear_extension",
        "gpdo_outbuilding_and_loft_check",
        "sanctions_screen_entity",
        "tariff_lookup",
        "uk_entity_compliance_check",
        "validate_fhir_ukcore",
        "validate_openapi_31",
      ]);
      expect(registry.listTools()).toHaveLength(8);
    } finally {
      store.close();
    }
  });

  it("registers only selected packs for per-subdomain deployments", () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const tariffOnly = composeRegistry(["tariff"], store);
      expect(tariffOnly.listNames()).toEqual(["freight_landed_cost", "tariff_lookup"]);

      const planningAndSanctions = composeRegistry(["planning", "sanctions"], store);
      expect(planningAndSanctions.listNames()).toEqual([
        "gpdo_class_a_rear_extension",
        "gpdo_outbuilding_and_loft_check",
        "sanctions_screen_entity",
        "uk_entity_compliance_check",
      ]);
    } finally {
      store.close();
    }
  });
});
