import { OGL_V3_ATTRIBUTIONS, buildSnapshotAccuracyNotice } from "../../compliance/attributions.js";
import type {
  ExportControlEntryRecord,
  ReadOnlySnapshotStore,
} from "../../storage/snapshot_store.js";
import type {
  ExportControlBatchScreenInput,
  ExportControlBatchScreenItemResult,
  ExportControlBatchScreenOutput,
  ExportControlDecodedEntry,
  ExportControlDestinationRisk,
  ExportControlDetermination,
  ExportControlLookupInput,
  ExportControlLookupOutput,
  ExportControlMatchedEntry,
  ExportControlScreenFields,
  ExportControlScreenInput,
  ExportControlScreenOutput,
} from "./schemas.js";

const STATUTORY_FRAMEWORK =
  "UK Export Control Order 2008 (SI 2008/3231) & Regulation (EU) 2021/821 Annex I";

const INDICATIVE_LEGAL_NOTICE =
  "INDICATIVE SCREENING ONLY: CN-to-control-list correlations are indicative only under Regulation (EU) 2021/821 Annex I and the UK Export Control Order 2008. Final classification requires technical assessment against exact statutory control parameters and military end-use (catch-all) checks.";

const CATEGORY_NAMES: Readonly<Record<number, string>> = {
  0: "Category 0 — Nuclear Materials, Facilities and Equipment",
  1: "Category 1 — Special Materials and Related Equipment",
  2: "Category 2 — Materials Processing",
  3: "Category 3 — Electronics",
  4: "Category 4 — Computers",
  5: "Category 5 — Telecommunications and Information Security",
  6: "Category 6 — Sensors and Lasers",
  7: "Category 7 — Navigation and Avionics",
  8: "Category 8 — Marine",
  9: "Category 9 — Aerospace and Propulsion",
  99: "UK Military List (Schedule 2, Export Control Order 2008)",
};

const GROUP_NAMES: Readonly<Record<string, string>> = {
  A: "Systems, Equipment and Components",
  B: "Test, Inspection and Production Equipment",
  C: "Materials",
  D: "Software",
  E: "Technology",
  ML: "UK Military List",
};

function decodeEntry(entry: ExportControlEntryRecord): ExportControlDecodedEntry {
  return {
    controlCode: entry.controlCode,
    category: entry.category,
    categoryName: CATEGORY_NAMES[entry.category] ?? `Category ${entry.category}`,
    groupCode: entry.groupCode,
    groupName: GROUP_NAMES[entry.groupCode] ?? entry.groupCode,
    regimeList: entry.regimeList,
    title: entry.title,
    technicalSummary: entry.technicalSummary,
    statutoryCitation: entry.statutoryCitation,
    effectiveFrom: entry.effectiveFrom,
  };
}

export function lookupExportControl(
  store: ReadOnlySnapshotStore,
  input: ExportControlLookupInput
): ExportControlLookupOutput {
  const meta = store.getMetadata();
  let matchedRecords: readonly ExportControlEntryRecord[];

  if (input.controlCode !== undefined) {
    const exact = store.getExportControlEntry(input.controlCode);
    if (exact === null) {
      matchedRecords = [];
    } else {
      const categoryOk = input.category === undefined || exact.category === input.category;
      const kw = input.keyword?.trim().toLowerCase();
      const keywordOk =
        kw === undefined ||
        exact.controlCode.toLowerCase().includes(kw) ||
        exact.title.toLowerCase().includes(kw) ||
        exact.technicalSummary.toLowerCase().includes(kw) ||
        exact.statutoryCitation.toLowerCase().includes(kw);
      matchedRecords = categoryOk && keywordOk ? [exact] : [];
    }
  } else {
    matchedRecords = store.searchExportControlEntries({
      category: input.category,
      keyword: input.keyword,
      limit: input.limit,
    });
  }

  const entries = matchedRecords.map(decodeEntry);
  return {
    totalMatched: entries.length,
    entries,
    statutoryFramework: STATUTORY_FRAMEWORK,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK & EU Strategic Export Control schedule"),
    attributionNotice: OGL_V3_ATTRIBUTIONS.ecju,
  };
}

function evaluateExportControlScreen(
  store: ReadOnlySnapshotStore,
  input: ExportControlScreenInput
): ExportControlScreenFields {
  const destinationIso2 = input.destinationIso2.trim().toUpperCase();
  const normalizedCnCode =
    input.cnCode !== undefined ? input.cnCode.replace(/[\s.]/g, "") : null;
  const requestedControlCode =
    input.controlCode !== undefined ? input.controlCode.trim().toUpperCase() : null;

  const destRecord = store.getAmlCountryRisk(destinationIso2);
  const ukArmsEmbargo = destRecord?.ukArmsEmbargo ?? false;
  const ofacComprehensiveEmbargo = destRecord?.ofacComprehensiveEmbargo ?? false;
  const euRestrictiveMeasures = destRecord?.euRestrictiveMeasures ?? false;
  const russiaBelarusDualUseBan = destinationIso2 === "RU" || destinationIso2 === "BY";

  const destinationRisk: ExportControlDestinationRisk = {
    destinationIso2,
    countryName: destRecord?.countryName ?? null,
    ukArmsEmbargo,
    russiaBelarusDualUseBan,
    ofacComprehensiveEmbargo,
    euRestrictiveMeasures,
  };

  const ruleTrace: string[] = [];
  const matchedByCode = new Map<string, ExportControlMatchedEntry>();
  let hasExactControlMatch = false;

  if (requestedControlCode !== null) {
    const exact = store.getExportControlEntry(requestedControlCode);
    if (exact !== null) {
      hasExactControlMatch = true;
      matchedByCode.set(exact.controlCode, {
        ...decodeEntry(exact),
        matchBasis: "EXACT_CONTROL_CODE",
        matchedCnPrefix: null,
        matchNote: "Exact statutory control list entry match",
      });
      ruleTrace.push(`EXACT_CONTROL_CODE_MATCH:${exact.controlCode}`);
    } else {
      ruleTrace.push(`CONTROL_CODE_NOT_FOUND_IN_SNAPSHOT:${requestedControlCode}`);
    }
  }

  if (normalizedCnCode !== null) {
    const correlations = store.findExportControlCorrelationsByCn(normalizedCnCode);
    if (correlations.length === 0) {
      ruleTrace.push(`NO_INDICATIVE_CN_CORRELATION:${normalizedCnCode}`);
    }
    for (const corr of correlations) {
      ruleTrace.push(`INDICATIVE_CN_CORRELATION:${corr.cnPrefix}->${corr.entry.controlCode}`);
      if (!matchedByCode.has(corr.entry.controlCode)) {
        matchedByCode.set(corr.entry.controlCode, {
          ...decodeEntry(corr.entry),
          matchBasis: "INDICATIVE_CN_CORRELATION",
          matchedCnPrefix: corr.cnPrefix,
          matchNote: corr.matchNote,
        });
      }
    }
  }

  const matchedEntries = Array.from(matchedByCode.values());
  const hasAnyMatch = matchedEntries.length > 0;
  const hasMilitaryMatch = matchedEntries.some((entry) => entry.regimeList === "UK_MILITARY_LIST");

  if (ofacComprehensiveEmbargo) {
    ruleTrace.push(`DEST_OFAC_COMPREHENSIVE_EMBARGO:${destinationIso2}`);
  }
  if (russiaBelarusDualUseBan) {
    ruleTrace.push(`DEST_RUSSIA_BELARUS_DUAL_USE_BAN:${destinationIso2}`);
  }
  if (ukArmsEmbargo) {
    ruleTrace.push(`DEST_UK_ARMS_EMBARGO:${destinationIso2}`);
  }
  if (euRestrictiveMeasures) {
    ruleTrace.push(`DEST_EU_RESTRICTIVE_MEASURES:${destinationIso2}`);
  }

  let determination: ExportControlDetermination;
  if (
    ofacComprehensiveEmbargo ||
    (hasAnyMatch && russiaBelarusDualUseBan) ||
    (hasMilitaryMatch && (ukArmsEmbargo || euRestrictiveMeasures))
  ) {
    determination = "PROHIBITED_EMBARGO";
    ruleTrace.push("VERDICT_PROHIBITED_EMBARGO");
  } else if (
    hasExactControlMatch ||
    (hasAnyMatch && (ukArmsEmbargo || euRestrictiveMeasures))
  ) {
    determination = "LICENCE_REQUIRED_LIKELY";
    ruleTrace.push("VERDICT_LICENCE_REQUIRED_LIKELY");
  } else if (hasAnyMatch) {
    determination = "TECHNICAL_ASSESSMENT_REQUIRED";
    ruleTrace.push("VERDICT_TECHNICAL_ASSESSMENT_REQUIRED");
  } else {
    determination = "NO_INDICATIVE_TRIGGER";
    if (ukArmsEmbargo || russiaBelarusDualUseBan) {
      ruleTrace.push("END_USE_CATCH_ALL_CHECK_STILL_REQUIRED");
    }
    ruleTrace.push("VERDICT_NO_INDICATIVE_TRIGGER");
  }

  return {
    destinationIso2,
    normalizedCnCode,
    requestedControlCode,
    determination,
    destinationRisk,
    matchedEntries,
    ruleTrace,
    legalNotice: INDICATIVE_LEGAL_NOTICE,
  };
}

export function screenExportControl(
  store: ReadOnlySnapshotStore,
  input: ExportControlScreenInput
): ExportControlScreenOutput {
  const meta = store.getMetadata();
  return {
    ...evaluateExportControlScreen(store, input),
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    attributionNotice: OGL_V3_ATTRIBUTIONS.ecju,
  };
}

export function screenExportControlBatch(
  store: ReadOnlySnapshotStore,
  input: ExportControlBatchScreenInput
): ExportControlBatchScreenOutput {
  const summaryByDetermination: Record<ExportControlDetermination, number> = {
    PROHIBITED_EMBARGO: 0,
    LICENCE_REQUIRED_LIKELY: 0,
    TECHNICAL_ASSESSMENT_REQUIRED: 0,
    NO_INDICATIVE_TRIGGER: 0,
  };
  const results: ExportControlBatchScreenItemResult[] = [];

  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index]!;
    const screened = evaluateExportControlScreen(store, item);
    summaryByDetermination[screened.determination] += 1;
    results.push({ index, ...screened });
  }

  const meta = store.getMetadata();
  return {
    totalRequested: input.items.length,
    summaryByDetermination,
    results,
    legalNotice: INDICATIVE_LEGAL_NOTICE,
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    attributionNotice: OGL_V3_ATTRIBUTIONS.ecju,
  };
}
