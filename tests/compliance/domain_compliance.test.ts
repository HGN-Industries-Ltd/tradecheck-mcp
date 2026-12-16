import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import { SnomedTerritoryLicenseError } from "../../src/compliance/attributions.js";
import { InMemoryApiKeyStore } from "../../src/payments/api_key_store.js";
import { AppendOnlySettlementLedger } from "../../src/payments/ledger.js";
import { createHybridPaymentGate } from "../../src/payments/middleware.js";
import { createPaidMcpHttpServer } from "../../src/server/http_server.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("Domain compliance & regulatory attributions (COMP-TC-27..31)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("COMP-TC-27: enforces 19 U.S.C. § 1641 non-broker & preview dataset disclosures on tariff and entity tools", async () => {
    const config = loadConfig({ NODE_ENV: "test", HTTP_MAX_RETRIES: "0", ACTIVE_PACKS: "all" });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(config.ACTIVE_PACKS, store);
      const tariffTool = registry.getTool("tariff_lookup");
      const freightTool = registry.getTool("freight_landed_cost");
      const ukEntityTool = registry.getTool("uk_entity_compliance_check");

      expect(tariffTool.description).toContain("Not a licensed customs broker");
      expect(tariffTool.description).toContain("19 U.S.C. § 1641");
      expect(freightTool.description).toContain("19 U.S.C. § 1641");
      expect(ukEntityTool.coverageTier).toBe("preview_sample");
      expect(ukEntityTool.description).toContain("preview sample");

      const tariffRes = (await registry.invoke("tariff_lookup", {
        jurisdiction: "GB",
        code: "3209100000",
      })) as Record<string, unknown>;
      expect(tariffRes["coverageTier"]).toBe("preview_sample");
      expect(String(tariffRes["complianceNotice"])).toContain("not a licensed customs broker");
      expect(String(tariffRes["complianceNotice"])).toContain("19 U.S.C. § 1641");
      expect(tariffRes["snapshotSha256"]).toBe(store.getMetadata().sqliteSha256);
      expect(tariffRes["snapshotBuiltAtUtc"]).toBe(store.getMetadata().builtAtUtc);
      expect(String(tariffRes["attributionNotice"])).toContain("Open Government Licence v3.0");

      const freightRes = (await registry.invoke("freight_landed_cost", {
        originIso2: "CN",
        destination: "US",
        code: "8517.13.00.00",
        customsValue: 1000,
        freightCost: 50,
        insuranceCost: 10,
        currency: "USD",
        incoterm: "FOB",
        transportMode: "OCEAN",
      })) as Record<string, unknown>;
      expect(freightRes["coverageTier"]).toBe("preview_sample");
      expect(String(freightRes["complianceNotice"])).toContain("19 U.S.C. § 1641");
      expect(freightRes["snapshotBuiltAtUtc"]).toBe(store.getMetadata().builtAtUtc);
    } finally {
      store.close();
    }
  });

  it("COMP-TC-29: embeds FATF CC BY 4.0 citation, verbatim disclaimer, and OGL v3.0 attributions across packs", async () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(["aml", "cbam", "planning", "export_control"], store);
      const amlTool = registry.getTool("aml_country_risk");
      expect(amlTool.description).toContain("FATF (Oct 2026)");
      expect(amlTool.description).toContain("This is an adaptation of an original work by the Financial Action Task Force (FATF).");

      const amlRes = (await registry.invoke("aml_country_risk", { countryIso2: "IR" })) as Record<
        string,
        unknown
      >;
      expect(String(amlRes["fatfCitation"])).toContain("FATF (Oct 2026)");
      expect(amlRes["fatfAdaptationDisclaimer"]).toBe(
        "This is an adaptation of an original work by the Financial Action Task Force (FATF). The opinions expressed and arguments employed in this adaptation should not be reported as representing the official views of the FATF or of its Members or of its Secretariat."
      );
      expect(amlRes["snapshotBuiltAtUtc"]).toBe(store.getMetadata().builtAtUtc);

      const cbamRes = (await registry.invoke("cbam_scope_check", { cnCode: "25231000" })) as Record<
        string,
        unknown
      >;
      expect(String(cbamRes["attributionNotice"])).toContain("Open Government Licence v3.0");
      expect(cbamRes["ukCbamCommencementDate"]).toBe("2027-01-01");
      expect(cbamRes["snapshotBuiltAtUtc"]).toBe(store.getMetadata().builtAtUtc);

      const gpdoRes = (await registry.invoke("gpdo_class_a_rear_extension", {
        dwellingType: "DETACHED",
        storeys: "SINGLE",
        rearProjectionM: 3,
        maxHeightM: 3.5,
        eavesHeightM: 2.5,
        distanceToBoundaryM: 3,
        existingHouseRidgeHeightM: 8,
        existingHouseEavesHeightM: 5,
        originalCurtilageAreaSqm: 200,
        proposedFootprintSqm: 20,
      })) as Record<string, unknown>;
      expect(String(gpdoRes["attributionNotice"])).toContain("Open Government Licence v3.0");

      const ecRes = (await registry.invoke("export_control_lookup", {
        controlCode: "3A001",
      })) as Record<string, unknown>;
      expect(String(ecRes["attributionNotice"])).toContain("Open Government Licence v3.0");
    } finally {
      store.close();
    }
  });

  it("COMP-TC-30: gates validate_fhir_ukcore to SNOMED International Member Territories and emits non-clinical disclaimer", async () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(["validate"], store);
      const fhirTool = registry.getTool("validate_fhir_ukcore");
      expect(fhirTool.description).toContain("not a medical device");
      expect(fhirTool.description).toContain("SNOMED International Member Territories");

      const gbRes = (await registry.invoke("validate_fhir_ukcore", {
        profile: "FHIR-R4-Base",
        deploymentTerritoryIso2: "UK",
        resource: { resourceType: "Observation", status: "final" },
      })) as Record<string, unknown>;
      expect(gbRes["deploymentTerritoryIso2"]).toBe("GB");
      expect(gbRes["snomedMemberTerritoryVerified"]).toBe(true);
      expect(String(gbRes["complianceNotice"])).toContain("not a medical device");
      expect(String(gbRes["attributionNotice"])).toContain("NHS TRUD UKTC");

      await expect(
        registry.invoke("validate_fhir_ukcore", {
          profile: "FHIR-R4-Base",
          deploymentTerritoryIso2: "JP",
          resource: { resourceType: "Observation", status: "final" },
        })
      ).rejects.toThrow(SnomedTerritoryLicenseError);
    } finally {
      store.close();
    }
  });

  it("COMP-TC-31: includes US FCRA (15 U.S.C. § 1681) non-CRA notices on sanctions & UK entity screening outputs", async () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(["sanctions"], store);
      const screenTool = registry.getTool("sanctions_screen_entity");
      expect(screenTool.description).toContain("15 U.S.C. § 1681");
      expect(screenTool.description).toMatch(/not a Consumer Reporting Agency/i);

      const screenRes = (await registry.invoke("sanctions_screen_entity", {
        queryName: "Nonexistent Entity Name",
      })) as Record<string, unknown>;
      expect(String(screenRes["complianceNotice"])).toContain("15 U.S.C. § 1681");
      expect(String(screenRes["complianceNotice"])).toContain("Consumer Reporting Agency");
      expect(String(screenRes["attributionNotice"])).toContain("Open Government Licence v3.0");

      const entityRes = (await registry.invoke("uk_entity_compliance_check", {
        companyNumber: "00000001",
      })) as Record<string, unknown>;
      expect(entityRes["coverageTier"]).toBe("preview_sample");
      expect(String(entityRes["complianceNotice"])).toContain("15 U.S.C. § 1681");
      expect(entityRes["snapshotBuiltAtUtc"]).toBe(store.getMetadata().builtAtUtc);
    } finally {
      store.close();
    }
  });

  it("COMP-TC-28 & COMP-TC-30: reads 9-column validity_end_date snapshots and never bills Bearer credits on Non-Member SNOMED territory rejection", async () => {
    // Verify 9-column uk_tariff_commodities with populated validity_end_date
    const tmpDir = mkdtempSync(join(tmpdir(), "paidmcp-9col-"));
    tempDirs.push(tmpDir);
    const dbCopy = join(tmpDir, "ninecol.sqlite");
    const manifestCopy = join(tmpDir, "ninecol.manifest.json");
    copyFileSync(FIXTURE_DB, dbCopy);
    const rwDb = new DatabaseSync(dbCopy);
    rwDb.exec("ALTER TABLE uk_tariff_commodities ADD COLUMN validity_end_date TEXT;");
    rwDb.exec("UPDATE uk_tariff_commodities SET validity_end_date = '2026-12-31' WHERE code = '3209100000';");
    rwDb.close();
    const manifestObj = JSON.parse(readFileSync(FIXTURE_MANIFEST, "utf8")) as Record<string, unknown>;
    manifestObj["sqliteSha256"] = createHash("sha256").update(readFileSync(dbCopy)).digest("hex");
    writeFileSync(manifestCopy, JSON.stringify(manifestObj, null, 2), "utf8");
    const nineColStore = ReadOnlySnapshotStore.open(dbCopy, manifestCopy);
    try {
      expect(nineColStore.getUkCommodity("3209100000").validityEndDate).toBe("2026-12-31");
      const nineRegistry = composeRegistry(["tariff"], nineColStore);
      const batchTariff = (await nineRegistry.invoke("tariff_lookup_batch", {
        items: [{ jurisdiction: "GB", code: "3209100000" }],
      })) as Record<string, unknown>;
      expect(batchTariff["coverageTier"]).toBe("preview_sample");
      expect(String(batchTariff["complianceNotice"])).toContain("19 U.S.C. § 1641");
    } finally {
      nineColStore.close();
    }

    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const rec = store.getUkCommodity("3209100000");
      expect(rec.validityEndDate).toBeNull();
      expect(store.getSnapshotMetaValue("schema_version")).toBe("1.0.0");
      expect(store.getSnapshotMetaValue("nonexistent_meta_key")).toBeNull();

      const config = loadConfig({
        NODE_ENV: "test",
        HTTP_MAX_RETRIES: "0",
        ACTIVE_PACKS: "all",
        API_KEY_STORE_MODE: "memory",
      });
      const registry = composeRegistry(config.ACTIVE_PACKS, store);
      const apiKeyStore = new InMemoryApiKeyStore();
      const prov = await apiKeyStore.provisionFromCheckout({
        eventId: "evt_snomed_precheck",
        sessionId: "cs_snomed_precheck",
        tier: "pro_monthly",
        callsToGrant: 1500,
      });
      if (prov.status !== "provisioned") {
        throw new Error("Expected provisioned");
      }
      const ledger = new AppendOnlySettlementLedger({
        gcsWriter: { writeImmutableObject: async () => undefined },
      });
      const paymentGate = createHybridPaymentGate({ config, ledger, apiKeyStore });
      const server = createPaidMcpHttpServer({ config, registry, snapshotStore: store, paymentGate });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${prov.rawKey}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "validate_fhir_ukcore",
              arguments: {
                profile: "FHIR-R4-Base",
                deploymentTerritoryIso2: "JP",
                resource: { resourceType: "Observation", status: "final" },
              },
            },
          }),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("x-tariffbench-billed")).toBe("false");
        const json = (await res.json()) as { result: { isError: boolean } };
        expect(json.result.isError).toBe(true);

        // Precheck on US tariff and GB freight via /mcp paymentGate
        const usTariffRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${prov.rawKey}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "tariff_lookup",
              arguments: { jurisdiction: "US", code: "8517.13.00.00" },
            },
          }),
        });
        expect(usTariffRes.status).toBe(200);
        expect(usTariffRes.headers.get("x-tariffbench-calls-remaining")).toBe("1499");

        const gbFreightRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${prov.rawKey}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "freight_landed_cost",
              arguments: {
                originIso2: "DE",
                destination: "GB",
                code: "3209100000",
                customsValue: 200,
                freightCost: 20,
                insuranceCost: 5,
                currency: "GBP",
                incoterm: "FOB",
                transportMode: "AIR",
              },
            },
          }),
        });
        expect(gbFreightRes.status).toBe(200);
        expect(gbFreightRes.headers.get("x-tariffbench-calls-remaining")).toBe("1498");

        const usFreightMiss = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${prov.rawKey}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "freight_landed_cost",
              arguments: {
                originIso2: "CN",
                destination: "US",
                code: "9999999999",
                customsValue: 200,
                freightCost: 20,
                insuranceCost: 5,
                currency: "USD",
                incoterm: "FOB",
                transportMode: "OCEAN",
              },
            },
          }),
        });
        expect(usFreightMiss.status).toBe(200);
        expect(usFreightMiss.headers.get("x-tariffbench-billed")).toBe("false");
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        );
      }
    } finally {
      store.close();
    }
  });
});
