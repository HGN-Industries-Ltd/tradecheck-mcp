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
