import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { registerPlanningPack } from "../../src/packs/planning/index.js";
import type { GpdoVerdictOutput } from "../../src/packs/planning/schemas.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";
import { DeterministicToolRegistry } from "../../src/tools/registry.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("Pack 4 (planning) — England GPDO 2015 Permitted Development & Setback Calculator", () => {
  let store: ReadOnlySnapshotStore;
  let registry: DeterministicToolRegistry;
  let expectedSha: string;

  beforeAll(() => {
    store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    expectedSha = store.getMetadata().sqliteSha256;
    registry = new DeterministicToolRegistry();
    registerPlanningPack(registry, store);
  });

  afterAll(() => {
    store.close();
  });

  it("registers gpdo_class_a_rear_extension ($0.03) and gpdo_outbuilding_and_loft_check ($0.06) under packId 'planning'", () => {
    expect(registry.listNames()).toEqual([
      "gpdo_class_a_rear_extension",
      "gpdo_outbuilding_and_loft_check",
    ]);

    const classA = registry.getTool("gpdo_class_a_rear_extension");
    expect(classA.priceUsd).toBe(0.03);
    expect(classA.packId).toBe("planning");

    const outbuildingLoft = registry.getTool("gpdo_outbuilding_and_loft_check");
    expect(outbuildingLoft.priceUsd).toBe(0.06);
    expect(outbuildingLoft.packId).toBe("planning");
  });

  describe("Class A rear and side extensions (SI 2015/596 Schedule 2, Part 1, Class A)", () => {
    const baseTerracedSingle = {
      dwellingType: "TERRACED" as const,
      storeys: "SINGLE" as const,
      rearProjectionM: 3.0,
      maxHeightM: 3.5,
      eavesHeightM: 2.8,
      distanceToBoundaryM: 2.5,
      existingHouseRidgeHeightM: 8.5,
      existingHouseEavesHeightM: 5.2,
      originalCurtilageAreaSqm: 120,
      existingExtensionsFootprintSqm: 0,
      proposedFootprintSqm: 20,
    };

    it("permits terraced single-storey rear extension at exact 3.0m PD boundary and requires Prior Approval at 3.01m..6.0m, Full Planning at 6.01m", async () => {
      const atPdLimit = (await registry.invoke(
        "gpdo_class_a_rear_extension",
        baseTerracedSingle
      )) as GpdoVerdictOutput;
      expect(atPdLimit.verdict).toBe("PERMITTED");
      expect(atPdLimit.breaches).toEqual([]);
      expect(atPdLimit.statutoryBasis).toBe("SI 2015/596 (as amended)");
      expect(atPdLimit.snapshotSha256).toBe(expectedSha);
      expect(atPdLimit.allowancesRemaining["rearProjectionPdRemainingM"]).toBe(0);
      expect(atPdLimit.allowancesRemaining["rearProjectionPriorApprovalRemainingM"]).toBe(3);

      const justOverPd = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        rearProjectionM: 3.01,
      })) as GpdoVerdictOutput;
      expect(justOverPd.verdict).toBe("PRIOR_APPROVAL_REQUIRED");
      expect(justOverPd.breaches.some((b) => b.citation.includes("Class A.1(f)"))).toBe(true);
      expect(justOverPd.breaches.some((b) => b.citation.includes("Class A.1(g)"))).toBe(true);

      const atPriorApprovalLimit = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        rearProjectionM: 6.0,
      })) as GpdoVerdictOutput;
      expect(atPriorApprovalLimit.verdict).toBe("PRIOR_APPROVAL_REQUIRED");
      expect(atPriorApprovalLimit.allowancesRemaining["rearProjectionPriorApprovalRemainingM"]).toBe(
        0
      );

      const overPriorApproval = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        rearProjectionM: 6.01,
      })) as GpdoVerdictOutput;
      expect(overPriorApproval.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(overPriorApproval.breaches.some((b) => b.citation.includes("Class A.1(g)"))).toBe(
        true
      );
    });

    it("applies 4.0m PD and 8.0m Prior Approval limits for DETACHED dwellings and 3.0m/6.0m for SEMI_DETACHED", async () => {
      const detached4m = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        dwellingType: "DETACHED",
        rearProjectionM: 4.0,
      })) as GpdoVerdictOutput;
      expect(detached4m.verdict).toBe("PERMITTED");

      const detached401m = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        dwellingType: "DETACHED",
        rearProjectionM: 4.01,
      })) as GpdoVerdictOutput;
      expect(detached401m.verdict).toBe("PRIOR_APPROVAL_REQUIRED");

      const detached8m = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        dwellingType: "DETACHED",
        rearProjectionM: 8.0,
      })) as GpdoVerdictOutput;
      expect(detached8m.verdict).toBe("PRIOR_APPROVAL_REQUIRED");

      const detached801m = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        dwellingType: "DETACHED",
        rearProjectionM: 8.01,
      })) as GpdoVerdictOutput;
      expect(detached801m.verdict).toBe("FULL_PLANNING_REQUIRED");

      const semi301m = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        dwellingType: "SEMI_DETACHED",
        rearProjectionM: 3.01,
      })) as GpdoVerdictOutput;
      expect(semi301m.verdict).toBe("PRIOR_APPROVAL_REQUIRED");
    });

    it("disables Prior Approval and two-storey rear extensions on Article 2(3) land", async () => {
      const art23Detached4m = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        dwellingType: "DETACHED",
        rearProjectionM: 4.0,
        isArticle23Land: true,
      })) as GpdoVerdictOutput;
      expect(art23Detached4m.verdict).toBe("PERMITTED");

      const art23Detached401m = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        dwellingType: "DETACHED",
        rearProjectionM: 4.01,
        isArticle23Land: true,
      })) as GpdoVerdictOutput;
      expect(art23Detached401m.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(
        art23Detached401m.breaches.some((b) => b.ruleId === "CLASS_A_ARTICLE23_NO_PRIOR_APPROVAL")
      ).toBe(true);

      const art23Rear = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        rearProjectionM: 3.5,
        isArticle23Land: true,
      })) as GpdoVerdictOutput;
      expect(art23Rear.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(art23Rear.breaches.some((b) => b.ruleId === "CLASS_A_ARTICLE23_NO_PRIOR_APPROVAL")).toBe(
        true
      );
      expect(art23Rear.allowancesRemaining["rearProjectionPriorApprovalRemainingM"]).toBe(0);

      const art23TwoStorey = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        storeys: "TWO_OR_MORE",
        rearProjectionM: 2.5,
        maxHeightM: 6.5,
        eavesHeightM: 4.8,
        distanceToBoundaryM: 8.0,
        isArticle23Land: true,
      })) as GpdoVerdictOutput;
      expect(art23TwoStorey.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(art23TwoStorey.breaches.some((b) => b.citation.includes("Class A.2(c)"))).toBe(true);
    });

    it("escalates to FULL_PLANNING_REQUIRED when a Prior Approval projection also breaches a hard height/eaves rule", async () => {
      const combined = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        rearProjectionM: 4.5,
        distanceToBoundaryM: 1.5,
        eavesHeightM: 3.2,
      })) as GpdoVerdictOutput;
      expect(combined.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(combined.breaches.some((b) => b.ruleId === "CLASS_A_BOUNDARY_EAVES_HEIGHT")).toBe(
        true
      );
      expect(combined.breaches.some((b) => b.ruleId === "CLASS_A_PRIOR_APPROVAL_REQUIRED")).toBe(
        true
      );
    });

    it("enforces Class A.1(i) 2.0m boundary eaves 3.0m vs 3.01m limit", async () => {
      const eavesAt3m = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        distanceToBoundaryM: 2.0,
        eavesHeightM: 3.0,
      })) as GpdoVerdictOutput;
      expect(eavesAt3m.verdict).toBe("PERMITTED");

      const eavesAt301m = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        distanceToBoundaryM: 2.0,
        eavesHeightM: 3.01,
      })) as GpdoVerdictOutput;
      expect(eavesAt301m.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(eavesAt301m.breaches.some((b) => b.citation.includes("Class A.1(i)"))).toBe(true);

      const outside2mBoundary = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        distanceToBoundaryM: 2.01,
        eavesHeightM: 3.5,
      })) as GpdoVerdictOutput;
      expect(outside2mBoundary.verdict).toBe("PERMITTED");
    });

    it("enforces Class A.1(b) 50% curtilage, A.1(c) ridge, A.1(d) eaves, and A.1(f)(ii) 4m single-storey height", async () => {
      const curtilageAt50 = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        originalCurtilageAreaSqm: 100,
        existingExtensionsFootprintSqm: 20,
        proposedFootprintSqm: 30,
      })) as GpdoVerdictOutput;
      expect(curtilageAt50.verdict).toBe("PERMITTED");
      expect(curtilageAt50.curtilageCoveragePct).toBe(50);

      const curtilageOver50 = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        originalCurtilageAreaSqm: 100,
        existingExtensionsFootprintSqm: 20,
        proposedFootprintSqm: 30.1,
      })) as GpdoVerdictOutput;
      expect(curtilageOver50.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(curtilageOver50.breaches.some((b) => b.citation.includes("Class A.1(b)"))).toBe(true);

      const multiHeightBreach = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        maxHeightM: 9.0,
        eavesHeightM: 5.5,
        existingHouseRidgeHeightM: 8.5,
        existingHouseEavesHeightM: 5.2,
      })) as GpdoVerdictOutput;
      expect(multiHeightBreach.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(multiHeightBreach.breaches.some((b) => b.citation.includes("Class A.1(c)"))).toBe(true);
      expect(multiHeightBreach.breaches.some((b) => b.citation.includes("Class A.1(d)"))).toBe(true);
      expect(multiHeightBreach.breaches.some((b) => b.citation.includes("Class A.1(f)(ii)"))).toBe(
        true
      );
    });

    it("enforces Class A.1(h) two-storey 3.0m projection and 7.0m rear boundary setback", async () => {
      const validTwoStorey = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        storeys: "TWO_OR_MORE",
        rearProjectionM: 3.0,
        maxHeightM: 7.5,
        eavesHeightM: 5.0,
        distanceToBoundaryM: 7.0,
      })) as GpdoVerdictOutput;
      expect(validTwoStorey.verdict).toBe("PERMITTED");

      const invalidTwoStorey = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        storeys: "TWO_OR_MORE",
        rearProjectionM: 3.01,
        maxHeightM: 7.5,
        eavesHeightM: 5.0,
        distanceToBoundaryM: 6.99,
      })) as GpdoVerdictOutput;
      expect(invalidTwoStorey.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(invalidTwoStorey.breaches.some((b) => b.citation.includes("Class A.1(h)(i)"))).toBe(
        true
      );
      expect(invalidTwoStorey.breaches.some((b) => b.citation.includes("Class A.1(h)(ii)"))).toBe(
        true
      );
    });

    it("enforces Class A.1(j) side extension constraints and Class A.2(b) Article 2(3) prohibition", async () => {
      const validSide = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        extendsBeyondSideWall: true,
        proposedWidthRatioOfOriginalHouse: 0.5,
        maxHeightM: 4.0,
      })) as GpdoVerdictOutput;
      expect(validSide.verdict).toBe("PERMITTED");

      const invalidSide = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        storeys: "TWO_OR_MORE",
        distanceToBoundaryM: 8.0,
        extendsBeyondSideWall: true,
        proposedWidthRatioOfOriginalHouse: 0.51,
        maxHeightM: 4.5,
        eavesHeightM: 4.0,
        isArticle23Land: true,
      })) as GpdoVerdictOutput;
      expect(invalidSide.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(invalidSide.breaches.some((b) => b.citation.includes("Class A.2(b)"))).toBe(true);
      expect(invalidSide.breaches.some((b) => b.citation.includes("Class A.1(j)(i)"))).toBe(true);
      expect(invalidSide.breaches.some((b) => b.citation.includes("Class A.1(j)(ii)"))).toBe(true);
      expect(invalidSide.breaches.some((b) => b.citation.includes("Class A.1(j)(iii)"))).toBe(true);
    });

    it("always returns FULL_PLANNING_REQUIRED for a listed building", async () => {
      const listed = (await registry.invoke("gpdo_class_a_rear_extension", {
        ...baseTerracedSingle,
        isListedBuilding: true,
      })) as GpdoVerdictOutput;
      expect(listed.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(listed.breaches.some((b) => b.ruleId === "LISTED_BUILDING_EXCLUSION")).toBe(true);
    });
  });

  describe("Class E outbuildings and Class B loft additions", () => {
    const baseOutbuilding = {
      maxHeightM: 2.5,
      eavesHeightM: 2.3,
      roofType: "OTHER" as const,
      distanceToBoundaryM: 1.5,
      forwardOfPrincipalElevation: false,
      proposedFootprintSqm: 15,
      originalCurtilageAreaSqm: 100,
      existingBuildingsCurtilageSqm: 10,
    };

    const baseLoft = {
      additionalVolumeCubicM: 40,
      existingRoofAdditionsCubicM: 0,
      exceedsExistingRoofRidge: false,
      extendsBeyondPrincipalElevationFrontingHighway: false,
      eavesSetbackCm: 20,
    };

    it("enforces Class E.1(e)(ii) 2.5m boundary rule vs 2.51m and dual-pitched 4.0m / other 3.0m beyond 2m", async () => {
      const at25m = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_E_OUTBUILDING",
        dwellingType: "DETACHED",
        outbuilding: { ...baseOutbuilding, distanceToBoundaryM: 2.0, maxHeightM: 2.5 },
      })) as GpdoVerdictOutput;
      expect(at25m.verdict).toBe("PERMITTED");
      expect(at25m.curtilageCoveragePct).toBe(25);
      expect(at25m.snapshotSha256).toBe(expectedSha);

      const over25mWithin2m = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_E_OUTBUILDING",
        dwellingType: "DETACHED",
        outbuilding: { ...baseOutbuilding, distanceToBoundaryM: 2.0, maxHeightM: 2.51 },
      })) as GpdoVerdictOutput;
      expect(over25mWithin2m.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(over25mWithin2m.breaches.some((b) => b.citation.includes("Class E.1(e)(ii)"))).toBe(
        true
      );

      const dualPitched4m = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_E_OUTBUILDING",
        dwellingType: "DETACHED",
        outbuilding: {
          ...baseOutbuilding,
          distanceToBoundaryM: 2.5,
          roofType: "DUAL_PITCHED",
          maxHeightM: 4.0,
        },
      })) as GpdoVerdictOutput;
      expect(dualPitched4m.verdict).toBe("PERMITTED");

      const dualPitched401m = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_E_OUTBUILDING",
        dwellingType: "DETACHED",
        outbuilding: {
          ...baseOutbuilding,
          distanceToBoundaryM: 2.5,
          roofType: "DUAL_PITCHED",
          maxHeightM: 4.01,
        },
      })) as GpdoVerdictOutput;
      expect(dualPitched401m.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(dualPitched401m.breaches.some((b) => b.citation.includes("Class E.1(e)(i)"))).toBe(
        true
      );

      const otherRoof301m = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_E_OUTBUILDING",
        dwellingType: "DETACHED",
        outbuilding: {
          ...baseOutbuilding,
          distanceToBoundaryM: 2.5,
          roofType: "OTHER",
          maxHeightM: 3.01,
        },
      })) as GpdoVerdictOutput;
      expect(otherRoof301m.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(otherRoof301m.breaches.some((b) => b.citation.includes("Class E.1(e)(iii)"))).toBe(
        true
      );
    });

    it("enforces Class E.1(b) curtilage 50%, E.1(c) forward of principal elevation, and E.1(f) eaves 2.5m", async () => {
      const breachesAll = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_E_OUTBUILDING",
        dwellingType: "SEMI_DETACHED",
        outbuilding: {
          ...baseOutbuilding,
          eavesHeightM: 2.51,
          forwardOfPrincipalElevation: true,
          proposedFootprintSqm: 41,
          existingBuildingsCurtilageSqm: 10,
          originalCurtilageAreaSqm: 100,
        },
      })) as GpdoVerdictOutput;
      expect(breachesAll.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(breachesAll.breaches.some((b) => b.citation.includes("Class E.1(b)"))).toBe(true);
      expect(breachesAll.breaches.some((b) => b.citation.includes("Class E.1(c)"))).toBe(true);
      expect(breachesAll.breaches.some((b) => b.citation.includes("Class E.1(f)"))).toBe(true);
    });

    it("enforces Class B.1(d) 40m3 terraced vs 50m3 semi/detached cubic volume limit and B.2(b) 20cm eaves setback", async () => {
      const terraced40 = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_B_LOFT",
        dwellingType: "TERRACED",
        loft: baseLoft,
      })) as GpdoVerdictOutput;
      expect(terraced40.verdict).toBe("PERMITTED");
      expect(terraced40.allowancesRemaining["loftVolumeRemainingCubicM"]).toBe(0);

      const terraced401 = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_B_LOFT",
        dwellingType: "TERRACED",
        loft: { ...baseLoft, additionalVolumeCubicM: 40.1 },
      })) as GpdoVerdictOutput;
      expect(terraced401.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(terraced401.breaches.some((b) => b.citation.includes("Class B.1(d)"))).toBe(true);

      const semi50 = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_B_LOFT",
        dwellingType: "SEMI_DETACHED",
        loft: { ...baseLoft, additionalVolumeCubicM: 35, existingRoofAdditionsCubicM: 15 },
      })) as GpdoVerdictOutput;
      expect(semi50.verdict).toBe("PERMITTED");

      const detached501 = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_B_LOFT",
        dwellingType: "DETACHED",
        loft: { ...baseLoft, additionalVolumeCubicM: 50.1 },
      })) as GpdoVerdictOutput;
      expect(detached501.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(detached501.breaches.some((b) => b.citation.includes("Class B.1(d)"))).toBe(true);

      const setback199 = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "CLASS_B_LOFT",
        dwellingType: "DETACHED",
        loft: { ...baseLoft, eavesSetbackCm: 19.9 },
      })) as GpdoVerdictOutput;
      expect(setback199.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(setback199.breaches.some((b) => b.citation.includes("Class B.2(b)"))).toBe(true);
    });

    it("enforces Class B.1(b) ridge, B.1(c) highway elevation, B.1(e) Article 2(3), and listed building exclusion in BOTH mode", async () => {
      const bothPermitted = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "BOTH",
        dwellingType: "DETACHED",
        outbuilding: baseOutbuilding,
        loft: { ...baseLoft, additionalVolumeCubicM: 45 },
      })) as GpdoVerdictOutput;
      expect(bothPermitted.verdict).toBe("PERMITTED");
      expect(bothPermitted.breaches).toEqual([]);
      expect(bothPermitted.curtilageCoveragePct).toBe(25);
      expect(bothPermitted.allowancesRemaining["loftVolumeRemainingCubicM"]).toBe(5);
      expect(bothPermitted.allowancesRemaining["outbuildingCurtilageRemainingSqm"]).toBe(25);

      const art23AndBreaches = (await registry.invoke("gpdo_outbuilding_and_loft_check", {
        assessmentType: "BOTH",
        dwellingType: "DETACHED",
        isArticle23Land: true,
        isListedBuilding: true,
        outbuilding: baseOutbuilding,
        loft: {
          ...baseLoft,
          exceedsExistingRoofRidge: true,
          extendsBeyondPrincipalElevationFrontingHighway: true,
        },
      })) as GpdoVerdictOutput;
      expect(art23AndBreaches.verdict).toBe("FULL_PLANNING_REQUIRED");
      expect(art23AndBreaches.breaches.some((b) => b.ruleId === "LISTED_BUILDING_EXCLUSION")).toBe(
        true
      );
      expect(art23AndBreaches.breaches.some((b) => b.citation.includes("Class B.1(e)"))).toBe(true);
      expect(art23AndBreaches.breaches.some((b) => b.citation.includes("Class B.1(b)"))).toBe(true);
      expect(art23AndBreaches.breaches.some((b) => b.citation.includes("Class B.1(c)"))).toBe(true);
    });

    it("fails fast on invalid or incomplete inputs via strict Zod validation", async () => {
      await expect(
        registry.invoke("gpdo_outbuilding_and_loft_check", {
          assessmentType: "CLASS_E_OUTBUILDING",
          dwellingType: "DETACHED",
        })
      ).rejects.toThrow(ZodError);

      await expect(
        registry.invoke("gpdo_outbuilding_and_loft_check", {
          assessmentType: "CLASS_B_LOFT",
          dwellingType: "TERRACED",
        })
      ).rejects.toThrow(ZodError);
    });
  });
});
