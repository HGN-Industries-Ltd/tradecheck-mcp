const COMBINING_DIACRITICS_RE = /\p{M}+/gu;
const NON_ALNUM_RE = /[^a-z0-9\s]+/g;
const MULTI_SPACE_RE = /\s+/g;

const MAX_NORMALIZED_LENGTH = 200;
const JARO_WINKLER_WEIGHT = 0.7;
const LEVENSHTEIN_WEIGHT = 0.3;
const TOKEN_SORTED_PENALTY = 0.98;
const MAX_FUZZY_SCORE = 0.99;

export interface NameSimilarityResult {
  readonly exact: boolean;
  readonly score: number;
}

export function normalizeEntityText(value: string): string {
  const folded = value.normalize("NFKD").replace(COMBINING_DIACRITICS_RE, "");
  const stripped = folded.toLowerCase().replace(NON_ALNUM_RE, " ");
  const collapsed = stripped.replace(MULTI_SPACE_RE, " ").trim();
  return collapsed.length > MAX_NORMALIZED_LENGTH
    ? collapsed.slice(0, MAX_NORMALIZED_LENGTH).trimEnd()
    : collapsed;
}

export function sortNormalizedTokens(normalized: string): string {
  if (normalized.length === 0) {
    return "";
  }
  const tokens = normalized.split(" ").filter((token) => token.length > 0);
  tokens.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return tokens.join(" ");
}

export function levenshteinDistance(left: string, right: string): number {
  const leftLen = left.length;
  const rightLen = right.length;
  if (leftLen === 0) {
    return rightLen;
  }
  if (rightLen === 0) {
    return leftLen;
  }

  let previousRow = new Array<number>(rightLen + 1);
  let currentRow = new Array<number>(rightLen + 1);
  for (let j = 0; j <= rightLen; j += 1) {
    previousRow[j] = j;
  }

  for (let i = 1; i <= leftLen; i += 1) {
    currentRow[0] = i;
    const leftCode = left.charCodeAt(i - 1);
    for (let j = 1; j <= rightLen; j += 1) {
      const substitutionCost = leftCode === right.charCodeAt(j - 1) ? 0 : 1;
      const deletion = previousRow[j]! + 1;
      const insertion = currentRow[j - 1]! + 1;
      const substitution = previousRow[j - 1]! + substitutionCost;
      currentRow[j] = Math.min(deletion, insertion, substitution);
    }
    const scratch = previousRow;
    previousRow = currentRow;
    currentRow = scratch;
  }

  return previousRow[rightLen]!;
}

export function levenshteinSimilarity(left: string, right: string): number {
  if (left.length === 0 || right.length === 0) {
    return 0;
  }
  if (left === right) {
    return 1;
  }
  const maxLength = Math.max(left.length, right.length);
  return 1 - levenshteinDistance(left, right) / maxLength;
}

export function jaroWinklerSimilarity(left: string, right: string, prefixScale = 0.1): number {
  if (left.length === 0 || right.length === 0) {
    return 0;
  }
  if (left === right) {
    return 1;
  }

  const leftLen = left.length;
  const rightLen = right.length;
  const matchWindow = Math.max(0, Math.floor(Math.max(leftLen, rightLen) / 2) - 1);

  const leftMatched = new Array<boolean>(leftLen).fill(false);
  const rightMatched = new Array<boolean>(rightLen).fill(false);

  let matchCount = 0;
  for (let i = 0; i < leftLen; i += 1) {
    const start = Math.max(0, i - matchWindow);
    const end = Math.min(i + matchWindow + 1, rightLen);
    const leftCode = left.charCodeAt(i);
    for (let j = start; j < end; j += 1) {
      if (!rightMatched[j] && leftCode === right.charCodeAt(j)) {
        leftMatched[i] = true;
        rightMatched[j] = true;
        matchCount += 1;
        break;
      }
    }
  }

  if (matchCount === 0) {
    return 0;
  }

  let transpositions = 0;
  let rightCursor = 0;
  for (let i = 0; i < leftLen; i += 1) {
    if (!leftMatched[i]) {
      continue;
    }
    while (rightCursor < rightLen && !rightMatched[rightCursor]) {
      rightCursor += 1;
    }
    if (left.charCodeAt(i) !== right.charCodeAt(rightCursor)) {
      transpositions += 1;
    }
    rightCursor += 1;
  }

  const jaro =
    (matchCount / leftLen +
      matchCount / rightLen +
      (matchCount - transpositions / 2) / matchCount) /
    3;

  const maxPrefix = Math.min(4, leftLen, rightLen);
  let commonPrefix = 0;
  while (commonPrefix < maxPrefix && left.charCodeAt(commonPrefix) === right.charCodeAt(commonPrefix)) {
    commonPrefix += 1;
  }

  return Math.min(1, jaro + commonPrefix * prefixScale * (1 - jaro));
}

function roundScore(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function blendedSimilarity(left: string, right: string): number {
  return (
    JARO_WINKLER_WEIGHT * jaroWinklerSimilarity(left, right) +
    LEVENSHTEIN_WEIGHT * levenshteinSimilarity(left, right)
  );
}

export function scoreEntityName(
  normalizedQuery: string,
  normalizedCandidate: string,
  precomputedSortedQuery?: string
): NameSimilarityResult {
  if (normalizedQuery.length === 0 || normalizedCandidate.length === 0) {
    return { exact: false, score: 0 };
  }
  if (normalizedQuery === normalizedCandidate) {
    return { exact: true, score: 1 };
  }

  const directScore = blendedSimilarity(normalizedQuery, normalizedCandidate);
  const sortedQuery = precomputedSortedQuery ?? sortNormalizedTokens(normalizedQuery);
  const sortedCandidate = sortNormalizedTokens(normalizedCandidate);
  // Slight penalty keeps token-reordered matches below 1.0 so exact order matches remain strictly distinguishable.
  const sortedScore = blendedSimilarity(sortedQuery, sortedCandidate) * TOKEN_SORTED_PENALTY;
  const fuzzyScore = Math.min(MAX_FUZZY_SCORE, Math.max(directScore, sortedScore));

  return {
    exact: false,
    score: roundScore(fuzzyScore),
  };
}
