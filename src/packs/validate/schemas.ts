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
    document: z.record(z.string(), z.unknown()),
    strictSecurity: z.boolean().default(true),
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
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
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
    resource: z.record(z.string(), z.unknown()),
    profile: FhirUkCoreProfileSchema.default("UKCore-Patient"),
  })
  .strict();

export type ValidateFhirUkCoreInput = z.infer<typeof ValidateFhirUkCoreInputSchema>;

export const ValidateFhirUkCoreOutputSchema = z
  .object({
    valid: z.boolean(),
    resourceType: z.string().nullable(),
    profile: FhirUkCoreProfileSchema,
    issues: z.array(ValidationIssueSchema).max(MAX_VALIDATION_ISSUES),
    checksExecuted: z.array(z.string()),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type ValidateFhirUkCoreOutput = z.infer<typeof ValidateFhirUkCoreOutputSchema>;
