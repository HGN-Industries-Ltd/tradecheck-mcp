import {
  FCRA_NON_CRA_NOTICE,
  OGL_V3_ATTRIBUTIONS,
  buildSnapshotAccuracyNotice,
} from "../../compliance/attributions.js";
import type {
  ReadOnlySnapshotStore,
  SanctionsEntryRecord,
  UkCompanyRecord,
} from "../../storage/snapshot_store.js";
import { sanitizePreview64 } from "../../tools/error_sanitizer.js";
import {
  normalizeEntityText,
  prepareCandidate,
  prepareQuery,
  scorePreparedEntityName,
  type PreparedCandidate,
  type PreparedQuery,
} from "./matcher.js";
import type {
  SanctionsMatch,
  SanctionsMatchBasis,
  SanctionsScreenBatchInput,
  SanctionsScreenBatchItemResult,
  SanctionsScreenBatchOutput,
  SanctionsScreenInput,
  SanctionsScreenOutput,
  SanctionsSource,
  UkComplianceCompanyRecord,
  UkComplianceSanctionsHit,
  UkEntityComplianceInput,
  UkEntityComplianceOutput,
} from "./schemas.js";

const HIGH_CONFIDENCE_BLOCK_THRESHOLD = 0.95;
const MAX_SANCTIONS_MATCHES = 50;
const MAX_SANCTIONS_BATCH_MATCHES_PER_ENTITY = 10;
const ALL_SANCTIONS_SOURCES: readonly SanctionsSource[] = ["UK_FCDO", "US_OFAC"];

interface CandidateEvaluation {
  readonly matchedText: string;
  readonly score: number;
  readonly matchBasis: SanctionsMatchBasis;
}

interface PreparedSanctionsAlias {
  readonly aliasName: string;
  readonly prepared: PreparedCandidate;
}

interface PreparedSanctionsEntry {
  readonly primary: PreparedCandidate;
  readonly aliases: readonly PreparedSanctionsAlias[];
}

const preparedEntryCache = new WeakMap<SanctionsEntryRecord, PreparedSanctionsEntry>();

function getPreparedEntry(entry: SanctionsEntryRecord): PreparedSanctionsEntry {
  const cached = preparedEntryCache.get(entry);
  if (cached !== undefined) {
    return cached;
  }
  const prepared: PreparedSanctionsEntry = {
    primary: prepareCandidate(entry.normalizedName),
    aliases: entry.aliases.map((alias) => ({
      aliasName: alias.aliasName,
      prepared: prepareCandidate(alias.normalizedAlias),
    })),
  };
  preparedEntryCache.set(entry, prepared);
  return prepared;
}

function basisPriority(basis: SanctionsMatchBasis): number {
  switch (basis) {
    case "EXACT":
      return 3;
    case "ALIAS_EXACT":
      return 2;
    case "FUZZY_JARO_WINKLER":
      return 1;
  }
}

function evaluateEntryAgainstQuery(
  preparedQuery: PreparedQuery,
  entry: SanctionsEntryRecord,
  minMatchScore: number
): CandidateEvaluation {
  const prepared = getPreparedEntry(entry);
  const primaryResult = scorePreparedEntityName(preparedQuery, prepared.primary, minMatchScore);
  let best: CandidateEvaluation = {
    matchedText: entry.primaryName,
    score: primaryResult.score,
    matchBasis: primaryResult.exact ? "EXACT" : "FUZZY_JARO_WINKLER",
  };

  if (best.matchBasis === "EXACT") {
    return best;
  }

  for (const alias of prepared.aliases) {
    const aliasThreshold = best.score > minMatchScore ? best.score : minMatchScore;
    const aliasResult = scorePreparedEntityName(preparedQuery, alias.prepared, aliasThreshold);
    const candidate: CandidateEvaluation = {
      matchedText: alias.aliasName,
      score: aliasResult.score,
      matchBasis: aliasResult.exact ? "ALIAS_EXACT" : "FUZZY_JARO_WINKLER",
    };

    if (
      candidate.score > best.score ||
      (candidate.score === best.score &&
        basisPriority(candidate.matchBasis) > basisPriority(best.matchBasis))
    ) {
      best = candidate;
      if (best.matchBasis === "ALIAS_EXACT") {
        return best;
      }
    }
  }

  return best;
}

function compareStringsAscii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function screenSanctionsEntity(
  store: ReadOnlySnapshotStore,
  input: SanctionsScreenInput
): SanctionsScreenOutput {
  const meta = store.getMetadata();
  const normalizedQuery = normalizeEntityText(input.queryName);

  if (normalizedQuery.length === 0) {
    return {
      matched: false,
      highestScore: 0,
      matches: [],
      listSnapshotUtc: meta.builtAtUtc,
      snapshotSha256: meta.sqliteSha256,
      complianceNotice: `${FCRA_NON_CRA_NOTICE} ${buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK FCDO & US OFAC sanctions lists")}`,
      attributionNotice: OGL_V3_ATTRIBUTIONS.fcdo,
    };
  }

  const preparedQuery = prepareQuery(normalizedQuery);
  const uniqueSources = Array.from(new Set(input.sources));
  const entries = store.listSanctionsEntries(uniqueSources, input.entityType);
  const matches: SanctionsMatch[] = [];

  for (const entry of entries) {
    const best = evaluateEntryAgainstQuery(preparedQuery, entry, input.minMatchScore);
    if (best.score >= input.minMatchScore) {
      matches.push({
        source: entry.source,
        uniqueRef: entry.uniqueRef,
        primaryName: entry.primaryName,
        matchedText: best.matchedText,
        entityType: entry.entityType,
        regime: entry.regime,
        score: best.score,
        matchBasis: best.matchBasis,
      });
    }
  }

  matches.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    const sourceOrder = compareStringsAscii(left.source, right.source);
    if (sourceOrder !== 0) {
      return sourceOrder;
    }
    return compareStringsAscii(left.uniqueRef, right.uniqueRef);
  });

  const boundedMatches =
    matches.length > MAX_SANCTIONS_MATCHES ? matches.slice(0, MAX_SANCTIONS_MATCHES) : matches;

  return {
    matched: boundedMatches.length > 0,
    highestScore: boundedMatches[0]?.score ?? 0,
    matches: boundedMatches,
    listSnapshotUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: `${FCRA_NON_CRA_NOTICE} ${buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK FCDO & US OFAC sanctions lists")}`,
    attributionNotice: OGL_V3_ATTRIBUTIONS.fcdo,
  };
}

function toComplianceCompanyRecord(row: UkCompanyRecord): UkComplianceCompanyRecord {
  return {
    companyNumber: row.companyNumber,
    companyName: row.companyName,
    companyStatus: row.companyStatus,
    insolvencyFlag: row.insolvencyFlag,
    sicCodes: [...row.sicCodes],
  };
}

export function checkUkEntityCompliance(
  store: ReadOnlySnapshotStore,
  input: UkEntityComplianceInput
): UkEntityComplianceOutput {
  const ruleTrace: string[] = [];
  let companyRow: UkCompanyRecord | null = null;

  if (input.companyNumber !== undefined) {
    companyRow = store.getUkCompanyByNumber(input.companyNumber);
    ruleTrace.push(
      companyRow !== null
        ? `COMPANY_LOOKUP_BY_NUMBER_HIT:${companyRow.companyNumber}`
        : `COMPANY_LOOKUP_BY_NUMBER_MISS:${sanitizePreview64(input.companyNumber)}`
    );
  } else if (input.companyName !== undefined) {
    const normalizedName = normalizeEntityText(input.companyName);
    companyRow = store.getUkCompanyByNormalizedName(normalizedName);
    ruleTrace.push(
      companyRow !== null
        ? `COMPANY_LOOKUP_BY_NAME_HIT:${companyRow.companyNumber}`
        : `COMPANY_LOOKUP_BY_NAME_MISS:${sanitizePreview64(input.companyName)}`
    );
  }

  const companySubjects: Array<{ readonly raw: string; readonly normalized: string }> = [];
  const seenCompanyNormalized = new Set<string>();
  if (companyRow !== null) {
    const normalizedRowName = normalizeEntityText(companyRow.companyName);
    if (normalizedRowName.length > 0 && !seenCompanyNormalized.has(normalizedRowName)) {
      companySubjects.push({ raw: companyRow.companyName, normalized: normalizedRowName });
      seenCompanyNormalized.add(normalizedRowName);
    }
  }
  if (input.companyName !== undefined) {
    const normalizedInputCompany = normalizeEntityText(input.companyName);
    if (normalizedInputCompany.length > 0 && !seenCompanyNormalized.has(normalizedInputCompany)) {
      companySubjects.push({ raw: input.companyName, normalized: normalizedInputCompany });
      seenCompanyNormalized.add(normalizedInputCompany);
    }
  }

  const officerSubjects: Array<{ readonly raw: string; readonly normalized: string }> = [];
  const seenOfficerNormalized = new Set<string>();
  for (const officerName of input.officerNames) {
    const normalizedOfficer = normalizeEntityText(officerName);
    if (normalizedOfficer.length > 0 && !seenOfficerNormalized.has(normalizedOfficer)) {
      officerSubjects.push({ raw: officerName, normalized: normalizedOfficer });
      seenOfficerNormalized.add(normalizedOfficer);
    }
  }

  const screenCache = new Map<string, SanctionsScreenOutput>();
  const screenOnce = (rawSubject: string, normalizedSubject: string): SanctionsScreenOutput => {
    const cached = screenCache.get(normalizedSubject);
    if (cached !== undefined) {
      return cached;
    }
    const result = screenSanctionsEntity(store, {
      queryName: rawSubject,
      entityType: "ANY",
      minMatchScore: input.minMatchScore,
      sources: [...ALL_SANCTIONS_SOURCES],
    });
    screenCache.set(normalizedSubject, result);
    return result;
  };

  const sanctionsHits: UkComplianceSanctionsHit[] = [];

  for (const subject of companySubjects) {
    const result = screenOnce(subject.raw, subject.normalized);
    for (const hit of result.matches) {
      sanctionsHits.push({
        screenedSubject: subject.raw,
        role: "COMPANY",
        hit,
      });
    }
  }

  for (const officer of officerSubjects) {
    const result = screenOnce(officer.raw, officer.normalized);
    for (const hit of result.matches) {
      sanctionsHits.push({
        screenedSubject: officer.raw,
        role: "OFFICER",
        hit,
      });
    }
  }

  const companyFoundInSnapshot = companyRow !== null;
  const hasHighConfidenceSanctionsHit = sanctionsHits.some(
    (entry) => entry.hit.score >= HIGH_CONFIDENCE_BLOCK_THRESHOLD
  );
  const hasModerateSanctionsHit = sanctionsHits.some(
    (entry) =>
      entry.hit.score >= input.minMatchScore && entry.hit.score < HIGH_CONFIDENCE_BLOCK_THRESHOLD
  );
  const hasInsolvency = companyRow !== null && companyRow.insolvencyFlag === true;
  const hasNonActiveStatus = companyRow !== null && companyRow.companyStatus !== "active";

  if (hasHighConfidenceSanctionsHit) {
    ruleTrace.push("BLOCK_SANCTIONS_HIGH_CONFIDENCE_HIT");
  }
  if (hasInsolvency) {
    ruleTrace.push("BLOCK_COMPANY_INSOLVENCY_FLAG");
  }
  if (companyRow !== null && companyRow.companyStatus !== "active") {
    ruleTrace.push(`BLOCK_COMPANY_STATUS_NOT_ACTIVE:${companyRow.companyStatus}`);
  }
  if (hasModerateSanctionsHit) {
    ruleTrace.push("REVIEW_SANCTIONS_MODERATE_HIT");
  }
  if (!companyFoundInSnapshot) {
    ruleTrace.push("REVIEW_COMPANY_NOT_FOUND_IN_SNAPSHOT");
  }

  let decision: "PASS" | "REVIEW" | "BLOCK";
  if (hasHighConfidenceSanctionsHit || hasInsolvency || hasNonActiveStatus) {
    decision = "BLOCK";
  } else if (hasModerateSanctionsHit || !companyFoundInSnapshot) {
    decision = "REVIEW";
  } else {
    decision = "PASS";
    ruleTrace.push("PASS_ACTIVE_COMPANY_NO_INSOLVENCY_NO_SANCTIONS_HITS");
  }

  const meta = store.getMetadata();
  return {
    decision,
    companyRecord: companyRow !== null ? toComplianceCompanyRecord(companyRow) : null,
    companyFoundInSnapshot,
    sanctionsHits,
    ruleTrace,
    coverageTier: "preview_sample",
    snapshotBuiltAtUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: `${FCRA_NON_CRA_NOTICE} ${buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK Companies House preview sample & live sanctions screening")}`,
    attributionNotice: OGL_V3_ATTRIBUTIONS.companiesHouse,
  };
}

export function screenSanctionsBatch(
  store: ReadOnlySnapshotStore,
  input: SanctionsScreenBatchInput
): SanctionsScreenBatchOutput {
  const meta = store.getMetadata();
  const memo = new Map<string, SanctionsScreenOutput>();
  const results: SanctionsScreenBatchItemResult[] = [];
  let flaggedCount = 0;
  let clearCount = 0;

  for (let index = 0; index < input.entities.length; index += 1) {
    const queryName = input.entities[index]!;
    const normalizedQuery = normalizeEntityText(queryName);
    let screened = memo.get(normalizedQuery);
    if (!screened) {
      screened = screenSanctionsEntity(store, {
        queryName,
        entityType: input.entityType,
        minMatchScore: input.minMatchScore,
        sources: input.sources,
      });
      memo.set(normalizedQuery, screened);
    }

    const boundedMatches =
      screened.matches.length > MAX_SANCTIONS_BATCH_MATCHES_PER_ENTITY
        ? screened.matches.slice(0, MAX_SANCTIONS_BATCH_MATCHES_PER_ENTITY)
        : screened.matches;

    if (screened.matched) {
      flaggedCount += 1;
    } else {
      clearCount += 1;
    }

    results.push({
      index,
      queryName,
      normalizedQuery,
      flagged: screened.matched,
      highestScore: screened.highestScore,
      matches: boundedMatches,
    });
  }

  return {
    totalScreened: input.entities.length,
    flaggedCount,
    clearCount,
    results,
    listSnapshotUtc: meta.builtAtUtc,
    snapshotSha256: meta.sqliteSha256,
    complianceNotice: `${FCRA_NON_CRA_NOTICE} ${buildSnapshotAccuracyNotice(meta.sqliteSha256, meta.builtAtUtc, "UK FCDO & US OFAC batch sanctions lists")}`,
    attributionNotice: OGL_V3_ATTRIBUTIONS.fcdo,
  };
}
