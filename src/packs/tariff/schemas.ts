import { z } from "zod";

export const TariffLookupInputSchema = z
  .object({
    jurisdiction: z
      .enum(["GB", "US"])
      .describe("Customs tariff jurisdiction: 'GB' for UK Global Online Tariff or 'US' for USITC HTS."),
    code: z
      .string()
      .regex(/^[0-9.]{6,13}$/)
      .describe(
        "6- to 10-digit Harmonized System / commodity code (dots optional, e.g. '3209100000' for GB or '8517.13.00.00' for US)."
      ),
  })
  .strict();

export type TariffLookupInput = z.infer<typeof TariffLookupInputSchema>;

export const TariffRemedySchema = z
  .object({
    remedyId: z.string(),
    listCode: z.string(),
    originIso2: z.string(),
    additionalRatePct: z.number(),
    legalAuthority: z.string(),
  })
  .strict();

export type TariffRemedy = z.infer<typeof TariffRemedySchema>;

export const TariffLookupOutputSchema = z
  .object({
    jurisdiction: z.enum(["GB", "US"]),
    normalizedCode: z.string(),
    description: z.string(),
    baseDutyRatePct: z.number(),
    vatRatePct: z.number().nullable(),
    preferentialRates: z.record(z.string(), z.number()),
    applicableRemedies: z.array(TariffRemedySchema),
    validityEndDate: z.string().nullable(),
    coverageTier: z.literal("preview_sample"),
    snapshotVersion: z.string(),
    sourceTimestampUtc: z.string(),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type TariffLookupOutput = z.infer<typeof TariffLookupOutputSchema>;

export const FreightLandedCostInputSchema = z
  .object({
    originIso2: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .describe("Two-letter uppercase ISO 3166-1 alpha-2 country of origin code (e.g. 'CN', 'DE', 'US')."),
    destination: z
      .enum(["GB", "US"])
      .describe("Import destination customs jurisdiction: 'GB' (United Kingdom) or 'US' (United States)."),
    code: z
      .string()
      .regex(/^[0-9.]{6,13}$/)
      .describe("6- to 10-digit UK commodity code or US HTS tariff code (dots optional)."),
    customsValue: z
      .number()
      .positive()
      .describe("Declared commercial value of the goods in major currency units (must be > 0)."),
    freightCost: z
      .number()
      .nonnegative()
      .describe("International freight shipping cost in major currency units (>= 0)."),
    insuranceCost: z
      .number()
      .nonnegative()
      .describe("Cargo transit insurance cost in major currency units (>= 0)."),
    currency: z
      .enum(["GBP", "USD"])
      .describe("Monetary currency matching the destination ('GBP' for GB imports, 'USD' for US imports)."),
    incoterm: z
      .enum(["EXW", "FOB", "CIF", "DDP"])
      .describe("Shipment Incoterms 2020 delivery basis controlling CIF/FOB customs valuation ('EXW', 'FOB', 'CIF', or 'DDP')."),
    tradeAgreementCode: z
      .string()
      .trim()
      .min(2)
      .max(16)
      .optional()
      .describe("Optional preferential trade agreement code to apply reduced duty rates when eligible (e.g. 'EU', 'USMCA', 'CPT')."),
    transportMode: z
      .enum(["OCEAN", "AIR", "COURIER", "ROAD"])
      .describe("Primary freight transport mode ('OCEAN' applies US Harbor Maintenance Fee on US imports; 'AIR', 'COURIER', or 'ROAD')."),
  })
  .strict();

export type FreightLandedCostInput = z.infer<typeof FreightLandedCostInputSchema>;

export const FreightLandedCostOutputSchema = z
  .object({
    destination: z.enum(["GB", "US"]),
    normalizedCode: z.string(),
    currency: z.enum(["GBP", "USD"]),
    customsValuationBase: z.number(),
    baseDutyAmount: z.number(),
    remedySurchargeAmount: z.number(),
    mpfAmount: z.number(),
    hmfAmount: z.number(),
    importVatAmount: z.number(),
    totalTaxesAndDuties: z.number(),
    totalLandedCost: z.number(),
    deMinimisApplied: z.boolean(),
    appliedRules: z.array(z.string()),
    coverageTier: z.literal("preview_sample"),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type FreightLandedCostOutput = z.infer<typeof FreightLandedCostOutputSchema>;

export const MAX_TARIFF_LOOKUP_BATCH_ITEMS = 25;
export const MAX_FREIGHT_LANDED_COST_BATCH_ITEMS = 20;

export const TariffLookupBatchInputSchema = z
  .object({
    items: z
      .array(TariffLookupInputSchema)
      .min(1)
      .max(MAX_TARIFF_LOOKUP_BATCH_ITEMS)
      .describe("Ordered list of 1 to 25 UK/US tariff lookup requests to evaluate in a single batch call."),
  })
  .strict();

export type TariffLookupBatchInput = z.infer<typeof TariffLookupBatchInputSchema>;

export const TariffLookupBatchItemResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      index: z.number().int().nonnegative(),
      jurisdiction: z.enum(["GB", "US"]),
      requestedCode: z.string(),
      data: TariffLookupOutputSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      index: z.number().int().nonnegative(),
      jurisdiction: z.enum(["GB", "US"]),
      requestedCode: z.string(),
      error: z.string(),
    })
    .strict(),
]);

export type TariffLookupBatchItemResult = z.infer<typeof TariffLookupBatchItemResultSchema>;

export const TariffLookupBatchOutputSchema = z
  .object({
    totalRequested: z.number().int().positive(),
    foundCount: z.number().int().nonnegative(),
    notFoundCount: z.number().int().nonnegative(),
    results: z.array(TariffLookupBatchItemResultSchema),
    coverageTier: z.literal("preview_sample"),
    snapshotVersion: z.string(),
    sourceTimestampUtc: z.string(),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type TariffLookupBatchOutput = z.infer<typeof TariffLookupBatchOutputSchema>;

export const FreightLandedCostBatchInputSchema = z
  .object({
    items: z
      .array(FreightLandedCostInputSchema)
      .min(1)
      .max(MAX_FREIGHT_LANDED_COST_BATCH_ITEMS)
      .describe("Ordered list of 1 to 20 shipment landed-cost calculations to run with per-row error isolation."),
  })
  .strict();

export type FreightLandedCostBatchInput = z.infer<typeof FreightLandedCostBatchInputSchema>;

export const FreightLandedCostBatchItemResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      index: z.number().int().nonnegative(),
      data: FreightLandedCostOutputSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      index: z.number().int().nonnegative(),
      error: z.string(),
    })
    .strict(),
]);

export type FreightLandedCostBatchItemResult = z.infer<
  typeof FreightLandedCostBatchItemResultSchema
>;

export const FreightLandedCostBatchOutputSchema = z
  .object({
    totalRequested: z.number().int().positive(),
    succeededCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    results: z.array(FreightLandedCostBatchItemResultSchema),
    coverageTier: z.literal("preview_sample"),
    snapshotVersion: z.string(),
    sourceTimestampUtc: z.string(),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type FreightLandedCostBatchOutput = z.infer<typeof FreightLandedCostBatchOutputSchema>;
