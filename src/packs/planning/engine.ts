import { OGL_V3_ATTRIBUTIONS, buildSnapshotAccuracyNotice } from "../../compliance/attributions.js";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import {
  ClassARuleSchema,
  ClassBRuleSchema,
  ClassERuleSchema,
  GpdoVerdictOutputSchema,
  type GpdoBreach,
  type GpdoClassAInput,
  type GpdoOutbuildingLoftInput,
  type GpdoVerdict,
  type GpdoVerdictOutput,
} from "./schemas.js";

const STATUTORY_BASIS = "SI 2015/596 (as amended)" as const;

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function evaluateClassARearExtension(
  store: ReadOnlySnapshotStore,
  input: GpdoClassAInput
): GpdoVerdictOutput {
  const ruleRecord = store.getGpdoRule("CLASS_A");
  const rules = ClassARuleSchema.parse(ruleRecord.rule);
  const meta = store.getMetadata();
  const snapshotSha256 = meta.sqliteSha256;

  const breaches: GpdoBreach[] = [];
  let requiresFullPlanning = false;
  let requiresPriorApproval = false;

  const addFullPlanningBreach = (breach: GpdoBreach): void => {
    breaches.push(breach);
    requiresFullPlanning = true;
  };

  if (input.isListedBuilding) {
    addFullPlanningBreach({
      citation: "SI 2015/596 Schedule 2, Part 1, Class A (Listed Building exclusion)",
      ruleId: "LISTED_BUILDING_EXCLUSION",
      summary: "Permitted development rights under Part 1 do not apply to listed buildings.",
      measuredValue: true,
      statutoryLimit: false,
    });
  }

  const totalFootprintSqm = input.existingExtensionsFootprintSqm + input.proposedFootprintSqm;
  const rawCurtilageCoveragePct = (totalFootprintSqm / input.originalCurtilageAreaSqm) * 100;
  const curtilageCoveragePct = roundTo2(rawCurtilageCoveragePct);

  if (rawCurtilageCoveragePct > rules.maxCurtilageCoveragePct) {
    addFullPlanningBreach({
      citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(b)",
      ruleId: "CLASS_A_CURTILAGE_50PCT",
      summary: `Total curtilage coverage (${curtilageCoveragePct}%) exceeds statutory ${rules.maxCurtilageCoveragePct}% limit.`,
      measuredValue: curtilageCoveragePct,
      statutoryLimit: rules.maxCurtilageCoveragePct,
    });
  }

  if (input.maxHeightM > input.existingHouseRidgeHeightM) {
    addFullPlanningBreach({
      citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(c)",
      ruleId: "CLASS_A_EXCEEDS_RIDGE_HEIGHT",
      summary: `Proposed height (${input.maxHeightM}m) exceeds existing dwellinghouse highest roof part (${input.existingHouseRidgeHeightM}m).`,
      measuredValue: input.maxHeightM,
      statutoryLimit: input.existingHouseRidgeHeightM,
    });
  }

  if (input.eavesHeightM > input.existingHouseEavesHeightM) {
    addFullPlanningBreach({
      citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(d)",
      ruleId: "CLASS_A_EXCEEDS_EAVES_HEIGHT",
      summary: `Proposed eaves height (${input.eavesHeightM}m) exceeds existing dwellinghouse eaves (${input.existingHouseEavesHeightM}m).`,
      measuredValue: input.eavesHeightM,
      statutoryLimit: input.existingHouseEavesHeightM,
    });
  }

  const isWithinBoundaryThreshold = input.distanceToBoundaryM <= rules.boundaryThresholdM;
  if (isWithinBoundaryThreshold && input.eavesHeightM > rules.eavesWithin2mMaxHeightM) {
    addFullPlanningBreach({
      citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(i)",
      ruleId: "CLASS_A_BOUNDARY_EAVES_HEIGHT",
      summary: `Extension within ${rules.boundaryThresholdM}m of boundary has eaves height (${input.eavesHeightM}m) exceeding ${rules.eavesWithin2mMaxHeightM}m limit.`,
      measuredValue: input.eavesHeightM,
      statutoryLimit: rules.eavesWithin2mMaxHeightM,
    });
  }

  const singlePdLimitM = rules.rearProjectionSinglePdM[input.dwellingType];
  const singlePriorApprovalLimitM = rules.rearProjectionSinglePriorApprovalM[input.dwellingType];

  if (input.storeys === "SINGLE") {
    if (input.maxHeightM > rules.singleStoreyMaxHeightM) {
      addFullPlanningBreach({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(f)(ii)",
        ruleId: "CLASS_A_SINGLE_STOREY_MAX_HEIGHT",
        summary: `Single-storey rear extension height (${input.maxHeightM}m) exceeds ${rules.singleStoreyMaxHeightM}m limit.`,
        measuredValue: input.maxHeightM,
        statutoryLimit: rules.singleStoreyMaxHeightM,
      });
    }

    if (input.isArticle23Land) {
      if (input.rearProjectionM > singlePdLimitM) {
        addFullPlanningBreach({
          citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(f) & Class A.1(g)",
          ruleId: "CLASS_A_ARTICLE23_NO_PRIOR_APPROVAL",
          summary: `Single-storey rear projection (${input.rearProjectionM}m) exceeds ${singlePdLimitM}m limit; larger home Prior Approval under Class A.1(g) is unavailable on Article 2(3) land.`,
          measuredValue: input.rearProjectionM,
          statutoryLimit: singlePdLimitM,
        });
      }
    } else if (input.rearProjectionM > singlePriorApprovalLimitM) {
      addFullPlanningBreach({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(g)",
        ruleId: "CLASS_A_EXCEEDS_PRIOR_APPROVAL_PROJECTION",
        summary: `Single-storey rear projection (${input.rearProjectionM}m) exceeds ${singlePriorApprovalLimitM}m maximum Prior Approval limit for ${input.dwellingType}.`,
        measuredValue: input.rearProjectionM,
        statutoryLimit: singlePriorApprovalLimitM,
      });
    } else if (input.rearProjectionM > singlePdLimitM) {
      breaches.push({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(f) & Class A.1(g)",
        ruleId: "CLASS_A_PRIOR_APPROVAL_REQUIRED",
        summary: `Single-storey rear projection (${input.rearProjectionM}m) exceeds ${singlePdLimitM}m standard PD limit and requires Neighbour Consultation Prior Approval (up to ${singlePriorApprovalLimitM}m).`,
        measuredValue: input.rearProjectionM,
        statutoryLimit: singlePdLimitM,
      });
      requiresPriorApproval = true;
    }
  } else {
    if (input.isArticle23Land) {
      addFullPlanningBreach({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.2(c)",
        ruleId: "CLASS_A_ARTICLE23_NO_TWO_STOREY_REAR",
        summary: "Extensions of more than a single storey beyond the rear wall are prohibited on Article 2(3) land.",
        measuredValue: true,
        statutoryLimit: false,
      });
    }

    if (input.rearProjectionM > rules.twoStoreyMaxRearProjectionM) {
      addFullPlanningBreach({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(h)(i)",
        ruleId: "CLASS_A_TWO_STOREY_MAX_PROJECTION",
        summary: `Multi-storey rear projection (${input.rearProjectionM}m) exceeds ${rules.twoStoreyMaxRearProjectionM}m limit.`,
        measuredValue: input.rearProjectionM,
        statutoryLimit: rules.twoStoreyMaxRearProjectionM,
      });
    }

    if (input.distanceToBoundaryM < rules.twoStoreyMinRearBoundaryDistanceM) {
      addFullPlanningBreach({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(h)(ii)",
        ruleId: "CLASS_A_TWO_STOREY_MIN_BOUNDARY_DISTANCE",
        summary: `Multi-storey rear extension distance to rear boundary (${input.distanceToBoundaryM}m) is below the ${rules.twoStoreyMinRearBoundaryDistanceM}m minimum.`,
        measuredValue: input.distanceToBoundaryM,
        statutoryLimit: rules.twoStoreyMinRearBoundaryDistanceM,
      });
    }
  }

  if (input.extendsBeyondSideWall) {
    if (input.isArticle23Land) {
      addFullPlanningBreach({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.2(b)",
        ruleId: "CLASS_A_ARTICLE23_NO_SIDE_EXTENSION",
        summary: "Extensions beyond a side elevation wall are prohibited on Article 2(3) land.",
        measuredValue: true,
        statutoryLimit: false,
      });
    }

    if (input.maxHeightM > rules.sideExtensionMaxHeightM) {
      addFullPlanningBreach({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(j)(i)",
        ruleId: "CLASS_A_SIDE_EXTENSION_MAX_HEIGHT",
        summary: `Side extension height (${input.maxHeightM}m) exceeds ${rules.sideExtensionMaxHeightM}m limit.`,
        measuredValue: input.maxHeightM,
        statutoryLimit: rules.sideExtensionMaxHeightM,
      });
    }

    if (input.storeys !== "SINGLE") {
      addFullPlanningBreach({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(j)(ii)",
        ruleId: "CLASS_A_SIDE_EXTENSION_SINGLE_STOREY_ONLY",
        summary: "Side extensions exceeding a single storey are not permitted development.",
        measuredValue: true,
        statutoryLimit: false,
      });
    }

    if (
      input.proposedWidthRatioOfOriginalHouse !== undefined &&
      input.proposedWidthRatioOfOriginalHouse > rules.sideExtensionMaxWidthRatio
    ) {
      addFullPlanningBreach({
        citation: "SI 2015/596 Schedule 2, Part 1, Class A.1(j)(iii)",
        ruleId: "CLASS_A_SIDE_EXTENSION_MAX_WIDTH",
        summary: `Side extension width ratio (${input.proposedWidthRatioOfOriginalHouse}) exceeds ${rules.sideExtensionMaxWidthRatio} (50% of original dwellinghouse).`,
        measuredValue: input.proposedWidthRatioOfOriginalHouse,
        statutoryLimit: rules.sideExtensionMaxWidthRatio,
      });
    }
  }

  const verdict: GpdoVerdict = requiresFullPlanning
    ? "FULL_PLANNING_REQUIRED"
    : requiresPriorApproval
      ? "PRIOR_APPROVAL_REQUIRED"
      : "PERMITTED";

  const maxAllowedCurtilageSqm =
    input.originalCurtilageAreaSqm * (rules.maxCurtilageCoveragePct / 100);
  const pdProjectionCapM =
    input.storeys === "SINGLE" ? singlePdLimitM : rules.twoStoreyMaxRearProjectionM;
  const priorApprovalRemainingM =
    input.storeys === "SINGLE" && !input.isArticle23Land && !input.isListedBuilding
      ? roundTo2(Math.max(0, singlePriorApprovalLimitM - input.rearProjectionM))
      : 0;
  const effectiveHeightCapM = Math.min(
    input.existingHouseRidgeHeightM,
    input.storeys === "SINGLE" ? rules.singleStoreyMaxHeightM : input.existingHouseRidgeHeightM,
    input.extendsBeyondSideWall ? rules.sideExtensionMaxHeightM : input.existingHouseRidgeHeightM
  );
  const effectiveEavesCapM = isWithinBoundaryThreshold
    ? Math.min(input.existingHouseEavesHeightM, rules.eavesWithin2mMaxHeightM)
    : input.existingHouseEavesHeightM;

  return GpdoVerdictOutputSchema.parse({
    verdict,
    curtilageCoveragePct,
    breaches,
    allowancesRemaining: {
      curtilageAreaRemainingSqm: roundTo2(Math.max(0, maxAllowedCurtilageSqm - totalFootprintSqm)),
      rearProjectionPdRemainingM: roundTo2(Math.max(0, pdProjectionCapM - input.rearProjectionM)),
      rearProjectionPriorApprovalRemainingM: priorApprovalRemainingM,
      maxHeightRemainingM: roundTo2(Math.max(0, effectiveHeightCapM - input.maxHeightM)),
      eavesHeightRemainingM: roundTo2(Math.max(0, effectiveEavesCapM - input.eavesHeightM)),
    },
    statutoryBasis: STATUTORY_BASIS,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256,
    complianceNotice: buildSnapshotAccuracyNotice(snapshotSha256, meta.builtAtUtc, "England GPDO 2015 Class A statutory rules"),
    attributionNotice: OGL_V3_ATTRIBUTIONS.gpdo,
  });
}

export function evaluateOutbuildingAndLoft(
  store: ReadOnlySnapshotStore,
  input: GpdoOutbuildingLoftInput
): GpdoVerdictOutput {
  const meta = store.getMetadata();
  const snapshotSha256 = meta.sqliteSha256;
  const breaches: GpdoBreach[] = [];
  const allowancesRemaining: Record<string, number> = {};
  let curtilageCoveragePct = 0;

  if (input.isListedBuilding) {
    const classScope =
      input.assessmentType === "CLASS_E_OUTBUILDING"
        ? "Class E"
        : input.assessmentType === "CLASS_B_LOFT"
          ? "Class B"
          : "Class B & Class E";
    breaches.push({
      citation: `SI 2015/596 Schedule 2, Part 1, ${classScope} (Listed Building exclusion)`,
      ruleId: "LISTED_BUILDING_EXCLUSION",
      summary: "Permitted development rights under Part 1 do not apply to listed buildings.",
      measuredValue: true,
      statutoryLimit: false,
    });
  }

  if (input.assessmentType === "CLASS_E_OUTBUILDING" || input.assessmentType === "BOTH") {
    const outbuilding = input.outbuilding;
    if (!outbuilding) {
      throw new Error("outbuilding input is required for CLASS_E_OUTBUILDING assessment.");
    }
    const rulesE = ClassERuleSchema.parse(store.getGpdoRule("CLASS_E").rule);

    const totalCurtilageSqm =
      outbuilding.existingBuildingsCurtilageSqm + outbuilding.proposedFootprintSqm;
    const rawCurtilagePct = (totalCurtilageSqm / outbuilding.originalCurtilageAreaSqm) * 100;
    curtilageCoveragePct = roundTo2(rawCurtilagePct);

    if (rawCurtilagePct > rulesE.maxCurtilageCoveragePct) {
      breaches.push({
        citation: "SI 2015/596 Schedule 2, Part 1, Class E.1(b)",
        ruleId: "CLASS_E_CURTILAGE_50PCT",
        summary: `Total curtilage coverage (${curtilageCoveragePct}%) exceeds statutory ${rulesE.maxCurtilageCoveragePct}% limit.`,
        measuredValue: curtilageCoveragePct,
        statutoryLimit: rulesE.maxCurtilageCoveragePct,
      });
    }

    if (outbuilding.forwardOfPrincipalElevation) {
      breaches.push({
        citation: "SI 2015/596 Schedule 2, Part 1, Class E.1(c)",
        ruleId: "CLASS_E_FORWARD_OF_PRINCIPAL_ELEVATION",
        summary: "Outbuilding cannot be situated on land forward of a wall forming the principal elevation.",
        measuredValue: true,
        statutoryLimit: false,
      });
    }

    let applicableHeightLimitM: number;
    if (outbuilding.distanceToBoundaryM <= rulesE.boundaryThresholdM) {
      applicableHeightLimitM = rulesE.within2mMaxHeightM;
      if (outbuilding.maxHeightM > rulesE.within2mMaxHeightM) {
        breaches.push({
          citation: "SI 2015/596 Schedule 2, Part 1, Class E.1(e)(ii)",
          ruleId: "CLASS_E_BOUNDARY_MAX_HEIGHT",
          summary: `Outbuilding within ${rulesE.boundaryThresholdM}m of boundary has height (${outbuilding.maxHeightM}m) exceeding ${rulesE.within2mMaxHeightM}m limit.`,
          measuredValue: outbuilding.maxHeightM,
          statutoryLimit: rulesE.within2mMaxHeightM,
        });
      }
    } else if (outbuilding.roofType === "DUAL_PITCHED") {
      applicableHeightLimitM = rulesE.dualPitchedMaxHeightM;
      if (outbuilding.maxHeightM > rulesE.dualPitchedMaxHeightM) {
        breaches.push({
          citation: "SI 2015/596 Schedule 2, Part 1, Class E.1(e)(i)",
          ruleId: "CLASS_E_DUAL_PITCHED_MAX_HEIGHT",
          summary: `Dual-pitched outbuilding height (${outbuilding.maxHeightM}m) exceeds ${rulesE.dualPitchedMaxHeightM}m limit.`,
          measuredValue: outbuilding.maxHeightM,
          statutoryLimit: rulesE.dualPitchedMaxHeightM,
        });
      }
    } else {
      applicableHeightLimitM = rulesE.otherRoofMaxHeightM;
      if (outbuilding.maxHeightM > rulesE.otherRoofMaxHeightM) {
        breaches.push({
          citation: "SI 2015/596 Schedule 2, Part 1, Class E.1(e)(iii)",
          ruleId: "CLASS_E_OTHER_ROOF_MAX_HEIGHT",
          summary: `Non-dual-pitched outbuilding height (${outbuilding.maxHeightM}m) exceeds ${rulesE.otherRoofMaxHeightM}m limit.`,
          measuredValue: outbuilding.maxHeightM,
          statutoryLimit: rulesE.otherRoofMaxHeightM,
        });
      }
    }

    if (outbuilding.eavesHeightM > rulesE.maxEavesHeightM) {
      breaches.push({
        citation: "SI 2015/596 Schedule 2, Part 1, Class E.1(f)",
        ruleId: "CLASS_E_MAX_EAVES_HEIGHT",
        summary: `Outbuilding eaves height (${outbuilding.eavesHeightM}m) exceeds ${rulesE.maxEavesHeightM}m limit.`,
        measuredValue: outbuilding.eavesHeightM,
        statutoryLimit: rulesE.maxEavesHeightM,
      });
    }

    const maxCurtilageSqm =
      outbuilding.originalCurtilageAreaSqm * (rulesE.maxCurtilageCoveragePct / 100);
    allowancesRemaining["outbuildingCurtilageRemainingSqm"] = roundTo2(
      Math.max(0, maxCurtilageSqm - totalCurtilageSqm)
    );
    allowancesRemaining["outbuildingMaxHeightRemainingM"] = roundTo2(
      Math.max(0, applicableHeightLimitM - outbuilding.maxHeightM)
    );
    allowancesRemaining["outbuildingEavesHeightRemainingM"] = roundTo2(
      Math.max(0, rulesE.maxEavesHeightM - outbuilding.eavesHeightM)
    );
  }

  if (input.assessmentType === "CLASS_B_LOFT" || input.assessmentType === "BOTH") {
    const loft = input.loft;
    if (!loft) {
      throw new Error("loft input is required for CLASS_B_LOFT assessment.");
    }
    const rulesB = ClassBRuleSchema.parse(store.getGpdoRule("CLASS_B").rule);

    if (rulesB.prohibitedOnArticle23Land && input.isArticle23Land) {
      breaches.push({
        citation: "SI 2015/596 Schedule 2, Part 1, Class B.1(e)",
        ruleId: "CLASS_B_ARTICLE23_PROHIBITED",
        summary: "Class B roof additions and enlargements are not permitted on Article 2(3) land.",
        measuredValue: true,
        statutoryLimit: false,
      });
    }

    if (loft.exceedsExistingRoofRidge) {
      breaches.push({
        citation: "SI 2015/596 Schedule 2, Part 1, Class B.1(b)",
        ruleId: "CLASS_B_EXCEEDS_ROOF_RIDGE",
        summary: "Roof enlargement cannot exceed the highest part of the existing roof.",
        measuredValue: true,
        statutoryLimit: false,
      });
    }

    if (loft.extendsBeyondPrincipalElevationFrontingHighway) {
      breaches.push({
        citation: "SI 2015/596 Schedule 2, Part 1, Class B.1(c)",
        ruleId: "CLASS_B_PRINCIPAL_ELEVATION_HIGHWAY",
        summary: "Roof enlargement cannot extend beyond the plane of an existing roof slope forming the principal elevation fronting a highway.",
        measuredValue: true,
        statutoryLimit: false,
      });
    }

    const totalVolumeCubicM = loft.existingRoofAdditionsCubicM + loft.additionalVolumeCubicM;
    const maxVolumeCubicM = rulesB.maxAdditionalVolumeCubicM[input.dwellingType];
    if (totalVolumeCubicM > maxVolumeCubicM) {
      breaches.push({
        citation: "SI 2015/596 Schedule 2, Part 1, Class B.1(d)",
        ruleId: "CLASS_B_MAX_CUBIC_VOLUME",
        summary: `Total roof cubic content (${roundTo2(totalVolumeCubicM)}m3) exceeds ${maxVolumeCubicM}m3 limit for ${input.dwellingType}.`,
        measuredValue: roundTo2(totalVolumeCubicM),
        statutoryLimit: maxVolumeCubicM,
      });
    }

    if (loft.eavesSetbackCm < rulesB.minEavesSetbackCm) {
      breaches.push({
        citation: "SI 2015/596 Schedule 2, Part 1, Class B.2(b)",
        ruleId: "CLASS_B_MIN_EAVES_SETBACK",
        summary: `Roof enlargement eaves setback (${loft.eavesSetbackCm}cm) is below the required ${rulesB.minEavesSetbackCm}cm minimum.`,
        measuredValue: loft.eavesSetbackCm,
        statutoryLimit: rulesB.minEavesSetbackCm,
      });
    }

    allowancesRemaining["loftVolumeRemainingCubicM"] =
      input.isArticle23Land || input.isListedBuilding
        ? 0
        : roundTo2(Math.max(0, maxVolumeCubicM - totalVolumeCubicM));
    allowancesRemaining["loftEavesSetbackMarginCm"] = roundTo2(
      Math.max(0, loft.eavesSetbackCm - rulesB.minEavesSetbackCm)
    );
  }

  const verdict: GpdoVerdict = breaches.length > 0 ? "FULL_PLANNING_REQUIRED" : "PERMITTED";

  return GpdoVerdictOutputSchema.parse({
    verdict,
    curtilageCoveragePct,
    breaches,
    allowancesRemaining,
    statutoryBasis: STATUTORY_BASIS,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256,
    complianceNotice: buildSnapshotAccuracyNotice(snapshotSha256, meta.builtAtUtc, "England GPDO 2015 Class B & E statutory rules"),
    attributionNotice: OGL_V3_ATTRIBUTIONS.gpdo,
  });
}
