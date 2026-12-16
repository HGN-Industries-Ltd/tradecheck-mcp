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
    queryName: z
      .string()
      .trim()
      .min(2)
      .max(200)
      .describe("Full name of the individual, legal entity, or vessel to screen against UK FCDO and US OFAC sanctions lists."),
    entityType: SanctionsEntityTypeSchema.default("ANY").describe(
      "Optional sanctions record type filter ('INDIVIDUAL', 'ENTITY', 'VESSEL', or 'ANY' to search all types)."
    ),
    minMatchScore: z
      .number()
      .min(0.7)
      .max(1.0)
      .default(0.85)
      .describe("Minimum blended similarity threshold between 0.70 and 1.00 required to return a sanctions match (default 0.85)."),
    sources: z
      .array(SanctionsSourceSchema)
      .min(1)
      .max(2)
      .default(["UK_FCDO", "US_OFAC"])
      .describe("Sanctions lists to search: one or both of 'UK_FCDO' (UK Sanctions List) and 'US_OFAC' (OFAC SDN & ALT)."),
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
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type SanctionsScreenOutput = z.infer<typeof SanctionsScreenOutputSchema>;

export const UkEntityComplianceInputSchema = z
  .object({
    companyNumber: z
      .string()
      .regex(/^[A-Z0-9]{8}$/)
      .optional()
      .describe("8-character UK Companies House registration number (e.g. '00445790'). Provide companyNumber, companyName, or both."),
    companyName: z
      .string()
      .trim()
      .min(2)
      .max(200)
      .optional()
      .describe("Registered or trading name of the UK company to look up and screen against UK FCDO and US OFAC sanctions."),
    officerNames: z
      .array(z.string().trim().min(2).max(200))
      .max(20)
      .default([])
      .describe("Optional list of up to 20 company directors, PSCs, or officers to screen alongside the entity."),
    minMatchScore: z
      .number()
      .min(0.7)
      .max(1.0)
      .default(0.85)
      .describe("Minimum fuzzy match score (0.70 to 1.00, default 0.85) for flagging REVIEW or BLOCK sanctions hits."),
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
    coverageTier: z.literal("preview_sample"),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type UkEntityComplianceOutput = z.infer<typeof UkEntityComplianceOutputSchema>;

export const MAX_SANCTIONS_BATCH_ENTITIES = 25;

export const SanctionsScreenBatchInputSchema = z
  .object({
    entities: z
      .array(z.string().trim().min(2).max(200))
      .min(1)
      .max(MAX_SANCTIONS_BATCH_ENTITIES)
      .describe("Ordered list of 1 to 25 individual, company, or vessel names to screen in one call (deduplicated internally)."),
    entityType: SanctionsEntityTypeSchema.default("ANY").describe(
      "Optional sanctions record type filter applied across the batch ('INDIVIDUAL', 'ENTITY', 'VESSEL', or 'ANY')."
    ),
    minMatchScore: z
      .number()
      .min(0.7)
      .max(1.0)
      .default(0.85)
      .describe("Minimum similarity score (0.70 to 1.00, default 0.85) required to flag a match for each entity."),
    sources: z
      .array(SanctionsSourceSchema)
      .min(1)
      .max(2)
      .default(["UK_FCDO", "US_OFAC"])
      .describe("Sanctions feeds to screen against across the batch: 'UK_FCDO', 'US_OFAC', or both."),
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
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type SanctionsScreenBatchOutput = z.infer<typeof SanctionsScreenBatchOutputSchema>;
