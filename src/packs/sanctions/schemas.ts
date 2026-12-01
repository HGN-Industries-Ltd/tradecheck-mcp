import { z } from "zod";

export const SanctionsSourceSchema = z.enum(["UK_FCDO", "US_OFAC"]);
export type SanctionsSource = z.infer<typeof SanctionsSourceSchema>;

export const SanctionsEntityTypeSchema = z.enum(["INDIVIDUAL", "ENTITY", "VESSEL", "ANY"]);
export type SanctionsEntityType = z.infer<typeof SanctionsEntityTypeSchema>;

export const SanctionsMatchBasisSchema = z.enum([
  "EXACT",
  "ALIAS_EXACT",
  "FUZZY_JARO_WINKLER",
]);
export type SanctionsMatchBasis = z.infer<typeof SanctionsMatchBasisSchema>;

export const SanctionsScreenInputSchema = z
  .object({
    queryName: z.string().trim().min(2).max(200),
    entityType: SanctionsEntityTypeSchema.default("ANY"),
    minMatchScore: z.number().min(0.7).max(1.0).default(0.85),
    sources: z.array(SanctionsSourceSchema).min(1).max(2).default(["UK_FCDO", "US_OFAC"]),
  })
  .strict();

export type SanctionsScreenInput = z.infer<typeof SanctionsScreenInputSchema>;

export const SanctionsMatchSchema = z
  .object({
    source: SanctionsSourceSchema,
    uniqueRef: z.string(),
    primaryName: z.string(),
    matchedText: z.string(),
    entityType: z.string(),
    regime: z.string(),
    score: z.number().min(0).max(1),
    matchBasis: SanctionsMatchBasisSchema,
  })
  .strict();

export type SanctionsMatch = z.infer<typeof SanctionsMatchSchema>;

export const SanctionsScreenOutputSchema = z
  .object({
    matched: z.boolean(),
    highestScore: z.number().min(0).max(1),
    matches: z.array(SanctionsMatchSchema),
    listSnapshotUtc: z.string().datetime(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type SanctionsScreenOutput = z.infer<typeof SanctionsScreenOutputSchema>;

export const UkEntityComplianceInputSchema = z
  .object({
    companyNumber: z.string().regex(/^[A-Z0-9]{8}$/).optional(),
    companyName: z.string().trim().min(2).max(200).optional(),
    officerNames: z.array(z.string().trim().min(2).max(200)).max(20).default([]),
    minMatchScore: z.number().min(0.7).max(1.0).default(0.85),
  })
  .strict()
  .refine(
    (v) => v.companyNumber !== undefined || v.companyName !== undefined,
    "Provide companyNumber or companyName"
  );

export type UkEntityComplianceInput = z.infer<typeof UkEntityComplianceInputSchema>;

export const UkComplianceCompanyRecordSchema = z
  .object({
    companyNumber: z.string(),
    companyName: z.string(),
    companyStatus: z.string(),
    insolvencyFlag: z.boolean(),
    sicCodes: z.array(z.string()),
  })
  .strict();

export type UkComplianceCompanyRecord = z.infer<typeof UkComplianceCompanyRecordSchema>;

export const UkComplianceSanctionsHitSchema = z
  .object({
    screenedSubject: z.string(),
    role: z.enum(["COMPANY", "OFFICER"]),
    hit: SanctionsMatchSchema,
  })
  .strict();

export type UkComplianceSanctionsHit = z.infer<typeof UkComplianceSanctionsHitSchema>;

export const UkEntityComplianceOutputSchema = z
  .object({
    decision: z.enum(["PASS", "REVIEW", "BLOCK"]),
    companyRecord: UkComplianceCompanyRecordSchema.nullable(),
    companyFoundInSnapshot: z.boolean(),
    sanctionsHits: z.array(UkComplianceSanctionsHitSchema),
    ruleTrace: z.array(z.string()),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type UkEntityComplianceOutput = z.infer<typeof UkEntityComplianceOutputSchema>;

export const MAX_SANCTIONS_BATCH_ENTITIES = 25;

export const SanctionsScreenBatchInputSchema = z
  .object({
    entities: z.array(z.string().trim().min(2).max(200)).min(1).max(MAX_SANCTIONS_BATCH_ENTITIES),
    entityType: SanctionsEntityTypeSchema.default("ANY"),
    minMatchScore: z.number().min(0.7).max(1.0).default(0.85),
    sources: z.array(SanctionsSourceSchema).min(1).max(2).default(["UK_FCDO", "US_OFAC"]),
  })
  .strict();

export type SanctionsScreenBatchInput = z.infer<typeof SanctionsScreenBatchInputSchema>;

export const SanctionsScreenBatchItemResultSchema = z
  .object({
    index: z.number().int().nonnegative(),
    queryName: z.string(),
    normalizedQuery: z.string(),
    flagged: z.boolean(),
    highestScore: z.number().min(0).max(1),
    matches: z.array(SanctionsMatchSchema),
  })
  .strict();

export type SanctionsScreenBatchItemResult = z.infer<typeof SanctionsScreenBatchItemResultSchema>;

export const SanctionsScreenBatchOutputSchema = z
  .object({
    totalScreened: z.number().int().positive(),
    flaggedCount: z.number().int().nonnegative(),
    clearCount: z.number().int().nonnegative(),
    results: z.array(SanctionsScreenBatchItemResultSchema),
    listSnapshotUtc: z.string().datetime(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type SanctionsScreenBatchOutput = z.infer<typeof SanctionsScreenBatchOutputSchema>;
