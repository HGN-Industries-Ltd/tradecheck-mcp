import { z } from "zod";

export const MAX_VALIDATION_ISSUES = 200;
export const MAX_POINTER_LENGTH = 512;
export const MAX_TRAVERSAL_DEPTH = 64;

export const ValidationIssueSchema = z
  .object({
    pointer: z.string().max(MAX_POINTER_LENGTH),
    severity: z.enum(["error", "warning"]),
    ruleId: z.string(),
    message: z.string(),
  })
  .strict();

export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

export const ValidateOpenApiInputSchema = z
  .object({
    document: z
      .record(z.string(), z.unknown())
      .describe("Parsed OpenAPI 3.1.0 specification object to validate structurally and semantically."),
    strictSecurity: z
      .boolean()
      .default(true)
      .describe("When true (default), flags missing or unreferenced securitySchemes and unsecured operations as errors."),
  })
  .strict();

export type ValidateOpenApiInput = z.infer<typeof ValidateOpenApiInputSchema>;

export const ValidateOpenApiOutputSchema = z
  .object({
    valid: z.boolean(),
    openApiVersion: z.string().nullable(),
    errorCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
    issues: z.array(ValidationIssueSchema).max(MAX_VALIDATION_ISSUES),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type ValidateOpenApiOutput = z.infer<typeof ValidateOpenApiOutputSchema>;

export const FhirUkCoreProfileSchema = z.enum([
  "UKCore-Patient",
  "UKCore-Organization",
  "UKCore-Practitioner",
  "FHIR-R4-Base",
]);

export type FhirUkCoreProfile = z.infer<typeof FhirUkCoreProfileSchema>;

export const ValidateFhirUkCoreInputSchema = z
  .object({
    resource: z
      .record(z.string(), z.unknown())
      .describe("Parsed HL7 FHIR R4 resource JSON object (e.g. Patient, Organization, or Practitioner) to validate."),
    profile: FhirUkCoreProfileSchema.default("UKCore-Patient").describe(
      "Target NHS England UK Core or base FHIR R4 profile to enforce ('UKCore-Patient', 'UKCore-Organization', 'UKCore-Practitioner', or 'FHIR-R4-Base')."
    ),
    deploymentTerritoryIso2: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, "deploymentTerritoryIso2 must be a 2-letter ISO 3166-1 alpha-2 territory code.")
      .default("GB")
      .describe(
        "SNOMED International Member Territory ISO 3166-1 alpha-2 code (default 'GB'). Non-Member Territories require direct SNOMED International MLDS Affiliate licensing."
      ),
  })
  .strict();

export type ValidateFhirUkCoreInput = z.infer<typeof ValidateFhirUkCoreInputSchema>;

export const ValidateFhirUkCoreOutputSchema = z
  .object({
    valid: z.boolean(),
    resourceType: z.string().nullable(),
    profile: FhirUkCoreProfileSchema,
    deploymentTerritoryIso2: z.string().regex(/^[A-Z]{2}$/),
    snomedMemberTerritoryVerified: z.literal(true),
    issues: z.array(ValidationIssueSchema).max(MAX_VALIDATION_ISSUES),
    checksExecuted: z.array(z.string()),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type ValidateFhirUkCoreOutput = z.infer<typeof ValidateFhirUkCoreOutputSchema>;
