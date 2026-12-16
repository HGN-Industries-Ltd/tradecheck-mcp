import {
  FATF_CITATION,
  FATF_VERBATIM_ADAPTATION_DISCLAIMER,
  buildSnapshotAccuracyNotice,
} from "../../compliance/attributions.js";
import type { AmlCountryRiskRecord, ReadOnlySnapshotStore } from "../../storage/snapshot_store.js";
import type {
  AmlCorridorLeg,
  AmlCorridorLegRole,
  AmlCorridorScreenInput,
  AmlCorridorScreenOutput,
  AmlCountryRiskBatchInput,
  AmlCountryRiskBatchItemResult,
  AmlCountryRiskBatchOutput,
  AmlCountryRiskFields,
  AmlCountryRiskInput,
  AmlCountryRiskOutput,
  AmlRiskTier,
} from "./schemas.js";

const DEFAULT_AML_EFFECTIVE_FROM = "2026-10-30";
const UNLISTED_STATUTORY_SOURCE =
  "Not listed on FATF (30 Oct 2026), UK MLR 2017 HRTC, EU Tax List (9 Oct 2026), UK ECJU, EU CFSP, or US OFAC comprehensive embargo schedules";

const RISK_TIER_RANK: Readonly<Record<AmlRiskTier, number>> = {
  STANDARD: 0,
  ELEVATED: 1,
  HIGH: 2,
  PROHIBITED: 3,
};

function computeRiskTier(record: AmlCountryRiskRecord): AmlRiskTier {
  if (
    record.fatfStatus === "BLACK_LIST" ||
    record.ofacComprehensiveEmbargo ||
    (record.ukArmsEmbargo && (record.iso2 === "RU" || record.iso2 === "BY"))
  ) {
    return "PROHIBITED";
  }
  if (
    record.fatfStatus === "GREY_LIST" ||
    record.ukMlrHighRisk ||
    record.euTaxStatus === "ANNEX_I_BLACKLIST" ||
    record.ukArmsEmbargo ||
    record.euRestrictiveMeasures
  ) {
    return "HIGH";
  }
  if (record.euTaxStatus === "ANNEX_II_GREYLIST") {
    return "ELEVATED";
  }
  return "STANDARD";
}

function buildComplianceActions(
  record: AmlCountryRiskRecord,
  riskTier: AmlRiskTier
): string[] {
  const actions: string[] = [];
  if (riskTier === "PROHIBITED") {
    actions.push("BLOCK_OR_ESCALATE_PROHIBITED_JURISDICTION");
  }
  if (record.fatfStatus === "BLACK_LIST") {
    actions.push("APPLY_FATF_CALL_FOR_ACTION_COUNTERMEASURES");
  }
  if (record.ukMlrHighRisk) {
    actions.push("APPLY_UK_MLR_2017_REG_33_ENHANCED_DUE_DILIGENCE");
  }
  if (record.ofacComprehensiveEmbargo) {
    actions.push("BLOCK_US_NEXUS_UNDER_OFAC_COMPREHENSIVE_EMBARGO");
  }
  if (record.ukArmsEmbargo) {
    actions.push("SCREEN_UK_ECJU_ARMS_AND_STRATEGIC_TRADE_RESTRICTIONS");
  }
  if (record.euRestrictiveMeasures) {
    actions.push("SCREEN_EU_CFSP_RESTRICTIVE_MEASURES");
  }
  if (record.euTaxStatus === "ANNEX_I_BLACKLIST") {
    actions.push("APPLY_EU_DAC6_AND_DEFENSIVE_TAX_MEASURES");
  } else if (record.euTaxStatus === "ANNEX_II_GREYLIST") {
    actions.push("MONITOR_EU_TAX_COOPERATION_COMMITMENTS");
  }
  if (actions.length === 0) {
    actions.push("STANDARD_CUSTOMER_DUE_DILIGENCE_APPLICABLE");
  }
  return actions;
}

function evaluateCountryFields(
  store: ReadOnlySnapshotStore,
  rawIso2: string
): AmlCountryRiskFields {
  const iso2 = rawIso2.trim().toUpperCase();
  const record = store.getAmlCountryRisk(iso2);

  if (record === null) {
    return {
      countryIso2: iso2,
      countryName: null,
      listedOnAnySchedule: false,
      riskTier: "STANDARD",
      fatfStatus: "NONE",
      ukMlrHighRisk: false,
      ukMlrEddRequired: false,
      euTaxStatus: "NONE",
      ukArmsEmbargo: false,
      ofacComprehensiveEmbargo: false,
      euRestrictiveMeasures: false,
      complianceActions: ["STANDARD_CUSTOMER_DUE_DILIGENCE_APPLICABLE"],
      statutorySources: [UNLISTED_STATUTORY_SOURCE],
      effectiveFrom: DEFAULT_AML_EFFECTIVE_FROM,
    };
  }

  const listedOnAnySchedule =
    record.fatfStatus !== "NONE" ||
    record.ukMlrHighRisk ||
    record.euTaxStatus !== "NONE" ||
    record.ukArmsEmbargo ||
    record.ofacComprehensiveEmbargo ||
    record.euRestrictiveMeasures;

  const riskTier = computeRiskTier(record);

  return {
    countryIso2: record.iso2,
    countryName: record.countryName,
    listedOnAnySchedule,
    riskTier,
    fatfStatus: record.fatfStatus,
    ukMlrHighRisk: record.ukMlrHighRisk,
    ukMlrEddRequired: record.ukMlrHighRisk,
    euTaxStatus: record.euTaxStatus,
    ukArmsEmbargo: record.ukArmsEmbargo,
    ofacComprehensiveEmbargo: record.ofacComprehensiveEmbargo,
    euRestrictiveMeasures: record.euRestrictiveMeasures,
    complianceActions: buildComplianceActions(record, riskTier),
    statutorySources: [...record.statutorySources],
    effectiveFrom: record.effectiveFrom,
  };
}

export function assessAmlCountryRisk(
  store: ReadOnlySnapshotStore,
  input: AmlCountryRiskInput
): AmlCountryRiskOutput {
  const meta = store.getMetadata();
  const fields = evaluateCountryFields(store, input.countryIso2);
  return {
    ...fields,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    fatfCitation: FATF_CITATION,
    fatfAdaptationDisclaimer: FATF_VERBATIM_ADAPTATION_DISCLAIMER,
    complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "AML & FATF country risk schedule"),
  };
}

export function screenAmlCorridor(
  store: ReadOnlySnapshotStore,
  input: AmlCorridorScreenInput
): AmlCorridorScreenOutput {
  const originIso2 = input.originIso2.trim().toUpperCase();
  const destinationIso2 = input.destinationIso2.trim().toUpperCase();

  const orderedEntries: Array<{ readonly iso2: string; readonly role: AmlCorridorLegRole }> = [
    { iso2: originIso2, role: "ORIGIN" },
    ...input.intermediaryIso2.map((code) => ({
      iso2: code.trim().toUpperCase(),
      role: "INTERMEDIARY" as const,
    })),
    { iso2: destinationIso2, role: "DESTINATION" },
  ];

  const rolesByIso = new Map<string, AmlCorridorLegRole[]>();
  const uniqueOrder: string[] = [];

  for (const entry of orderedEntries) {
    let roles = rolesByIso.get(entry.iso2);
    if (roles === undefined) {
      roles = [];
      rolesByIso.set(entry.iso2, roles);
      uniqueOrder.push(entry.iso2);
    }
    if (!roles.includes(entry.role)) {
      roles.push(entry.role);
    }
  }

  let highestRiskTier: AmlRiskTier = "STANDARD";
  let corridorEddRequired = false;
  let blockedByEmbargo = false;
  const flaggedJurisdictions: string[] = [];
  const legs: AmlCorridorLeg[] = [];

  for (const iso2 of uniqueOrder) {
    const fields = evaluateCountryFields(store, iso2);
    const roles = rolesByIso.get(iso2)!;
    legs.push({ ...fields, roles });

    if (RISK_TIER_RANK[fields.riskTier] > RISK_TIER_RANK[highestRiskTier]) {
      highestRiskTier = fields.riskTier;
    }
    if (fields.ukMlrEddRequired) {
      corridorEddRequired = true;
    }
    if (fields.riskTier === "PROHIBITED") {
      blockedByEmbargo = true;
    }
    if (fields.riskTier !== "STANDARD") {
      flaggedJurisdictions.push(iso2);
    }
  }

  const meta = store.getMetadata();
  return {
    originIso2,
    destinationIso2,
    highestRiskTier,
    corridorEddRequired,
    blockedByEmbargo,
    flaggedJurisdictions,
    legs,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    fatfCitation: FATF_CITATION,
    fatfAdaptationDisclaimer: FATF_VERBATIM_ADAPTATION_DISCLAIMER,
    complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "AML & FATF corridor risk schedule"),
  };
}

export function assessAmlCountryRiskBatch(
  store: ReadOnlySnapshotStore,
  input: AmlCountryRiskBatchInput
): AmlCountryRiskBatchOutput {
  const summaryByRiskTier: Record<AmlRiskTier, number> = {
    PROHIBITED: 0,
    HIGH: 0,
    ELEVATED: 0,
    STANDARD: 0,
  };
  let eddRequiredCount = 0;
  const memo = new Map<string, AmlCountryRiskFields>();
  const results: AmlCountryRiskBatchItemResult[] = [];

  for (let index = 0; index < input.countries.length; index += 1) {
    const normalized = input.countries[index]!.trim().toUpperCase();
    let fields = memo.get(normalized);
    if (fields === undefined) {
      fields = evaluateCountryFields(store, normalized);
      memo.set(normalized, fields);
    }
    summaryByRiskTier[fields.riskTier] += 1;
    if (fields.ukMlrEddRequired) {
      eddRequiredCount += 1;
    }
    results.push({ index, ...fields });
  }

  const meta = store.getMetadata();
  return {
    totalRequested: input.countries.length,
    summaryByRiskTier,
    eddRequiredCount,
    results,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    fatfCitation: FATF_CITATION,
    fatfAdaptationDisclaimer: FATF_VERBATIM_ADAPTATION_DISCLAIMER,
    complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "AML & FATF batch country risk schedule"),
  };
}
