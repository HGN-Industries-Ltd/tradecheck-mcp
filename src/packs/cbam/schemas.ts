import { z } from "zod";

export const CbamSectorSchema = z.enum([
  "CEMENT",
  "IRON_AND_STEEL",
  "ALUMINIUM",
  "FERTILISERS",
  "HYDROGEN",
  "ELECTRICITY",
]);
export type CbamSector = z.infer<typeof CbamSectorSchema>;

export const CbamEuEmissionsScopeSchema = z.enum(["DIRECT_ONLY", "DIRECT_AND_INDIRECT"]);
export type CbamEuEmissionsScope = z.infer<typeof CbamEuEmissionsScopeSchema>;

export const CbamRegimeFilterSchema = z.enum(["UK", "EU", "BOTH"]);
export type CbamRegimeFilter = z.infer<typeof CbamRegimeFilterSchema>;

export const CbamEstimateRegimeSchema = z.enum(["UK", "EU"]);
export type CbamEstimateRegime = z.infer<typeof CbamEstimateRegimeSchema>;

const CbamCnCodeSchema = z
  .string()
  .trim()
  .regex(/^[0-9.\s]{8,14}$/)
  .refine(
    (value) => {
      const digits = value.replace(/[\s.]/g, "");
      return digits.length === 8 || digits.length === 10;
    },
    "CN code must contain 8 digits (or a 10-digit commodity code whose first 8 digits form the CN code)."
  );

export const CbamScopeCheckInputSchema = z
  .object({
    cnCode: CbamCnCodeSchema.describe(
      "8-digit Combined Nomenclature (CN) code or 10-digit commodity code (spaces and dots optional, e.g. '2523.10.00' or '25231000')."
    ),
    regime: CbamRegimeFilterSchema.default("BOTH").describe(
      "CBAM statutory regime scope to evaluate: 'UK' (UK CBAM 2027), 'EU' (Regulation (EU) 2023/956), or 'BOTH' (default)."
    ),
  })
  .strict();

export type CbamScopeCheckInput = z.infer<typeof CbamScopeCheckInputSchema>;

export const CbamScopeCheckOutputSchema = z
  .object({
    cnCode: z.string().regex(/^\d{8}$/),
    requestedRegime: CbamRegimeFilterSchema,
    inScopeForRequestedRegime: z.boolean(),
    inScopeUk: z.boolean(),
    inScopeEu: z.boolean(),
    sector: CbamSectorSchema.nullable(),
    description: z.string().nullable(),
    ukDefaultTco2ePerTonne: z.number().nonnegative().nullable(),
    ukDefaultIncludesMarkupPct: z.number().nonnegative().nullable(),
    ukRegistrationThresholdGbp: z.literal(50000),
    euEmissionsScope: CbamEuEmissionsScopeSchema.nullable(),
    statutorySource: z.string(),
    effectiveFrom: z.string().nullable(),
    ukCbamCommencementDate: z.literal("2027-01-01"),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type CbamScopeCheckOutput = z.infer<typeof CbamScopeCheckOutputSchema>;

export const CbamEmissionsBasisSchema = z.enum([
  "ACTUAL_VERIFIED",
  "UK_HMRC_DEFAULT",
  "ACTUAL_DATA_REQUIRED",
  "OUT_OF_SCOPE",
]);
export type CbamEmissionsBasis = z.infer<typeof CbamEmissionsBasisSchema>;

export const CbamEmissionsEstimateInputSchema = z
  .object({
    cnCode: CbamCnCodeSchema.describe(
      "8-digit CN code or 10-digit commodity code of the imported CBAM good (dots/spaces optional)."
    ),
    netMassTonnes: z
      .number()
      .positive()
      .max(10_000_000)
      .describe("Net imported mass of the good in metric tonnes (must be > 0)."),
    regime: CbamEstimateRegimeSchema.default("UK").describe(
      "Target CBAM regime for embedded emissions estimation: 'UK' (supports HMRC Oct 2026 default values) or 'EU' (requires actual verified emissions when supplied)."
    ),
    actualEmissionsTco2ePerTonne: z
      .number()
      .nonnegative()
      .max(1000)
      .optional()
      .describe(
        "Optional installation-verified specific embedded emissions in tCO2e per tonne; overrides statutory defaults when supplied."
      ),
    carbonPricePerTonne: z
      .number()
      .nonnegative()
      .max(10_000)
      .optional()
      .describe(
        "Optional benchmark UK ETS or EU ETS carbon price per tCO2e (in reporting currency) to estimate gross and net financial liability."
      ),
    originCarbonPricePaidPerTonne: z
      .number()
      .nonnegative()
      .max(10_000)
      .optional()
      .describe(
        "Optional effective carbon price already paid in the country of origin per tCO2e (relieved up to gross liability)."
      ),
  })
  .strict();

export type CbamEmissionsEstimateInput = z.infer<typeof CbamEmissionsEstimateInputSchema>;

export const CbamEmissionsEstimateOutputSchema = z
  .object({
    cnCode: z.string().regex(/^\d{8}$/),
    regime: CbamEstimateRegimeSchema,
    inScope: z.boolean(),
    sector: CbamSectorSchema.nullable(),
    description: z.string().nullable(),
    netMassTonnes: z.number().positive(),
    emissionsBasis: CbamEmissionsBasisSchema,
    emissionsFactorTco2ePerTonne: z.number().nonnegative().nullable(),
    totalEmbeddedTco2e: z.number().nonnegative().nullable(),
    ukDefaultIncludesMarkupPct: z.number().nonnegative().nullable(),
    euEmissionsScope: CbamEuEmissionsScopeSchema.nullable(),
    grossLiability: z.number().nonnegative().nullable(),
    originCarbonRelief: z.number().nonnegative().nullable(),
    netEstimatedLiability: z.number().nonnegative().nullable(),
    pricingNote: z.string(),
    statutorySource: z.string(),
    effectiveFrom: z.string().nullable(),
    ukCbamCommencementDate: z.literal("2027-01-01"),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type CbamEmissionsEstimateOutput = z.infer<typeof CbamEmissionsEstimateOutputSchema>;

export const MAX_CBAM_BATCH_ITEMS = 25;

export const CbamBatchCheckItemInputSchema = z
  .object({
    cnCode: CbamCnCodeSchema.describe(
      "8-digit CN code or 10-digit commodity code to screen for CBAM scope (dots/spaces optional)."
    ),
    netMassTonnes: z
      .number()
      .positive()
      .max(10_000_000)
      .optional()
      .describe(
        "Optional net mass in metric tonnes to compute UK default embedded tCO2e when in scope."
      ),
    carbonPricePerTonne: z
      .number()
      .nonnegative()
      .max(10_000)
      .optional()
      .describe(
        "Optional carbon price per tCO2e to estimate financial liability for this line item."
      ),
  })
  .strict();

export type CbamBatchCheckItemInput = z.infer<typeof CbamBatchCheckItemInputSchema>;

export const CbamBatchCheckInputSchema = z
  .object({
    items: z
      .array(CbamBatchCheckItemInputSchema)
      .min(1)
      .max(MAX_CBAM_BATCH_ITEMS)
      .describe(
        "Ordered list of 1 to 25 CN line items to evaluate for UK/EU CBAM scope and optional embedded emissions."
      ),
    regime: CbamRegimeFilterSchema.default("BOTH").describe(
      "CBAM regime scope filter applied across the batch: 'UK', 'EU', or 'BOTH' (default)."
    ),
  })
  .strict();

export type CbamBatchCheckInput = z.infer<typeof CbamBatchCheckInputSchema>;

export const CbamBatchEmissionsBasisSchema = z.enum([
  "UK_HMRC_DEFAULT",
  "ACTUAL_DATA_REQUIRED",
  "MASS_NOT_PROVIDED",
  "OUT_OF_SCOPE",
]);

export const CbamBatchCheckItemResultSchema = z
  .object({
    index: z.number().int().nonnegative(),
    cnCode: z.string().regex(/^\d{8}$/),
    inScopeForRequestedRegime: z.boolean(),
    inScopeUk: z.boolean(),
    inScopeEu: z.boolean(),
    sector: CbamSectorSchema.nullable(),
    description: z.string().nullable(),
    ukDefaultTco2ePerTonne: z.number().nonnegative().nullable(),
    emissionsBasis: CbamBatchEmissionsBasisSchema,
    totalEmbeddedTco2e: z.number().nonnegative().nullable(),
    netEstimatedLiability: z.number().nonnegative().nullable(),
  })
  .strict();

export type CbamBatchCheckItemResult = z.infer<typeof CbamBatchCheckItemResultSchema>;

export const CbamBatchCheckOutputSchema = z
  .object({
    regime: CbamRegimeFilterSchema,
    totalRequested: z.number().int().positive(),
    inScopeCount: z.number().int().nonnegative(),
    outOfScopeCount: z.number().int().nonnegative(),
    itemsRequiringActualDataCount: z.number().int().nonnegative(),
    totalEmbeddedTco2e: z.number().nonnegative().nullable(),
    ukRegistrationThresholdGbp: z.literal(50000),
    results: z.array(CbamBatchCheckItemResultSchema),
    ukCbamCommencementDate: z.literal("2027-01-01"),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type CbamBatchCheckOutput = z.infer<typeof CbamBatchCheckOutputSchema>;
