import {
  CUSTOMS_NON_BROKER_NOTICE,
  OGL_V3_ATTRIBUTIONS,
  buildSnapshotAccuracyNotice,
} from "../../compliance/attributions.js";
import {
  SnapshotMissError,
  type ReadOnlySnapshotStore,
  type UsHtsRecord,
} from "../../storage/snapshot_store.js";
import type {
  FreightLandedCostBatchInput,
  FreightLandedCostBatchItemResult,
  FreightLandedCostBatchOutput,
  FreightLandedCostInput,
  FreightLandedCostOutput,
  TariffLookupBatchInput,
  TariffLookupBatchItemResult,
  TariffLookupBatchOutput,
  TariffLookupInput,
  TariffLookupOutput,
  TariffRemedy,
} from "./schemas.js";

const UK_DE_MINIMIS_MINOR = 13_500;
const US_FORMAL_ENTRY_THRESHOLD_MINOR = 250_000;
const US_MPF_RATE = 0.003464;
const US_MPF_MIN_MINOR = 3_271;
const US_MPF_MAX_MINOR = 63_462;
const US_HMF_RATE = 0.00125;

export class CurrencyMismatchError extends Error {
  readonly destination: "GB" | "US";
  readonly currency: "GBP" | "USD";

  constructor(destination: "GB" | "US", currency: "GBP" | "USD") {
    const expected = destination === "GB" ? "GBP" : "USD";
    super(
      `Destination '${destination}' requires currency '${expected}' for statutory customs thresholds (received '${currency}').`
    );
    this.name = "CurrencyMismatchError";
    this.destination = destination;
    this.currency = currency;
  }
}

function toMinorUnits(amount: number): number {
  return Math.round(amount * 100);
}

function fromMinorUnits(minor: number): number {
  return minor / 100;
}

function applyPercentageMinor(baseMinor: number, ratePct: number): number {
  return Math.round((baseMinor * ratePct) / 100);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hasSection232Remedy(remedies: readonly TariffRemedy[]): boolean {
  return remedies.some(
    (remedy) =>
      remedy.listCode.toUpperCase().includes("232") ||
      remedy.remedyId.toUpperCase().includes("232")
  );
}

function resolveUsRemedies(
  store: ReadOnlySnapshotStore,
  commodity: UsHtsRecord,
  originIso2: string
): TariffRemedy[] {
  const rows = store.getUsRemedies(commodity.htsCode, originIso2);
  const remedies: TariffRemedy[] = rows.map((row) => ({
    remedyId: row.remedyId,
    listCode: row.listCode,
    originIso2: row.originIso2,
    additionalRatePct: row.additionalRatePct,
    legalAuthority: row.legalAuthority,
  }));

  if (commodity.section232RatePct > 0 && !hasSection232Remedy(remedies)) {
    remedies.push({
      remedyId: `SEC232_${commodity.htsCode.replace(/\./g, "")}`,
      listCode: "SECTION_232",
      originIso2: "*",
      additionalRatePct: commodity.section232RatePct,
      legalAuthority: "Section 232 Trade Expansion Act of 1962",
    });
  }

  return remedies;
}

export function lookupTariff(
  store: ReadOnlySnapshotStore,
  input: TariffLookupInput
): TariffLookupOutput {
  const meta = store.getMetadata();

  if (input.jurisdiction === "GB") {
    const commodity = store.getUkCommodity(input.code);
    return {
      jurisdiction: "GB",
      normalizedCode: commodity.code,
      description: commodity.description,
      baseDutyRatePct: commodity.thirdCountryDutyPct,
      vatRatePct: commodity.vatRatePct,
      preferentialRates: { ...commodity.preferentialRates },
      applicableRemedies: [],
      validityEndDate: commodity.validityEndDate,
      coverageTier: "preview_sample",
      snapshotVersion: meta.schemaVersion,
      sourceTimestampUtc: meta.builtAtUtc,
      snapshotBuiltAtUtc: meta.builtAtUtc,
      snapshotSha256: meta.sqliteSha256,
      complianceNotice: `${CUSTOMS_NON_BROKER_NOTICE} ${buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK Tariff preview sample dataset")}`,
      attributionNotice: OGL_V3_ATTRIBUTIONS.hmrc,
    };
  }

  const commodity = store.getUsHts(input.code);
  const queryOrigin = commodity.section301List !== null ? "CN" : "*";
  const applicableRemedies = resolveUsRemedies(store, commodity, queryOrigin);

  return {
    jurisdiction: "US",
    normalizedCode: commodity.htsCode,
    description: commodity.description,
    baseDutyRatePct: commodity.generalRatePct,
    vatRatePct: null,
    preferentialRates: { ...commodity.specialRates },
    applicableRemedies,
    validityEndDate: null,
    coverageTier: "preview_sample",
    snapshotVersion: meta.schemaVersion,
    sourceTimestampUtc: meta.builtAtUtc,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: `${CUSTOMS_NON_BROKER_NOTICE} ${buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "USITC HTS preview sample dataset")}`,
    attributionNotice: OGL_V3_ATTRIBUTIONS.usitc,
  };
}

function assertCurrencyMatchesDestination(
  destination: "GB" | "US",
  currency: "GBP" | "USD"
): void {
  if ((destination === "GB" && currency !== "GBP") || (destination === "US" && currency !== "USD")) {
    throw new CurrencyMismatchError(destination, currency);
  }
}

export function calculateFreightLandedCost(
  store: ReadOnlySnapshotStore,
  input: FreightLandedCostInput
): FreightLandedCostOutput {
  assertCurrencyMatchesDestination(input.destination, input.currency);

  const meta = store.getMetadata();
  const customsValueMinor = toMinorUnits(input.customsValue);
  const freightMinor = toMinorUnits(input.freightCost);
  const insuranceMinor = toMinorUnits(input.insuranceCost);
  const includesFreightAndInsurance = input.incoterm === "CIF" || input.incoterm === "DDP";
  const agreementCode = input.tradeAgreementCode?.trim().toUpperCase();

  if (input.destination === "GB") {
    return calculateGbLandedCost(
      store,
      input,
      meta.sqliteSha256,
      meta.builtAtUtc,
      customsValueMinor,
      freightMinor,
      insuranceMinor,
      includesFreightAndInsurance,
      agreementCode
    );
  }

  return calculateUsLandedCost(
    store,
    input,
    meta.sqliteSha256,
    meta.builtAtUtc,
    customsValueMinor,
    freightMinor,
    insuranceMinor,
    includesFreightAndInsurance,
    agreementCode
  );
}

function calculateGbLandedCost(
  store: ReadOnlySnapshotStore,
  input: FreightLandedCostInput,
  snapshotSha256: string,
  builtAtUtc: string,
  customsValueMinor: number,
  freightMinor: number,
  insuranceMinor: number,
  includesFreightAndInsurance: boolean,
  agreementCode: string | undefined
): FreightLandedCostOutput {
  const commodity = store.getUkCommodity(input.code);
  const appliedRules: string[] = [];

  const cifMinor = includesFreightAndInsurance
    ? customsValueMinor
    : customsValueMinor + freightMinor + insuranceMinor;

  appliedRules.push(
    includesFreightAndInsurance
      ? `GB_CIF_VALUATION:${input.incoterm}_USES_CUSTOMS_VALUE`
      : `GB_CIF_VALUATION:${input.incoterm}_ADDS_FREIGHT_AND_INSURANCE`
  );

  let effectiveDutyRatePct = commodity.thirdCountryDutyPct;
  if (agreementCode !== undefined) {
    const preferentialRate = commodity.preferentialRates[agreementCode];
    if (preferentialRate !== undefined) {
      effectiveDutyRatePct = preferentialRate;
      appliedRules.push(`GB_PREFERENTIAL_RATE:${agreementCode}:${preferentialRate}%`);
    } else {
      appliedRules.push(
        `GB_MFN_FALLBACK:agreement_${agreementCode}_not_covered_applying_third_country_rate_${commodity.thirdCountryDutyPct}%`
      );
    }
  } else {
    appliedRules.push(`GB_MFN_THIRD_COUNTRY_RATE:${commodity.thirdCountryDutyPct}%`);
  }

  const deMinimisApplied = customsValueMinor <= UK_DE_MINIMIS_MINOR;
  let baseDutyMinor: number;
  if (deMinimisApplied) {
    baseDutyMinor = 0;
    appliedRules.push("GB_DE_MINIMIS_DUTY_EXEMPT:goods_value<=135_GBP");
  } else {
    baseDutyMinor = applyPercentageMinor(cifMinor, effectiveDutyRatePct);
  }

  const vatBaseMinor = cifMinor + baseDutyMinor;
  const importVatMinor = applyPercentageMinor(vatBaseMinor, commodity.vatRatePct);
  appliedRules.push(`GB_IMPORT_VAT:${commodity.vatRatePct}%_ON_CIF_PLUS_DUTY`);

  const totalTaxesAndDutiesMinor = baseDutyMinor + importVatMinor;
  const totalLandedCostMinor = cifMinor + totalTaxesAndDutiesMinor;

  return {
    destination: "GB",
    normalizedCode: commodity.code,
    currency: "GBP",
    customsValuationBase: fromMinorUnits(cifMinor),
    baseDutyAmount: fromMinorUnits(baseDutyMinor),
    remedySurchargeAmount: 0,
    mpfAmount: 0,
    hmfAmount: 0,
    importVatAmount: fromMinorUnits(importVatMinor),
    totalTaxesAndDuties: fromMinorUnits(totalTaxesAndDutiesMinor),
    totalLandedCost: fromMinorUnits(totalLandedCostMinor),
    deMinimisApplied,
    appliedRules,
    coverageTier: "preview_sample",
    snapshotBuiltAtUtc: builtAtUtc,
    snapshotSha256,
    complianceNotice: `${CUSTOMS_NON_BROKER_NOTICE} ${buildSnapshotAccuracyNotice(snapshotSha256, builtAtUtc, "UK landed cost preview sample dataset")}`,
    attributionNotice: OGL_V3_ATTRIBUTIONS.hmrc,
  };
}

function calculateUsLandedCost(
  store: ReadOnlySnapshotStore,
  input: FreightLandedCostInput,
  snapshotSha256: string,
  builtAtUtc: string,
  customsValueMinor: number,
  freightMinor: number,
  insuranceMinor: number,
  includesFreightAndInsurance: boolean,
  agreementCode: string | undefined
): FreightLandedCostOutput {
  const commodity = store.getUsHts(input.code);
  const appliedRules: string[] = ["US_FOB_VALUATION:CUSTOMS_VALUE"];

  let effectiveDutyRatePct = commodity.generalRatePct;
  let matchedSpecialAgreement: string | null = null;

  if (agreementCode !== undefined) {
    const specialRate = commodity.specialRates[agreementCode];
    if (specialRate !== undefined) {
      effectiveDutyRatePct = specialRate;
      matchedSpecialAgreement = agreementCode;
      appliedRules.push(`US_SPECIAL_RATE:${agreementCode}:${specialRate}%`);
    } else {
      appliedRules.push(
        `US_GENERAL_MFN_FALLBACK:agreement_${agreementCode}_not_covered_applying_general_rate_${commodity.generalRatePct}%`
      );
    }
  } else {
    appliedRules.push(`US_GENERAL_MFN_RATE:${commodity.generalRatePct}%`);
  }

  const baseDutyMinor = applyPercentageMinor(customsValueMinor, effectiveDutyRatePct);

  const remedies = resolveUsRemedies(store, commodity, input.originIso2);
  let remedySurchargeMinor = 0;
  for (const remedy of remedies) {
    remedySurchargeMinor += applyPercentageMinor(customsValueMinor, remedy.additionalRatePct);
    appliedRules.push(`US_REMEDY:${remedy.remedyId}:${remedy.additionalRatePct}%`);
  }

  let mpfMinor = 0;
  if (customsValueMinor > US_FORMAL_ENTRY_THRESHOLD_MINOR) {
    if (matchedSpecialAgreement === "USMCA") {
      appliedRules.push("US_MPF_EXEMPT:USMCA");
    } else {
      const rawMpfMinor = Math.round(customsValueMinor * US_MPF_RATE);
      mpfMinor = clamp(rawMpfMinor, US_MPF_MIN_MINOR, US_MPF_MAX_MINOR);
      appliedRules.push("US_MPF_FORMAL_ENTRY:0.3464%_CLAMPED_32.71_634.62");
    }
  } else {
    appliedRules.push("US_MPF_INFORMAL_ENTRY:<=2500_USD");
  }

  let hmfMinor = 0;
  if (input.transportMode === "OCEAN") {
    hmfMinor = Math.round(customsValueMinor * US_HMF_RATE);
    appliedRules.push("US_HMF_OCEAN:0.125%");
  }

  const totalTaxesAndDutiesMinor = baseDutyMinor + remedySurchargeMinor + mpfMinor + hmfMinor;
  const landedBaseMinor = includesFreightAndInsurance
    ? customsValueMinor
    : customsValueMinor + freightMinor + insuranceMinor;
  const totalLandedCostMinor = landedBaseMinor + totalTaxesAndDutiesMinor;

  return {
    destination: "US",
    normalizedCode: commodity.htsCode,
    currency: "USD",
    customsValuationBase: fromMinorUnits(customsValueMinor),
    baseDutyAmount: fromMinorUnits(baseDutyMinor),
    remedySurchargeAmount: fromMinorUnits(remedySurchargeMinor),
    mpfAmount: fromMinorUnits(mpfMinor),
    hmfAmount: fromMinorUnits(hmfMinor),
    importVatAmount: 0,
    totalTaxesAndDuties: fromMinorUnits(totalTaxesAndDutiesMinor),
    totalLandedCost: fromMinorUnits(totalLandedCostMinor),
    deMinimisApplied: false,
    appliedRules,
    coverageTier: "preview_sample",
    snapshotBuiltAtUtc: builtAtUtc,
    snapshotSha256,
    complianceNotice: `${CUSTOMS_NON_BROKER_NOTICE} ${buildSnapshotAccuracyNotice(snapshotSha256, builtAtUtc, "US landed cost preview sample dataset")}`,
    attributionNotice: OGL_V3_ATTRIBUTIONS.usitc,
  };
}

export function lookupTariffBatch(
  store: ReadOnlySnapshotStore,
  input: TariffLookupBatchInput
): TariffLookupBatchOutput {
  const meta = store.getMetadata();
  const memo = new Map<string, { ok: true; data: TariffLookupOutput } | { ok: false; error: string }>();
  const results: TariffLookupBatchItemResult[] = [];
  let foundCount = 0;
  let notFoundCount = 0;

  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index]!;
    const cacheKey = `${item.jurisdiction}:${item.code}`;
    let outcome = memo.get(cacheKey);
    if (!outcome) {
      try {
        outcome = { ok: true, data: lookupTariff(store, item) };
      } catch (err) {
        if (err instanceof SnapshotMissError) {
          outcome = { ok: false, error: err.message };
        } else {
          throw err;
        }
      }
      memo.set(cacheKey, outcome);
    }

    if (outcome.ok) {
      foundCount += 1;
      results.push({
        ok: true,
        index,
        jurisdiction: item.jurisdiction,
        requestedCode: item.code,
        data: outcome.data,
      });
    } else {
      notFoundCount += 1;
      results.push({
        ok: false,
        index,
        jurisdiction: item.jurisdiction,
        requestedCode: item.code,
        error: outcome.error,
      });
    }
  }

  return {
    totalRequested: input.items.length,
    foundCount,
    notFoundCount,
    results,
    coverageTier: "preview_sample",
    snapshotVersion: meta.schemaVersion,
    sourceTimestampUtc: meta.builtAtUtc,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: `${CUSTOMS_NON_BROKER_NOTICE} ${buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK/US Tariff batch preview sample dataset")}`,
    attributionNotice: `${OGL_V3_ATTRIBUTIONS.hmrc} ${OGL_V3_ATTRIBUTIONS.usitc}`,
  };
}

export function calculateFreightLandedCostBatch(
  store: ReadOnlySnapshotStore,
  input: FreightLandedCostBatchInput
): FreightLandedCostBatchOutput {
  const meta = store.getMetadata();
  const results: FreightLandedCostBatchItemResult[] = [];
  let succeededCount = 0;
  let failedCount = 0;

  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index]!;
    try {
      const data = calculateFreightLandedCost(store, item);
      succeededCount += 1;
      results.push({ ok: true, index, data });
    } catch (err) {
      if (err instanceof SnapshotMissError || err instanceof CurrencyMismatchError) {
        failedCount += 1;
        results.push({ ok: false, index, error: err.message });
      } else {
        throw err;
      }
    }
  }

  return {
    totalRequested: input.items.length,
    succeededCount,
    failedCount,
    results,
    coverageTier: "preview_sample",
    snapshotVersion: meta.schemaVersion,
    sourceTimestampUtc: meta.builtAtUtc,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: `${CUSTOMS_NON_BROKER_NOTICE} ${buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK/US landed cost batch preview sample dataset")}`,
    attributionNotice: `${OGL_V3_ATTRIBUTIONS.hmrc} ${OGL_V3_ATTRIBUTIONS.usitc}`,
  };
}
