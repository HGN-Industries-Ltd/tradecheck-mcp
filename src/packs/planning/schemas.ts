import { z } from "zod";

export const DwellingTypeSchema = z.enum(["DETACHED", "SEMI_DETACHED", "TERRACED"]);
export type DwellingType = z.infer<typeof DwellingTypeSchema>;

export const GpdoClassAInputSchema = z
  .object({
    dwellingType: DwellingTypeSchema.describe(
      "House type under England GPDO Part 1 Class A ('DETACHED', 'SEMI_DETACHED', or 'TERRACED')."
    ),
    storeys: z
      .enum(["SINGLE", "TWO_OR_MORE"])
      .describe("Number of storeys in the proposed extension ('SINGLE' or 'TWO_OR_MORE')."),
    rearProjectionM: z
      .number()
      .positive()
      .max(50)
      .describe("Rear projection depth in metres measured beyond the rear wall of the original dwellinghouse."),
    maxHeightM: z
      .number()
      .positive()
      .max(20)
      .describe("Maximum overall ridge/top height of the proposed extension in metres above ground level."),
    eavesHeightM: z
      .number()
      .positive()
      .max(20)
      .describe("Height of the proposed extension's eaves in metres above ground level."),
    distanceToBoundaryM: z
      .number()
      .nonnegative()
      .max(100)
      .describe("Shortest distance in metres from the proposed extension to the nearest plot boundary."),
    existingHouseRidgeHeightM: z
      .number()
      .positive()
      .max(25)
      .describe("Highest roof ridge height of the existing dwellinghouse in metres."),
    existingHouseEavesHeightM: z
      .number()
      .positive()
      .max(20)
      .describe("Eaves height of the existing dwellinghouse in metres."),
    originalCurtilageAreaSqm: z
      .number()
      .positive()
      .describe("Total area of the curtilage (excluding the footprint of the original house) in square metres."),
    existingExtensionsFootprintSqm: z
      .number()
      .nonnegative()
      .default(0)
      .describe("Ground footprint in square metres already covered by existing extensions or outbuildings within the curtilage (default 0)."),
    proposedFootprintSqm: z
      .number()
      .positive()
      .describe("Ground footprint area of the proposed extension in square metres."),
    isArticle23Land: z
      .boolean()
      .default(false)
      .describe("True if the dwelling sits on Article 2(3) designated land (Conservation Area, National Park, AONB, World Heritage Site, or The Broads)."),
    isListedBuilding: z
      .boolean()
      .default(false)
      .describe("True if the dwellinghouse is a statutory Listed Building (removes Class A permitted development rights)."),
    extendsBeyondSideWall: z
      .boolean()
      .default(false)
      .describe("True if the proposed extension projects beyond a wall forming a side elevation of the original dwellinghouse."),
    proposedWidthRatioOfOriginalHouse: z
      .number()
      .positive()
      .max(2)
      .optional()
      .describe("Ratio of proposed side-extension width to the width of the original dwellinghouse (e.g. 0.5 = 50% width limit)."),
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
    snapshotBuiltAtUtc: z.string(),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    complianceNotice: z.string(),
    attributionNotice: z.string(),
  })
  .strict();

export type GpdoVerdictOutput = z.infer<typeof GpdoVerdictOutputSchema>;

export const GpdoOutbuildingInputSchema = z
  .object({
    maxHeightM: z
      .number()
      .positive()
      .describe("Maximum overall height of the proposed Class E outbuilding in metres."),
    eavesHeightM: z
      .number()
      .positive()
      .describe("Eaves height of the proposed outbuilding in metres (statutory Class E limit is 2.5m)."),
    roofType: z
      .enum(["DUAL_PITCHED", "OTHER"])
      .describe("Outbuilding roof geometry ('DUAL_PITCHED' allows up to 4.0m max height beyond 2m from boundary; 'OTHER' caps at 3.0m)."),
    distanceToBoundaryM: z
      .number()
      .nonnegative()
      .describe("Shortest horizontal distance in metres from the outbuilding to the curtilage boundary."),
    forwardOfPrincipalElevation: z
      .boolean()
      .describe("True if any part of the outbuilding sits forward of a wall forming the principal elevation of the original house."),
    proposedFootprintSqm: z
      .number()
      .positive()
      .describe("Ground footprint area of the proposed outbuilding in square metres."),
    originalCurtilageAreaSqm: z
      .number()
      .positive()
      .describe("Total curtilage area (excluding original house footprint) in square metres."),
    existingBuildingsCurtilageSqm: z
      .number()
      .nonnegative()
      .default(0)
      .describe("Area in square metres already covered by existing outbuildings and extensions within the curtilage (default 0)."),
  })
  .strict();

export type GpdoOutbuildingInput = z.infer<typeof GpdoOutbuildingInputSchema>;

export const GpdoLoftInputSchema = z
  .object({
    additionalVolumeCubicM: z
      .number()
      .positive()
      .describe("Proposed additional roof space volume in cubic metres under GPDO Part 1 Class B."),
    existingRoofAdditionsCubicM: z
      .number()
      .nonnegative()
      .default(0)
      .describe("Volume in cubic metres of any previous roof additions already constructed on the original house (default 0)."),
    exceedsExistingRoofRidge: z
      .boolean()
      .describe("True if any part of the proposed loft addition would exceed the highest part of the existing roof."),
    extendsBeyondPrincipalElevationFrontingHighway: z
      .boolean()
      .describe("True if the loft addition extends beyond the plane of an existing roof slope forming the principal elevation fronting a highway."),
    eavesSetbackCm: z
      .number()
      .nonnegative()
      .describe("Setback distance in centimetres measured along the original roof plane from the outer edge of the eaves (statutory minimum 20cm)."),
  })
  .strict();

export type GpdoLoftInput = z.infer<typeof GpdoLoftInputSchema>;

export const GpdoOutbuildingLoftInputSchema = z
  .object({
    assessmentType: z
      .enum(["CLASS_E_OUTBUILDING", "CLASS_B_LOFT", "BOTH"])
      .describe("Which GPDO Part 1 statutory assessment to run: 'CLASS_E_OUTBUILDING', 'CLASS_B_LOFT', or 'BOTH'."),
    dwellingType: DwellingTypeSchema.describe(
      "House type governing Class B roof volume allowances ('TERRACED' 40 m3; 'DETACHED' or 'SEMI_DETACHED' 50 m3)."
    ),
    isArticle23Land: z
      .boolean()
      .default(false)
      .describe("True if the property is on Article 2(3) designated land (Conservation Area, National Park, AONB, World Heritage Site, or The Broads)."),
    isListedBuilding: z
      .boolean()
      .default(false)
      .describe("True if the property is a statutory Listed Building."),
    outbuilding: GpdoOutbuildingInputSchema.optional().describe(
      "Proposed Class E outbuilding dimensions and siting (required when assessmentType is 'CLASS_E_OUTBUILDING' or 'BOTH')."
    ),
    loft: GpdoLoftInputSchema.optional().describe(
      "Proposed Class B loft/roof addition measurements (required when assessmentType is 'CLASS_B_LOFT' or 'BOTH')."
    ),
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
