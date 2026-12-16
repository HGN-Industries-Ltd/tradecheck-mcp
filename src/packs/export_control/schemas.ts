import { z } from "zod";

export const ExportControlRegimeListSchema = z.enum(["DUAL_USE_ANNEX_I", "UK_MILITARY_LIST"]);
export type ExportControlRegimeList = z.infer<typeof ExportControlRegimeListSchema>;

export const ExportControlDeterminationSchema = z.enum([
  "PROHIBITED_EMBARGO",
  "LICENCE_REQUIRED_LIKELY",
  "TECHNICAL_ASSESSMENT_REQUIRED",
  "NO_INDICATIVE_TRIGGER",
]);
export type ExportControlDetermination = z.infer<typeof ExportControlDeterminationSchema>;

export const ExportControlMatchBasisSchema = z.enum([
  "EXACT_CONTROL_CODE",
  "INDICATIVE_CN_CORRELATION",
]);
export type ExportControlMatchBasis = z.infer<typeof ExportControlMatchBasisSchema>;

const Iso2CodeSchema = z.string().trim().regex(/^[A-Za-z]{2}$/);

const ExportControlCnCodeSchema = z
  .string()
  .trim()
  .regex(/^[0-9.\s]{4,14}$/)
  .refine((value) => {
    const digits = value.replace(/[\s.]/g, "");
    return digits.length >= 4 && digits.length <= 10;
  }, "CN code must contain between 4 and 10 digits.");

export const ExportControlLookupInputSchema = z
  .object({
    controlCode: z
      .string()
      .trim()
      .min(2)
      .max(16)
      .optional()
      .describe(
        "Optional exact Dual-Use Annex I ECCN/control code (e.g. '3A001', '5A002') or UK Military List code (e.g. 'ML1', 'ML10')."
      ),
    category: z
      .number()
      .int()
      .refine(
        (n) => (n >= 0 && n <= 9) || n === 99,
        "Category must be 0-9 (Dual-Use Annex I) or 99 (UK Military List)."
      )
      .optional()
      .describe(
        "Optional control category filter: 0-9 for Regulation (EU) 2021/821 Annex I Dual-Use categories, or 99 for UK Military List."
      ),
    keyword: z
      .string()
      .trim()
      .min(2)
      .max(100)
      .optional()
      .describe(
        "Optional case-insensitive technical keyword to search across control titles and technical summaries (e.g. 'radar', 'lithography', 'cryptography')."
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(20)
      .describe("Maximum number of matching export control entries to return (1 to 50, default 20)."),
  })
  .strict()
  .refine(
    (v) => v.controlCode !== undefined || v.category !== undefined || v.keyword !== undefined,
    "Provide at least one of controlCode, category, or keyword."
  );

export type ExportControlLookupInput = z.infer<typeof ExportControlLookupInputSchema>;

export const ExportControlDecodedEntrySchema = z
  .object({
    controlCode: z.string(),
    category: z.number().int(),
    categoryName: z.string(),
    groupCode: z.string(),
    groupName: z.string(),
    regimeList: ExportControlRegimeListSchema,
    title: z.string(),
    technicalSummary: z.string(),
    statutoryCitation: z.string(),
    effectiveFrom: z.string(),
  })
  .strict();

export type ExportControlDecodedEntry = z.infer<typeof ExportControlDecodedEntrySchema>;

export const ExportControlLookupOutputSchema = z
  .object({
    totalMatched: z.number().int().nonnegative(),
    entries: z.array(ExportControlDecodedEntrySchema),
    statutoryFramework: z.string(),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type ExportControlLookupOutput = z.infer<typeof ExportControlLookupOutputSchema>;

export const ExportControlScreenInputSchema = z
  .object({
    destinationIso2: Iso2CodeSchema.describe(
      "Two-letter ISO 3166-1 alpha-2 destination country code to check against UK arms embargoes, Russia/Belarus dual-use bans, and US OFAC embargoes."
    ),
    cnCode: ExportControlCnCodeSchema.optional().describe(
      "Optional 4- to 10-digit Combined Nomenclature (CN) / HS tariff code (dots/spaces optional) for indicative TARIC dual-use and military list correlation screening."
    ),
    controlCode: z
      .string()
      .trim()
      .min(2)
      .max(16)
      .optional()
      .describe(
        "Optional exact Dual-Use Annex I control code (e.g. '3A001', '5A002') or UK Military List code (e.g. 'ML1') when already classified."
      ),
  })
  .strict()
  .refine(
    (v) => v.cnCode !== undefined || v.controlCode !== undefined,
    "Provide cnCode, controlCode, or both."
  );

export type ExportControlScreenInput = z.infer<typeof ExportControlScreenInputSchema>;

export const ExportControlMatchedEntrySchema = ExportControlDecodedEntrySchema.extend({
  matchBasis: ExportControlMatchBasisSchema,
  matchedCnPrefix: z.string().nullable(),
  matchNote: z.string(),
}).strict();

export type ExportControlMatchedEntry = z.infer<typeof ExportControlMatchedEntrySchema>;

export const ExportControlDestinationRiskSchema = z
  .object({
    destinationIso2: z.string().regex(/^[A-Z]{2}$/),
    countryName: z.string().nullable(),
    ukArmsEmbargo: z.boolean(),
    russiaBelarusDualUseBan: z.boolean(),
    ofacComprehensiveEmbargo: z.boolean(),
    euRestrictiveMeasures: z.boolean(),
  })
  .strict();

export type ExportControlDestinationRisk = z.infer<typeof ExportControlDestinationRiskSchema>;

export const ExportControlScreenFieldsSchema = z
  .object({
    destinationIso2: z.string().regex(/^[A-Z]{2}$/),
    normalizedCnCode: z.string().nullable(),
    requestedControlCode: z.string().nullable(),
    determination: ExportControlDeterminationSchema,
    destinationRisk: ExportControlDestinationRiskSchema,
    matchedEntries: z.array(ExportControlMatchedEntrySchema),
    ruleTrace: z.array(z.string()),
    legalNotice: z.string(),
  })
  .strict();

export type ExportControlScreenFields = z.infer<typeof ExportControlScreenFieldsSchema>;

export const ExportControlScreenOutputSchema = ExportControlScreenFieldsSchema.extend({
  snapshotBuiltAtUtc: z.string(),
  snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
  attributionNotice: z.string(),
}).strict();

export type ExportControlScreenOutput = z.infer<typeof ExportControlScreenOutputSchema>;

export const MAX_EXPORT_CONTROL_BATCH_ITEMS = 25;

export const ExportControlBatchScreenInputSchema = z
  .object({
    items: z
      .array(ExportControlScreenInputSchema)
      .min(1)
      .max(MAX_EXPORT_CONTROL_BATCH_ITEMS)
      .describe(
        "Ordered list of 1 to 25 destination + CN/control-code export screening requests to evaluate deterministically."
      ),
  })
  .strict();

export type ExportControlBatchScreenInput = z.infer<typeof ExportControlBatchScreenInputSchema>;

export const ExportControlBatchScreenItemResultSchema = ExportControlScreenFieldsSchema.extend({
  index: z.number().int().nonnegative(),
}).strict();

export type ExportControlBatchScreenItemResult = z.infer<
  typeof ExportControlBatchScreenItemResultSchema
>;

export const ExportControlBatchScreenOutputSchema = z
  .object({
    totalRequested: z.number().int().positive(),
    summaryByDetermination: z
      .object({
        PROHIBITED_EMBARGO: z.number().int().nonnegative(),
        LICENCE_REQUIRED_LIKELY: z.number().int().nonnegative(),
        TECHNICAL_ASSESSMENT_REQUIRED: z.number().int().nonnegative(),
        NO_INDICATIVE_TRIGGER: z.number().int().nonnegative(),
      })
      .strict(),
    results: z.array(ExportControlBatchScreenItemResultSchema),
    legalNotice: z.string(),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    attributionNotice: z.string(),
  })
  .strict();

export type ExportControlBatchScreenOutput = z.infer<typeof ExportControlBatchScreenOutputSchema>;
