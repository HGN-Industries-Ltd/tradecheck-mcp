import type { ZodType } from "zod";
import {
  SnomedTerritoryLicenseError,
  isSnomedMemberTerritory,
} from "../../compliance/attributions.js";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type { DeterministicToolRegistry } from "../../tools/registry.js";
import { FhirUkCoreValidatorEngine } from "./fhir_ukcore_engine.js";
import { OpenApi31ValidatorEngine } from "./openapi_engine.js";
import {
  ValidateFhirUkCoreInputSchema,
  ValidateOpenApiInputSchema,
  type ValidateFhirUkCoreInput,
  type ValidateFhirUkCoreOutput,
  type ValidateOpenApiInput,
  type ValidateOpenApiOutput,
} from "./schemas.js";

export * from "./schemas.js";
export { OpenApi31ValidatorEngine } from "./openapi_engine.js";
export { FhirUkCoreValidatorEngine, validateNhsNumber } from "./fhir_ukcore_engine.js";

export function registerValidatePack(
  registry: DeterministicToolRegistry,
  store: ReadOnlySnapshotStore
): void {
  const openApiEngine = new OpenApi31ValidatorEngine(store);
  const fhirEngine = new FhirUkCoreValidatorEngine(store);

  registry.register<ValidateOpenApiInput, ValidateOpenApiOutput>({
    name: "validate_openapi_31",
    title: "OpenAPI 3.1.0 Specification Validator",
    description:
      "Deterministic OpenAPI 3.1.0 validator using JSON Schema Draft 2020-12 plus duplicate operationId, local $ref pointer, 2xx response, and security scheme checks.",
    priceUsd: 0.03,
    packId: "validate",
    inputSchema: ValidateOpenApiInputSchema as unknown as ZodType<ValidateOpenApiInput>,
    execute: (input) => openApiEngine.validate(input),
  });

  registry.register<ValidateFhirUkCoreInput, ValidateFhirUkCoreOutput>({
    name: "validate_fhir_ukcore",
    title: "HL7 FHIR R4 & NHS UK Core Validator",
    description:
      "Syntactic validation only (not a medical device or clinical decision support tool); restricted to SNOMED International Member Territories under NHS TRUD UKTC Affiliate flow-down terms. Deterministic HL7 FHIR R4 and NHS England UK Core validator checking Mod-11 NHS Numbers, ODS codes, SDS/GMC/NMC practitioner identifiers, and SNOMED CT/dm+d codings.",
    priceUsd: 0.06,
    packId: "validate",
    inputSchema: ValidateFhirUkCoreInputSchema as unknown as ZodType<ValidateFhirUkCoreInput>,
    precheck: (input) => {
      if (!isSnomedMemberTerritory(input.deploymentTerritoryIso2)) {
        throw new SnomedTerritoryLicenseError(input.deploymentTerritoryIso2);
      }
    },
    execute: (input) => fhirEngine.validate(input),
  });
}
