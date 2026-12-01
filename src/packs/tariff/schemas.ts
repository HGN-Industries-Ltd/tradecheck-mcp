import { z } from "zod";

export const TariffLookupInputSchema = z
  .object({
    jurisdiction: z.enum(["GB", "US"]),
    code: z.string().regex(/^[0-9.]{6,13}$/),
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
    snapshotVersion: z.string(),
    sourceTimestampUtc: z.string(),
  })
  .strict();

export type TariffLookupOutput = z.infer<typeof TariffLookupOutputSchema>;

export const FreightLandedCostInputSchema = z
  .object({
    originIso2: z.string().regex(/^[A-Z]{2}$/),
    destination: z.enum(["GB", "US"]),
    code: z.string().regex(/^[0-9.]{6,13}$/),
    customsValue: z.number().positive(),
    freightCost: z.number().nonnegative(),
    insuranceCost: z.number().nonnegative(),
    currency: z.enum(["GBP", "USD"]),
    incoterm: z.enum(["EXW", "FOB", "CIF", "DDP"]),
    tradeAgreementCode: z.string().trim().min(2).max(16).optional(),
    transportMode: z.enum(["OCEAN", "AIR", "COURIER", "ROAD"]),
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
    snapshotSha256: z.string(),
  })
  .strict();

export type FreightLandedCostOutput = z.infer<typeof FreightLandedCostOutputSchema>;

export const MAX_TARIFF_LOOKUP_BATCH_ITEMS = 25;
export const MAX_FREIGHT_LANDED_COST_BATCH_ITEMS = 20;

export const TariffLookupBatchInputSchema = z
  .object({
    items: z.array(TariffLookupInputSchema).min(1).max(MAX_TARIFF_LOOKUP_BATCH_ITEMS),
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
    snapshotVersion: z.string(),
    sourceTimestampUtc: z.string(),
  })
  .strict();

export type TariffLookupBatchOutput = z.infer<typeof TariffLookupBatchOutputSchema>;

export const FreightLandedCostBatchInputSchema = z
  .object({
    items: z.array(FreightLandedCostInputSchema).min(1).max(MAX_FREIGHT_LANDED_COST_BATCH_ITEMS),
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
    snapshotVersion: z.string(),
    sourceTimestampUtc: z.string(),
  })
  .strict();

export type FreightLandedCostBatchOutput = z.infer<typeof FreightLandedCostBatchOutputSchema>;
