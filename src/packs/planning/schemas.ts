import { z } from "zod";

export const DwellingTypeSchema = z.enum(["DETACHED", "SEMI_DETACHED", "TERRACED"]);
export type DwellingType = z.infer<typeof DwellingTypeSchema>;

export const GpdoClassAInputSchema = z
  .object({
    dwellingType: DwellingTypeSchema,
    storeys: z.enum(["SINGLE", "TWO_OR_MORE"]),
    rearProjectionM: z.number().positive().max(50),
    maxHeightM: z.number().positive().max(20),
    eavesHeightM: z.number().positive().max(20),
    distanceToBoundaryM: z.number().nonnegative().max(100),
    existingHouseRidgeHeightM: z.number().positive().max(25),
    existingHouseEavesHeightM: z.number().positive().max(20),
    originalCurtilageAreaSqm: z.number().positive(),
    existingExtensionsFootprintSqm: z.number().nonnegative().default(0),
    proposedFootprintSqm: z.number().positive(),
    isArticle23Land: z.boolean().default(false),
    isListedBuilding: z.boolean().default(false),
    extendsBeyondSideWall: z.boolean().default(false),
    proposedWidthRatioOfOriginalHouse: z.number().positive().max(2).optional(),
  })
  .strict();

export type GpdoClassAInput = z.infer<typeof GpdoClassAInputSchema>;

export const GpdoBreachSchema = z
  .object({
    citation: z.string().min(1),
    ruleId: z.string().min(1),
    summary: z.string().min(1),
    measuredValue: z.union([z.number(), z.boolean()]),
    statutoryLimit: z.union([z.number(), z.boolean()]),
  })
  .strict();

export type GpdoBreach = z.infer<typeof GpdoBreachSchema>;

export const GpdoVerdictSchema = z.enum([
  "PERMITTED",
  "PRIOR_APPROVAL_REQUIRED",
  "FULL_PLANNING_REQUIRED",
]);

export type GpdoVerdict = z.infer<typeof GpdoVerdictSchema>;

export const GpdoVerdictOutputSchema = z
  .object({
    verdict: GpdoVerdictSchema,
    curtilageCoveragePct: z.number().nonnegative(),
    breaches: z.array(GpdoBreachSchema),
    allowancesRemaining: z.record(z.string(), z.number()),
    statutoryBasis: z.literal("SI 2015/596 (as amended)"),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type GpdoVerdictOutput = z.infer<typeof GpdoVerdictOutputSchema>;

export const GpdoOutbuildingInputSchema = z
  .object({
    maxHeightM: z.number().positive(),
    eavesHeightM: z.number().positive(),
    roofType: z.enum(["DUAL_PITCHED", "OTHER"]),
    distanceToBoundaryM: z.number().nonnegative(),
    forwardOfPrincipalElevation: z.boolean(),
    proposedFootprintSqm: z.number().positive(),
    originalCurtilageAreaSqm: z.number().positive(),
    existingBuildingsCurtilageSqm: z.number().nonnegative().default(0),
  })
  .strict();

export type GpdoOutbuildingInput = z.infer<typeof GpdoOutbuildingInputSchema>;

export const GpdoLoftInputSchema = z
  .object({
    additionalVolumeCubicM: z.number().positive(),
    existingRoofAdditionsCubicM: z.number().nonnegative().default(0),
    exceedsExistingRoofRidge: z.boolean(),
    extendsBeyondPrincipalElevationFrontingHighway: z.boolean(),
    eavesSetbackCm: z.number().nonnegative(),
  })
  .strict();

export type GpdoLoftInput = z.infer<typeof GpdoLoftInputSchema>;

export const GpdoOutbuildingLoftInputSchema = z
  .object({
    assessmentType: z.enum(["CLASS_E_OUTBUILDING", "CLASS_B_LOFT", "BOTH"]),
    dwellingType: DwellingTypeSchema,
    isArticle23Land: z.boolean().default(false),
    isListedBuilding: z.boolean().default(false),
    outbuilding: GpdoOutbuildingInputSchema.optional(),
    loft: GpdoLoftInputSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      (value.assessmentType === "CLASS_E_OUTBUILDING" || value.assessmentType === "BOTH") &&
      value.outbuilding === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["outbuilding"],
        message: "outbuilding details are required when assessmentType includes CLASS_E_OUTBUILDING.",
      });
    }
    if (
      (value.assessmentType === "CLASS_B_LOFT" || value.assessmentType === "BOTH") &&
      value.loft === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["loft"],
        message: "loft details are required when assessmentType includes CLASS_B_LOFT.",
      });
    }
  });

export type GpdoOutbuildingLoftInput = z.infer<typeof GpdoOutbuildingLoftInputSchema>;

const DwellingLimitMapSchema = z
  .object({
    DETACHED: z.number().positive(),
    SEMI_DETACHED: z.number().positive(),
    TERRACED: z.number().positive(),
  })
  .strict();

export const ClassARuleSchema = z
  .object({
    maxCurtilageCoveragePct: z.number().positive().max(100),
    singleStoreyMaxHeightM: z.number().positive(),
    eavesWithin2mMaxHeightM: z.number().positive(),
    boundaryThresholdM: z.number().positive(),
    rearProjectionSinglePdM: DwellingLimitMapSchema,
    rearProjectionSinglePriorApprovalM: DwellingLimitMapSchema,
    twoStoreyMaxRearProjectionM: z.number().positive(),
    twoStoreyMinRearBoundaryDistanceM: z.number().positive(),
    sideExtensionMaxHeightM: z.number().positive(),
    sideExtensionMaxWidthRatio: z.number().positive().max(1),
  })
  .strict();

export type ClassARule = z.infer<typeof ClassARuleSchema>;

export const ClassERuleSchema = z
  .object({
    maxCurtilageCoveragePct: z.number().positive().max(100),
    maxEavesHeightM: z.number().positive(),
    boundaryThresholdM: z.number().positive(),
    within2mMaxHeightM: z.number().positive(),
    dualPitchedMaxHeightM: z.number().positive(),
    otherRoofMaxHeightM: z.number().positive(),
  })
  .strict();

export type ClassERule = z.infer<typeof ClassERuleSchema>;

export const ClassBRuleSchema = z
  .object({
    maxAdditionalVolumeCubicM: DwellingLimitMapSchema,
    minEavesSetbackCm: z.number().nonnegative(),
    prohibitedOnArticle23Land: z.boolean(),
  })
  .strict();

export type ClassBRule = z.infer<typeof ClassBRuleSchema>;
