import { z } from "zod";

export const AmlFatfStatusSchema = z.enum(["BLACK_LIST", "GREY_LIST", "NONE"]);
export type AmlFatfStatus = z.infer<typeof AmlFatfStatusSchema>;

export const AmlEuTaxStatusSchema = z.enum(["ANNEX_I_BLACKLIST", "ANNEX_II_GREYLIST", "NONE"]);
export type AmlEuTaxStatus = z.infer<typeof AmlEuTaxStatusSchema>;

export const AmlRiskTierSchema = z.enum(["PROHIBITED", "HIGH", "ELEVATED", "STANDARD"]);
export type AmlRiskTier = z.infer<typeof AmlRiskTierSchema>;

const Iso2CodeSchema = z.string().trim().regex(/^[A-Za-z]{2}$/);

export const AmlCountryRiskInputSchema = z
  .object({
    countryIso2: Iso2CodeSchema.describe(
      "Two-letter ISO 3166-1 alpha-2 country code to assess against FATF (Oct 2026), UK MLR 2017 HRTC, EU Tax List, UK/EU arms embargoes, and US OFAC embargoes (e.g. 'IR', 'VG', 'GB')."
    ),
  })
  .strict();

export type AmlCountryRiskInput = z.infer<typeof AmlCountryRiskInputSchema>;

export const AmlCountryRiskFieldsSchema = z
  .object({
    countryIso2: z.string().regex(/^[A-Z]{2}$/),
    countryName: z.string().nullable(),
    listedOnAnySchedule: z.boolean(),
    riskTier: AmlRiskTierSchema,
    fatfStatus: AmlFatfStatusSchema,
    ukMlrHighRisk: z.boolean(),
    ukMlrEddRequired: z.boolean(),
    euTaxStatus: AmlEuTaxStatusSchema,
    ukArmsEmbargo: z.boolean(),
    ofacComprehensiveEmbargo: z.boolean(),
    euRestrictiveMeasures: z.boolean(),
    complianceActions: z.array(z.string()),
    statutorySources: z.array(z.string()),
    effectiveFrom: z.string(),
  })
  .strict();

export type AmlCountryRiskFields = z.infer<typeof AmlCountryRiskFieldsSchema>;

export const AmlCountryRiskOutputSchema = AmlCountryRiskFieldsSchema.extend({
  snapshotBuiltAtUtc: z.string(),
  snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
  fatfCitation: z.string(),
  fatfAdaptationDisclaimer: z.string(),
  complianceNotice: z.string(),
}).strict();

export type AmlCountryRiskOutput = z.infer<typeof AmlCountryRiskOutputSchema>;

export const MAX_AML_CORRIDOR_INTERMEDIARIES = 5;

export const AmlCorridorScreenInputSchema = z
  .object({
    originIso2: Iso2CodeSchema.describe(
      "Two-letter ISO 3166-1 alpha-2 country code of payment or shipment origin."
    ),
    destinationIso2: Iso2CodeSchema.describe(
      "Two-letter ISO 3166-1 alpha-2 country code of final payment or shipment destination."
    ),
    intermediaryIso2: z
      .array(
        Iso2CodeSchema.describe(
          "Two-letter ISO 3166-1 alpha-2 country code of a transit, correspondent bank, or intermediary jurisdiction."
        )
      )
      .max(MAX_AML_CORRIDOR_INTERMEDIARIES)
      .default([])
      .describe(
        "Optional ordered list of up to 5 intermediary or transit ISO 3166-1 alpha-2 jurisdictions along the corridor."
      ),
  })
  .strict();

export type AmlCorridorScreenInput = z.infer<typeof AmlCorridorScreenInputSchema>;

export const AmlCorridorLegRoleSchema = z.enum(["ORIGIN", "INTERMEDIARY", "DESTINATION"]);
export type AmlCorridorLegRole = z.infer<typeof AmlCorridorLegRoleSchema>;

export const AmlCorridorLegSchema = AmlCountryRiskFieldsSchema.extend({
  roles: z.array(AmlCorridorLegRoleSchema).min(1),
}).strict();

export type AmlCorridorLeg = z.infer<typeof AmlCorridorLegSchema>;

export const AmlCorridorScreenOutputSchema = z
  .object({
    originIso2: z.string().regex(/^[A-Z]{2}$/),
    destinationIso2: z.string().regex(/^[A-Z]{2}$/),
    highestRiskTier: AmlRiskTierSchema,
    corridorEddRequired: z.boolean(),
    blockedByEmbargo: z.boolean(),
    flaggedJurisdictions: z.array(z.string().regex(/^[A-Z]{2}$/)),
    legs: z.array(AmlCorridorLegSchema),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    fatfCitation: z.string(),
    fatfAdaptationDisclaimer: z.string(),
    complianceNotice: z.string(),
  })
  .strict();

export type AmlCorridorScreenOutput = z.infer<typeof AmlCorridorScreenOutputSchema>;

export const MAX_AML_BATCH_COUNTRIES = 25;

export const AmlCountryRiskBatchInputSchema = z
  .object({
    countries: z
      .array(
        Iso2CodeSchema.describe(
          "Two-letter ISO 3166-1 alpha-2 jurisdiction code to screen."
        )
      )
      .min(1)
      .max(MAX_AML_BATCH_COUNTRIES)
      .describe(
        "Ordered list of 1 to 25 ISO 3166-1 alpha-2 country codes to assess in a single batch call."
      ),
  })
  .strict();

export type AmlCountryRiskBatchInput = z.infer<typeof AmlCountryRiskBatchInputSchema>;

export const AmlCountryRiskBatchItemResultSchema = AmlCountryRiskFieldsSchema.extend({
  index: z.number().int().nonnegative(),
}).strict();

export type AmlCountryRiskBatchItemResult = z.infer<typeof AmlCountryRiskBatchItemResultSchema>;

export const AmlCountryRiskBatchOutputSchema = z
  .object({
    totalRequested: z.number().int().positive(),
    summaryByRiskTier: z
      .object({
        PROHIBITED: z.number().int().nonnegative(),
        HIGH: z.number().int().nonnegative(),
        ELEVATED: z.number().int().nonnegative(),
        STANDARD: z.number().int().nonnegative(),
      })
      .strict(),
    eddRequiredCount: z.number().int().nonnegative(),
    results: z.array(AmlCountryRiskBatchItemResultSchema),
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    fatfCitation: z.string(),
    fatfAdaptationDisclaimer: z.string(),
    complianceNotice: z.string(),
  })
  .strict();

export type AmlCountryRiskBatchOutput = z.infer<typeof AmlCountryRiskBatchOutputSchema>;
