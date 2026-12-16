import { OGL_V3_ATTRIBUTIONS, buildSnapshotAccuracyNotice } from "../../compliance/attributions.js";
import type { ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type {
  CbamBatchCheckInput,
  CbamBatchCheckItemResult,
  CbamBatchCheckOutput,
  CbamEmissionsBasis,
  CbamEmissionsEstimateInput,
  CbamEmissionsEstimateOutput,
  CbamScopeCheckInput,
  CbamScopeCheckOutput,
} from "./schemas.js";

const UK_CBAM_REGISTRATION_THRESHOLD_GBP = 50000 as const;
const OUT_OF_SCOPE_SOURCE =
  "Not listed in UK CBAM Force of Law Notice (HMRC, 16 Oct 2026) or Regulation (EU) 2023/956 Annex I";

function normalizeCnCode(raw: string): string {
  return raw.replace(/[\s.]/g, "").slice(0, 8);
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function checkCbamScope(
  store: ReadOnlySnapshotStore,
  input: CbamScopeCheckInput
): CbamScopeCheckOutput {
  const meta = store.getMetadata();
  const cnCode = normalizeCnCode(input.cnCode);
  const rule = store.getCbamRule(cnCode);

  if (rule === null) {
    return {
      cnCode,
      requestedRegime: input.regime,
      inScopeForRequestedRegime: false,
      inScopeUk: false,
      inScopeEu: false,
      sector: null,
      description: null,
      ukDefaultTco2ePerTonne: null,
      ukDefaultIncludesMarkupPct: null,
      ukRegistrationThresholdGbp: UK_CBAM_REGISTRATION_THRESHOLD_GBP,
      euEmissionsScope: null,
      statutorySource: OUT_OF_SCOPE_SOURCE,
      effectiveFrom: null,
      ukCbamCommencementDate: "2027-01-01",
      snapshotBuiltAtUtc: meta.builtAtUtc,
      snapshotSha256: meta.sqliteSha256,
      complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK & EU CBAM rules"),
      attributionNotice: OGL_V3_ATTRIBUTIONS.hmrc,
    };
  }

  const inScopeForRequestedRegime =
    input.regime === "UK"
      ? rule.ukCbamInScope
      : input.regime === "EU"
        ? rule.euCbamInScope
        : rule.ukCbamInScope || rule.euCbamInScope;

  return {
    cnCode: rule.cnCode,
    requestedRegime: input.regime,
    inScopeForRequestedRegime,
    inScopeUk: rule.ukCbamInScope,
    inScopeEu: rule.euCbamInScope,
    sector: rule.sector,
    description: rule.description,
    ukDefaultTco2ePerTonne: rule.ukDefaultTco2ePerTonne,
    ukDefaultIncludesMarkupPct: rule.ukCbamInScope ? rule.ukMarkupPct : null,
    ukRegistrationThresholdGbp: UK_CBAM_REGISTRATION_THRESHOLD_GBP,
    euEmissionsScope: rule.euEmissionsScope,
    statutorySource: rule.statutorySource,
    effectiveFrom: rule.effectiveFrom,
    ukCbamCommencementDate: "2027-01-01",
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK & EU CBAM rules"),
    attributionNotice: OGL_V3_ATTRIBUTIONS.hmrc,
  };
}

export function estimateCbamEmissions(
  store: ReadOnlySnapshotStore,
  input: CbamEmissionsEstimateInput
): CbamEmissionsEstimateOutput {
  const meta = store.getMetadata();
  const cnCode = normalizeCnCode(input.cnCode);
  const rule = store.getCbamRule(cnCode);
  const inScope =
    rule !== null && (input.regime === "UK" ? rule.ukCbamInScope : rule.euCbamInScope);

  if (!inScope || rule === null) {
    return {
      cnCode,
      regime: input.regime,
      inScope: false,
      sector: rule?.sector ?? null,
      description: rule?.description ?? null,
      netMassTonnes: input.netMassTonnes,
      emissionsBasis: "OUT_OF_SCOPE",
      emissionsFactorTco2ePerTonne: null,
      totalEmbeddedTco2e: null,
      ukDefaultIncludesMarkupPct: null,
      euEmissionsScope: rule?.euEmissionsScope ?? null,
      grossLiability: null,
      originCarbonRelief: null,
      netEstimatedLiability: null,
      pricingNote: `CN ${cnCode} is outside ${input.regime} CBAM scope; no CBAM emissions liability applies.`,
      statutorySource: rule?.statutorySource ?? OUT_OF_SCOPE_SOURCE,
      effectiveFrom: rule?.effectiveFrom ?? null,
      ukCbamCommencementDate: "2027-01-01",
      snapshotBuiltAtUtc: meta.builtAtUtc,
      snapshotSha256: meta.sqliteSha256,
      complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK & EU CBAM emissions estimation"),
      attributionNotice: OGL_V3_ATTRIBUTIONS.hmrc,
    };
  }

  let emissionsBasis: CbamEmissionsBasis;
  let emissionsFactor: number | null;

  if (input.actualEmissionsTco2ePerTonne !== undefined) {
    emissionsBasis = "ACTUAL_VERIFIED";
    emissionsFactor = input.actualEmissionsTco2ePerTonne;
  } else if (input.regime === "UK" && rule.ukDefaultTco2ePerTonne !== null) {
    emissionsBasis = "UK_HMRC_DEFAULT";
    emissionsFactor = rule.ukDefaultTco2ePerTonne;
  } else {
    emissionsBasis = "ACTUAL_DATA_REQUIRED";
    emissionsFactor = null;
  }

  if (emissionsFactor === null) {
    return {
      cnCode: rule.cnCode,
      regime: input.regime,
      inScope: true,
      sector: rule.sector,
      description: rule.description,
      netMassTonnes: input.netMassTonnes,
      emissionsBasis,
      emissionsFactorTco2ePerTonne: null,
      totalEmbeddedTco2e: null,
      ukDefaultIncludesMarkupPct: rule.ukCbamInScope ? rule.ukMarkupPct : null,
      euEmissionsScope: rule.euEmissionsScope,
      grossLiability: null,
      originCarbonRelief: null,
      netEstimatedLiability: null,
      pricingNote:
        "No statutory default emissions factor applies to this regime/CN combination; supply actualEmissionsTco2ePerTonne from verified installation data.",
      statutorySource: rule.statutorySource,
      effectiveFrom: rule.effectiveFrom,
      ukCbamCommencementDate: "2027-01-01",
      snapshotBuiltAtUtc: meta.builtAtUtc,
      snapshotSha256: meta.sqliteSha256,
      complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK & EU CBAM emissions estimation"),
      attributionNotice: OGL_V3_ATTRIBUTIONS.hmrc,
    };
  }

  const totalEmbeddedTco2e = roundTo(input.netMassTonnes * emissionsFactor, 4);

  let grossLiability: number | null = null;
  let originCarbonRelief: number | null = null;
  let netEstimatedLiability: number | null = null;
  let pricingNote: string;

  if (input.carbonPricePerTonne !== undefined) {
    grossLiability = roundTo(totalEmbeddedTco2e * input.carbonPricePerTonne, 2);
    const rawRelief =
      input.originCarbonPricePaidPerTonne !== undefined
        ? roundTo(totalEmbeddedTco2e * input.originCarbonPricePaidPerTonne, 2)
        : 0;
    originCarbonRelief = Math.min(grossLiability, rawRelief);
    netEstimatedLiability = roundTo(grossLiability - originCarbonRelief, 2);
    pricingNote =
      originCarbonRelief > 0
        ? `Estimated at ${input.carbonPricePerTonne}/tCO2e with origin carbon price relief capped at gross liability.`
        : `Estimated at ${input.carbonPricePerTonne}/tCO2e with no origin carbon price relief applied.`;
  } else {
    pricingNote =
      "Supply carbonPricePerTonne using the applicable benchmark UK ETS or EU ETS certificate price to estimate financial liability.";
  }

  return {
    cnCode: rule.cnCode,
    regime: input.regime,
    inScope: true,
    sector: rule.sector,
    description: rule.description,
    netMassTonnes: input.netMassTonnes,
    emissionsBasis,
    emissionsFactorTco2ePerTonne: emissionsFactor,
    totalEmbeddedTco2e,
    ukDefaultIncludesMarkupPct:
      emissionsBasis === "UK_HMRC_DEFAULT" ? rule.ukMarkupPct : null,
    euEmissionsScope: rule.euEmissionsScope,
    grossLiability,
    originCarbonRelief,
    netEstimatedLiability,
    pricingNote,
    statutorySource: rule.statutorySource,
    effectiveFrom: rule.effectiveFrom,
    ukCbamCommencementDate: "2027-01-01",
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK & EU CBAM emissions estimation"),
    attributionNotice: OGL_V3_ATTRIBUTIONS.hmrc,
  };
}

export function checkCbamBatch(
  store: ReadOnlySnapshotStore,
  input: CbamBatchCheckInput
): CbamBatchCheckOutput {
  const meta = store.getMetadata();
  const results: CbamBatchCheckItemResult[] = [];
  let inScopeCount = 0;
  let outOfScopeCount = 0;
  let itemsRequiringActualDataCount = 0;
  let computableEmbeddedCount = 0;
  let embeddedSum = 0;

  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index]!;
    const scope = checkCbamScope(store, { cnCode: item.cnCode, regime: input.regime });

    if (scope.inScopeForRequestedRegime) {
      inScopeCount += 1;
    } else {
      outOfScopeCount += 1;
    }

    let emissionsBasis: CbamBatchCheckItemResult["emissionsBasis"] = "OUT_OF_SCOPE";
    let totalEmbeddedTco2e: number | null = null;
    let netEstimatedLiability: number | null = null;

    if (scope.inScopeForRequestedRegime) {
      if (item.netMassTonnes === undefined) {
        emissionsBasis = "MASS_NOT_PROVIDED";
      } else if (
        (input.regime === "UK" || input.regime === "BOTH") &&
        scope.inScopeUk &&
        scope.ukDefaultTco2ePerTonne !== null
      ) {
        const estimateInput: CbamEmissionsEstimateInput = {
          cnCode: scope.cnCode,
          netMassTonnes: item.netMassTonnes,
          regime: "UK",
          ...(item.carbonPricePerTonne !== undefined
            ? { carbonPricePerTonne: item.carbonPricePerTonne }
            : {}),
        };
        const estimate = estimateCbamEmissions(store, estimateInput);
        emissionsBasis = "UK_HMRC_DEFAULT";
        totalEmbeddedTco2e = estimate.totalEmbeddedTco2e;
        netEstimatedLiability = estimate.netEstimatedLiability;
        if (totalEmbeddedTco2e !== null) {
          embeddedSum += totalEmbeddedTco2e;
          computableEmbeddedCount += 1;
        }
      } else {
        emissionsBasis = "ACTUAL_DATA_REQUIRED";
        itemsRequiringActualDataCount += 1;
      }
    }

    results.push({
      index,
      cnCode: scope.cnCode,
      inScopeForRequestedRegime: scope.inScopeForRequestedRegime,
      inScopeUk: scope.inScopeUk,
      inScopeEu: scope.inScopeEu,
      sector: scope.sector,
      description: scope.description,
      ukDefaultTco2ePerTonne: scope.ukDefaultTco2ePerTonne,
      emissionsBasis,
      totalEmbeddedTco2e,
      netEstimatedLiability,
    });
  }

  const totalEmbeddedTco2e =
    computableEmbeddedCount > 0
      ? roundTo(embeddedSum, 4)
      : inScopeCount === 0
        ? 0
        : null;

  return {
    regime: input.regime,
    totalRequested: input.items.length,
    inScopeCount,
    outOfScopeCount,
    itemsRequiringActualDataCount,
    totalEmbeddedTco2e,
    ukRegistrationThresholdGbp: UK_CBAM_REGISTRATION_THRESHOLD_GBP,
    results,
    ukCbamCommencementDate: "2027-01-01",
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK & EU CBAM batch scope"),
    attributionNotice: OGL_V3_ATTRIBUTIONS.hmrc,
  };
}
