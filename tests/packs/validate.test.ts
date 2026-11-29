import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";
import { DeterministicToolRegistry } from "../../src/tools/registry.js";
import {
  registerValidatePack,
  validateNhsNumber,
  ValidateFhirUkCoreOutputSchema,
  ValidateOpenApiOutputSchema,
} from "../../src/packs/validate/index.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

function buildValidOpenApiDoc(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "UK Tariff Quote API",
      version: "1.0.0",
    },
    servers: [{ url: "https://api.example.co.uk/v1" }],
    security: [{ bearerAuth: [] }],
    paths: {
      "/quotes": {
        get: {
          operationId: "listQuotes",
          responses: {
            "200": {
              description: "Success",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/Quote",
                  },
                },
              },
            },
            "400": {
              description: "Bad request",
            },
          },
        },
        post: {
          operationId: "createQuote",
          responses: {
            "201": {
              description: "Created",
            },
            default: {
              description: "Error",
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Quote: {
          type: "object",
          properties: {
            id: { type: "string" },
          },
        },
      },
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
        },
      },
    },
  };
}

describe("Pack 2: validate (OpenAPI 3.1 & HL7 FHIR R4 / NHS UK Core)", () => {
  let store: ReadOnlySnapshotStore;
  let registry: DeterministicToolRegistry;

  beforeAll(() => {
    store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    registry = new DeterministicToolRegistry();
    registerValidatePack(registry, store);
  });

  afterAll(() => {
    store.close();
  });

  it("registers validate_openapi_31 ($0.03) and validate_fhir_ukcore ($0.06) under packId 'validate'", () => {
    expect(registry.listNames()).toEqual(["validate_fhir_ukcore", "validate_openapi_31"]);
    expect(registry.getPriceUsd("validate_openapi_31")).toBe(0.03);
    expect(registry.getPriceUsd("validate_fhir_ukcore")).toBe(0.06);

    const descriptors = registry.listTools();
    expect(descriptors).toHaveLength(2);
    for (const descriptor of descriptors) {
      expect(descriptor.packId).toBe("validate");
      expect(descriptor.annotations.readOnlyHint).toBe(true);
      expect(descriptor.annotations.idempotentHint).toBe(true);
      expect(descriptor.annotations.openWorldHint).toBe(false);
    }
  });

  describe("validate_openapi_31", () => {
    it("accepts a valid OpenAPI 3.1.0 document with security, local $refs, and 2xx/4xx responses", async () => {
      const raw = await registry.invoke("validate_openapi_31", {
        document: buildValidOpenApiDoc(),
      });
      const result = ValidateOpenApiOutputSchema.parse(raw);

      expect(result.valid).toBe(true);
      expect(result.openApiVersion).toBe("3.1.0");
      expect(result.errorCount).toBe(0);
      expect(result.warningCount).toBe(0);
      expect(result.issues).toEqual([]);
      expect(result.snapshotSha256).toBe(store.getMetadata().sqliteSha256);
    });

    it("rejects non-3.1 OpenAPI version via Draft 2020-12 JSON Schema", async () => {
      const doc = buildValidOpenApiDoc();
      doc["openapi"] = "3.0.3";

      const result = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: doc })
      );

      expect(result.valid).toBe(false);
      expect(result.openApiVersion).toBe("3.0.3");
      expect(result.errorCount).toBeGreaterThanOrEqual(1);
      expect(result.issues.some((issue) => issue.pointer === "/openapi")).toBe(true);
    });

    it("detects unresolved local #/... $ref pointers", async () => {
      const doc = buildValidOpenApiDoc();
      const paths = doc["paths"] as Record<string, Record<string, unknown>>;
      paths["/quotes"]!["get"] = {
        operationId: "listQuotes",
        responses: {
          "200": {
            description: "Success",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/MissingSchema" },
              },
            },
          },
          "400": { description: "Error" },
        },
      };

      const result = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: doc })
      );

      expect(result.valid).toBe(false);
      expect(
        result.issues.some(
          (issue) =>
            issue.severity === "error" &&
            issue.ruleId === "openapi31.unresolved_local_ref" &&
            issue.message.includes("#/components/schemas/MissingSchema")
        )
      ).toBe(true);
    });

    it("resolves RFC 6901 escaped (~1 and ~0) local $ref pointers", async () => {
      const doc = buildValidOpenApiDoc();
      const components = doc["components"] as Record<string, Record<string, unknown>>;
      components["schemas"]!["v1/quote~item"] = { type: "object" };
      const paths = doc["paths"] as Record<string, Record<string, unknown>>;
      paths["/quotes"]!["get"] = {
        operationId: "listQuotes",
        responses: {
          "200": {
            description: "Success",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/v1~1quote~0item" },
              },
            },
          },
          "400": { description: "Bad request" },
        },
      };

      const result = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: doc })
      );

      expect(result.valid).toBe(true);
      expect(result.errorCount).toBe(0);
    });

    it("detects duplicate operationId across paths and methods", async () => {
      const doc = buildValidOpenApiDoc();
      const paths = doc["paths"] as Record<string, Record<string, Record<string, unknown>>>;
      paths["/quotes"]!["post"]!["operationId"] = "listQuotes";

      const result = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: doc })
      );

      expect(result.valid).toBe(false);
      expect(
        result.issues.some(
          (issue) =>
            issue.severity === "error" &&
            issue.ruleId === "openapi31.duplicate_operation_id" &&
            issue.pointer === "/paths/~1quotes/post/operationId"
        )
      ).toBe(true);
    });

    it("flags missing 2xx response as an error and missing 4xx/5xx/default as a warning", async () => {
      const docNo2xx = buildValidOpenApiDoc();
      const pathsNo2xx = docNo2xx["paths"] as Record<string, Record<string, Record<string, unknown>>>;
      pathsNo2xx["/quotes"]!["get"]!["responses"] = {
        "400": { description: "Bad request" },
      };

      const resNo2xx = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: docNo2xx })
      );
      expect(resNo2xx.valid).toBe(false);
      expect(
        resNo2xx.issues.some(
          (issue) => issue.severity === "error" && issue.ruleId === "openapi31.missing_2xx_response"
        )
      ).toBe(true);

      const docOnly200 = buildValidOpenApiDoc();
      const pathsOnly200 = docOnly200["paths"] as Record<string, Record<string, Record<string, unknown>>>;
      pathsOnly200["/quotes"]!["get"]!["responses"] = {
        "200": { description: "OK" },
      };

      const resOnly200 = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: docOnly200 })
      );
      expect(resOnly200.valid).toBe(true);
      expect(resOnly200.warningCount).toBe(1);
      expect(
        resOnly200.issues.some(
          (issue) => issue.severity === "warning" && issue.ruleId === "openapi31.missing_error_response"
        )
      ).toBe(true);
    });

    it("enforces strictSecurity by default and allows opt-out with strictSecurity: false", async () => {
      const doc = buildValidOpenApiDoc();
      delete doc["security"];
      delete (doc["components"] as Record<string, unknown>)["securitySchemes"];

      const strictResult = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: doc })
      );
      expect(strictResult.valid).toBe(false);
      expect(
        strictResult.issues.some((issue) => issue.ruleId === "openapi31.missing_security_schemes")
      ).toBe(true);
      expect(
        strictResult.issues.some((issue) => issue.ruleId === "openapi31.missing_operation_security")
      ).toBe(true);

      const relaxedResult = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", {
          document: doc,
          strictSecurity: false,
        })
      );
      expect(relaxedResult.valid).toBe(true);
      expect(relaxedResult.errorCount).toBe(0);
    });

    it("accepts operation-level security when global security is omitted under strictSecurity", async () => {
      const doc = buildValidOpenApiDoc();
      delete doc["security"];
      const paths = doc["paths"] as Record<string, Record<string, Record<string, unknown>>>;
      paths["/quotes"]!["get"]!["security"] = [{ bearerAuth: [] }];
      paths["/quotes"]!["post"]!["security"] = [{ bearerAuth: [] }];

      const result = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: doc, strictSecurity: true })
      );
      expect(result.valid).toBe(true);
      expect(result.errorCount).toBe(0);
    });

    it("rejects undeclared security scheme names referenced in security requirements", async () => {
      const doc = buildValidOpenApiDoc();
      doc["security"] = [{ nonexistentScheme: [] }];

      const result = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: doc, strictSecurity: true })
      );
      expect(result.valid).toBe(false);
      expect(
        result.issues.some((issue) => issue.ruleId === "openapi31.unknown_security_scheme")
      ).toBe(true);
    });

    it("rejects unknown top-level input keys via strict Zod schema", async () => {
      await expect(
        registry.invoke("validate_openapi_31", {
          document: buildValidOpenApiDoc(),
          extraField: true,
        })
      ).rejects.toThrow(ZodError);
    });

    it("enforces ajv-formats URI format checks on info.termsOfService", async () => {
      const doc = buildValidOpenApiDoc();
      (doc["info"] as Record<string, unknown>)["termsOfService"] = "not a valid uri";

      const result = ValidateOpenApiOutputSchema.parse(
        await registry.invoke("validate_openapi_31", { document: doc })
      );
      expect(result.valid).toBe(false);
      expect(
        result.issues.some(
          (issue) =>
            issue.pointer === "/info/termsOfService" && issue.ruleId === "openapi31.schema.format"
        )
      ).toBe(true);
    });
  });

  describe("validateNhsNumber (Mod-11)", () => {
    it("validates official NHS test numbers and rejects invalid checksums and remainder-10 cases", () => {
      expect(validateNhsNumber("9434765919")).toBe(true);
      expect(validateNhsNumber("9434765900")).toBe(true);
      expect(validateNhsNumber("9434765910")).toBe(false);
      expect(validateNhsNumber("9434765820")).toBe(false);
      expect(validateNhsNumber("943476591")).toBe(false);
      expect(validateNhsNumber("943 476 5919")).toBe(false);
      expect(validateNhsNumber("943476591X")).toBe(false);
    });
  });

  describe("validate_fhir_ukcore", () => {
    it("accepts a valid UKCore-Patient with official NHS test number 9434765919 and SNOMED CT coding", async () => {
      const patient = {
        resourceType: "Patient",
        identifier: [
          {
            system: "https://fhir.nhs.uk/Id/nhs-number",
            value: "9434765919",
          },
        ],
        name: [{ family: "Smith", given: ["Jane"] }],
        gender: "female",
        birthDate: "1985-04-12",
        maritalStatus: {
          coding: [
            {
              system: "http://snomed.info/sct",
              code: "36629006",
              display: "Legally married",
            },
          ],
        },
      };

      const result = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", { resource: patient })
      );

      expect(result.valid).toBe(true);
      expect(result.resourceType).toBe("Patient");
      expect(result.profile).toBe("UKCore-Patient");
      expect(result.issues).toEqual([]);
      expect(result.checksExecuted).toContain("ukcore.patient.nhs_number");
      expect(result.checksExecuted).toContain("ukcore.coding_terminology");
      expect(result.snapshotSha256).toBe(store.getMetadata().sqliteSha256);
    });

    it("rejects UKCore-Patient with invalid Mod-11 NHS Number checksum (9434765910)", async () => {
      const patient = {
        resourceType: "Patient",
        identifier: [
          {
            system: "https://fhir.nhs.uk/Id/nhs-number",
            value: "9434765910",
          },
        ],
        name: [{ family: "Smith", given: ["Jane"] }],
      };

      const result = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: patient,
          profile: "UKCore-Patient",
        })
      );

      expect(result.valid).toBe(false);
      expect(
        result.issues.some((issue) => issue.ruleId === "ukcore.invalid_nhs_number_checksum")
      ).toBe(true);
    });

    it("rejects UKCore-Patient missing the official NHS Number identifier system URI", async () => {
      const patient = {
        resourceType: "Patient",
        identifier: [
          {
            system: "https://example.org/Id/patient-number",
            value: "9434765919",
          },
        ],
        name: [{ family: "Smith" }],
      };

      const result = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: patient,
          profile: "UKCore-Patient",
        })
      );

      expect(result.valid).toBe(false);
      expect(
        result.issues.some((issue) => issue.ruleId === "ukcore.missing_nhs_number_system")
      ).toBe(true);
    });

    it("rejects UKCore-Patient with invalid gender or mismatched resourceType", async () => {
      const wrongType = {
        resourceType: "Organization",
        identifier: [{ system: "https://fhir.nhs.uk/Id/nhs-number", value: "9434765919" }],
        name: "Not A Patient",
      };

      const wrongTypeRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: wrongType,
          profile: "UKCore-Patient",
        })
      );
      expect(wrongTypeRes.valid).toBe(false);
      expect(
        wrongTypeRes.issues.some((issue) => issue.ruleId === "ukcore.resource_type_mismatch")
      ).toBe(true);

      const badGender = {
        resourceType: "Patient",
        identifier: [{ system: "https://fhir.nhs.uk/Id/nhs-number", value: "9434765919" }],
        name: [{ family: "Doe" }],
        gender: "non-binary-invalid-fhir-code",
      };

      const badGenderRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: badGender,
          profile: "UKCore-Patient",
        })
      );
      expect(badGenderRes.valid).toBe(false);
      expect(
        badGenderRes.issues.some((issue) => issue.ruleId === "ukcore.invalid_administrative_gender")
      ).toBe(true);
    });

    it("validates UKCore-Organization ODS code regex and system URI", async () => {
      const validOrg = {
        resourceType: "Organization",
        identifier: [
          {
            system: "https://fhir.nhs.uk/Id/ods-organization-code",
            value: "RJ1",
          },
        ],
        name: "Guy's and St Thomas' NHS Foundation Trust",
      };

      const validRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: validOrg,
          profile: "UKCore-Organization",
        })
      );
      expect(validRes.valid).toBe(true);
      expect(validRes.issues).toEqual([]);

      const invalidOds = {
        resourceType: "Organization",
        identifier: [
          {
            system: "https://fhir.nhs.uk/Id/ods-organization-code",
            value: "rj1-invalid!",
          },
        ],
        name: "Invalid ODS Trust",
      };

      const invalidRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: invalidOds,
          profile: "UKCore-Organization",
        })
      );
      expect(invalidRes.valid).toBe(false);
      expect(
        invalidRes.issues.some((issue) => issue.ruleId === "ukcore.invalid_ods_code")
      ).toBe(true);

      const missingOdsSystem = {
        resourceType: "Organization",
        identifier: [{ system: "https://example.org/org-id", value: "RJ1" }],
        name: "Missing ODS System Trust",
      };
      const missingOdsRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: missingOdsSystem,
          profile: "UKCore-Organization",
        })
      );
      expect(missingOdsRes.valid).toBe(false);
      expect(
        missingOdsRes.issues.some((issue) => issue.ruleId === "ukcore.missing_ods_system")
      ).toBe(true);
    });

    it("validates UKCore-Practitioner with SDS User ID, GMC, or NMC identifiers", async () => {
      const sdsPractitioner = {
        resourceType: "Practitioner",
        identifier: [
          {
            system: "https://fhir.nhs.uk/Id/sds-user-id",
            value: "555086689106",
          },
        ],
        name: [{ family: "Patel", given: ["Asha"] }],
      };
      const sdsRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: sdsPractitioner,
          profile: "UKCore-Practitioner",
        })
      );
      expect(sdsRes.valid).toBe(true);

      const gmcPractitioner = {
        resourceType: "Practitioner",
        identifier: [
          {
            system: "https://fhir.hl7.org.uk/Id/gmc-number",
            value: "6123456",
          },
        ],
        name: [{ family: "Patel", given: ["Asha"] }],
      };
      const gmcRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: gmcPractitioner,
          profile: "UKCore-Practitioner",
        })
      );
      expect(gmcRes.valid).toBe(true);

      const nmcPractitioner = {
        resourceType: "Practitioner",
        identifier: [
          {
            system: "https://fhir.hl7.org.uk/Id/nmc-number",
            value: "12A3456E",
          },
        ],
        name: [{ family: "Evans", given: ["Claire"] }],
      };
      const nmcRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: nmcPractitioner,
          profile: "UKCore-Practitioner",
        })
      );
      expect(nmcRes.valid).toBe(true);

      const missingIdPractitioner = {
        resourceType: "Practitioner",
        identifier: [{ system: "https://example.org/local-id", value: "12345" }],
        name: [{ family: "Patel" }],
      };
      const missingRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: missingIdPractitioner,
          profile: "UKCore-Practitioner",
        })
      );
      expect(missingRes.valid).toBe(false);
      expect(
        missingRes.issues.some((issue) => issue.ruleId === "ukcore.missing_practitioner_identifier")
      ).toBe(true);
    });

    it("enforces SNOMED CT and dm+d coding URIs and codes on FHIR-R4-Base and UK Core profiles", async () => {
      const validDmd = {
        resourceType: "Medication",
        code: {
          coding: [
            {
              system: "https://dmd.nhs.uk",
              code: "322236009",
              display: "Paracetamol 500mg tablets",
            },
          ],
        },
      };
      const validRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: validDmd,
          profile: "FHIR-R4-Base",
        })
      );
      expect(validRes.valid).toBe(true);

      const wrongSnomedScheme = {
        resourceType: "Condition",
        code: {
          coding: [
            {
              system: "https://snomed.info/sct",
              code: "44054006",
            },
          ],
        },
      };
      const wrongSnomedRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: wrongSnomedScheme,
          profile: "FHIR-R4-Base",
        })
      );
      expect(wrongSnomedRes.valid).toBe(false);
      expect(
        wrongSnomedRes.issues.some((issue) => issue.ruleId === "ukcore.invalid_snomed_system_uri")
      ).toBe(true);

      const wrongDmdScheme = {
        resourceType: "Medication",
        code: {
          coding: [
            {
              system: "http://dmd.nhs.uk",
              code: "322236009",
            },
          ],
        },
      };
      const wrongDmdRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: wrongDmdScheme,
          profile: "FHIR-R4-Base",
        })
      );
      expect(wrongDmdRes.valid).toBe(false);
      expect(
        wrongDmdRes.issues.some((issue) => issue.ruleId === "ukcore.invalid_dmd_system_uri")
      ).toBe(true);

      const invalidSnomedCode = {
        resourceType: "Condition",
        code: {
          coding: [
            {
              system: "http://snomed.info/sct",
              code: "NOT_A_SCTID",
            },
          ],
        },
      };
      const invalidSnomedCodeRes = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: invalidSnomedCode,
          profile: "FHIR-R4-Base",
        })
      );
      expect(invalidSnomedCodeRes.valid).toBe(false);
      expect(
        invalidSnomedCodeRes.issues.some((issue) => issue.ruleId === "ukcore.invalid_snomed_code")
      ).toBe(true);
    });

    it("rejects invalid calendar birthDate on UKCore-Patient", async () => {
      const patient = {
        resourceType: "Patient",
        identifier: [{ system: "https://fhir.nhs.uk/Id/nhs-number", value: "9434765919" }],
        name: [{ family: "Smith" }],
        birthDate: "1985-02-30",
      };
      const res = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: patient,
          profile: "UKCore-Patient",
        })
      );
      expect(res.valid).toBe(false);
      expect(res.issues.some((issue) => issue.ruleId === "ukcore.invalid_birth_date")).toBe(true);
    });

    it("rejects FHIR-R4-Base resource missing resourceType", async () => {
      const res = ValidateFhirUkCoreOutputSchema.parse(
        await registry.invoke("validate_fhir_ukcore", {
          resource: { id: "missing-type" },
          profile: "FHIR-R4-Base",
        })
      );
      expect(res.valid).toBe(false);
      expect(res.resourceType).toBeNull();
      expect(res.issues.some((issue) => issue.ruleId === "fhir.missing_resource_type")).toBe(true);
    });
  });
});
