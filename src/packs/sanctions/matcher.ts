const COMBINING_DIACRITICS_RE = /\p{M}+/gu;
const INVISIBLE_FORMAT_RE = /\p{Cf}/gu;
const NON_ALNUM_RE = /[^a-z0-9\s]+/g;
const MULTI_SPACE_RE = /\s+/g;

const PRE_POST_NFKD_MAX_CHARS = 256;
const MAX_ENTITY_TOKENS = 32;
const MAX_NORMALIZED_LENGTH = 200;
const JARO_WINKLER_WEIGHT = 0.7;
const LEVENSHTEIN_WEIGHT = 0.3;
const TOKEN_SORTED_PENALTY = 0.98;
const MAX_FUZZY_SCORE = 0.99;
const ROUNDING_EPSILON = 0.0001;
const SPACE_HI_BIT = 1 << 10;

let levPrevBuf = new Int32Array(256);
let levCurrBuf = new Int32Array(256);
let jwLeftBuf = new Uint8Array(256);
let jwRightBuf = new Uint8Array(256);

export interface NameSimilarityResult {
  readonly exact: boolean;
  readonly score: number;
}

export interface CharBitCount {
  readonly bit: number;
  readonly count: number;
}

export interface PreparedQuery {
  readonly normalized: string;
  readonly sorted: string;
  readonly charsLo: readonly CharBitCount[];
  readonly charsHi: readonly CharBitCount[];
}

export interface PreparedCandidate {
  readonly normalized: string;
  readonly sorted: string;
  readonly maskLo: number;
  readonly maskHi: number;
}

export function normalizeEntityText(value: string): string {
  const boundedRaw =
    value.length > PRE_POST_NFKD_MAX_CHARS ? value.slice(0, PRE_POST_NFKD_MAX_CHARS) : value;
  const withoutInvisible = boundedRaw.replace(INVISIBLE_FORMAT_RE, "");
  const nfkd = withoutInvisible.normalize("NFKD");
  const boundedNfkd =
    nfkd.length > PRE_POST_NFKD_MAX_CHARS ? nfkd.slice(0, PRE_POST_NFKD_MAX_CHARS) : nfkd;
  const folded = boundedNfkd.replace(COMBINING_DIACRITICS_RE, "");
  const stripped = folded.toLowerCase().replace(NON_ALNUM_RE, " ");
  const collapsed = stripped.replace(MULTI_SPACE_RE, " ").trim();
  if (collapsed.length === 0) {
    return "";
  }
  const tokenCapped = collapsed.split(" ").slice(0, MAX_ENTITY_TOKENS).join(" ");
  return tokenCapped.length > MAX_NORMALIZED_LENGTH
    ? tokenCapped.slice(0, MAX_NORMALIZED_LENGTH).trimEnd()
    : tokenCapped;
}

export function sortNormalizedTokens(normalized: string): string {
  if (normalized.length === 0) {
    return "";
  }
  const tokens = normalized.split(" ").filter((token) => token.length > 0);
  tokens.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return tokens.join(" ");
}

function computeCharMasks(text: string): { readonly maskLo: number; readonly maskHi: number } {
  let maskLo = 0;
  let maskHi = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      maskLo |= 1 << (code - 97);
    } else if (code >= 48 && code <= 57) {
      maskHi |= 1 << (code - 48);
    } else if (code === 32) {
      maskHi |= SPACE_HI_BIT;
    }
  }
  return { maskLo, maskHi };
}

export function prepareQuery(normalized: string): PreparedQuery {
  const countsLo = new Int32Array(26);
  const countsHi = new Int32Array(11);
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      countsLo[code - 97]! += 1;
    } else if (code >= 48 && code <= 57) {
      countsHi[code - 48]! += 1;
    } else if (code === 32) {
      countsHi[10]! += 1;
    }
  }

  const charsLo: CharBitCount[] = [];
  for (let bitIdx = 0; bitIdx < 26; bitIdx += 1) {
    const count = countsLo[bitIdx]!;
    if (count > 0) {
      charsLo.push({ bit: 1 << bitIdx, count });
    }
  }

  const charsHi: CharBitCount[] = [];
  for (let bitIdx = 0; bitIdx < 11; bitIdx += 1) {
    const count = countsHi[bitIdx]!;
    if (count > 0) {
      charsHi.push({ bit: 1 << bitIdx, count });
    }
  }

  return {
    normalized,
    sorted: sortNormalizedTokens(normalized),
    charsLo,
    charsHi,
  };
}

export function prepareCandidate(normalized: string): PreparedCandidate {
  const { maskLo, maskHi } = computeCharMasks(normalized);
  return {
    normalized,
    sorted: sortNormalizedTokens(normalized),
    maskLo,
    maskHi,
  };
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

  if (rightLen + 1 > levPrevBuf.length) {
    const nextSize = rightLen + 1;
    levPrevBuf = new Int32Array(nextSize);
    levCurrBuf = new Int32Array(nextSize);
  }

  let previousRow = levPrevBuf;
  let currentRow = levCurrBuf;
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
      let best = deletion < insertion ? deletion : insertion;
      if (substitution < best) {
        best = substitution;
      }
      currentRow[j] = best;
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

  if (leftLen > jwLeftBuf.length) {
    jwLeftBuf = new Uint8Array(leftLen);
  }
  if (rightLen > jwRightBuf.length) {
    jwRightBuf = new Uint8Array(rightLen);
  }
  jwLeftBuf.fill(0, 0, leftLen);
  jwRightBuf.fill(0, 0, rightLen);

  let matchCount = 0;
  for (let i = 0; i < leftLen; i += 1) {
    const start = i > matchWindow ? i - matchWindow : 0;
    const end = i + matchWindow + 1 < rightLen ? i + matchWindow + 1 : rightLen;
    const leftCode = left.charCodeAt(i);
    for (let j = start; j < end; j += 1) {
      if (jwRightBuf[j] === 0 && leftCode === right.charCodeAt(j)) {
        jwLeftBuf[i] = 1;
        jwRightBuf[j] = 1;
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
    if (jwLeftBuf[i] === 0) {
      continue;
    }
    while (rightCursor < rightLen && jwRightBuf[rightCursor] === 0) {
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

function commonPrefix4(left: string, right: string): number {
  const limit = Math.min(4, left.length, right.length);
  let prefix = 0;
  while (prefix < limit && left.charCodeAt(prefix) === right.charCodeAt(prefix)) {
    prefix += 1;
  }
  return prefix;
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

function boundedBlendedSimilarity(
  left: string,
  right: string,
  maxJaro: number,
  maxLev: number,
  floor: number
): number {
  const prefix = commonPrefix4(left, right);
  const maxJw = Math.min(1, maxJaro + prefix * 0.1 * (1 - maxJaro));
  if (JARO_WINKLER_WEIGHT * maxJw + LEVENSHTEIN_WEIGHT * maxLev < floor) {
    return 0;
  }
  const jw = jaroWinklerSimilarity(left, right);
  if (JARO_WINKLER_WEIGHT * jw + LEVENSHTEIN_WEIGHT * maxLev < floor) {
    return 0;
  }
  return JARO_WINKLER_WEIGHT * jw + LEVENSHTEIN_WEIGHT * levenshteinSimilarity(left, right);
}

export function scorePreparedEntityName(
  query: PreparedQuery,
  candidate: PreparedCandidate,
  minScore = 0
): NameSimilarityResult {
  const qNorm = query.normalized;
  const cNorm = candidate.normalized;
  const qLen = qNorm.length;
  const cLen = cNorm.length;

  if (qLen === 0 || cLen === 0) {
    return { exact: false, score: 0 };
  }
  if (qNorm === cNorm) {
    return { exact: true, score: 1 };
  }

  const effectiveMin = minScore > 0 ? Math.max(0, minScore - ROUNDING_EPSILON) : 0;
  const minLen = qLen < cLen ? qLen : cLen;
  const maxLen = qLen > cLen ? qLen : cLen;
  const lengthsAligned =
    query.sorted.length === qLen && candidate.sorted.length === cLen;

  if (effectiveMin > 0 && lengthsAligned) {
    const lengthRatio = minLen / maxLen;
    // Exact upper bound with max Jaro-Winkler prefix (4): 0.7*(0.8 + 0.2*r) + 0.3*r = 0.56 + 0.44*r.
    if (0.56 + 0.44 * lengthRatio < effectiveMin) {
      return { exact: false, score: 0 };
    }
  }

  let unmatched = 0;
  const maskLo = candidate.maskLo;
  for (let i = 0; i < query.charsLo.length; i += 1) {
    const item = query.charsLo[i]!;
    if ((maskLo & item.bit) === 0) {
      unmatched += item.count;
    }
  }
  const maskHi = candidate.maskHi;
  for (let i = 0; i < query.charsHi.length; i += 1) {
    const item = query.charsHi[i]!;
    if ((maskHi & item.bit) === 0) {
      unmatched += item.count;
    }
  }

  const maxMatches = Math.min(qLen - unmatched, cLen);
  if (maxMatches <= 0 && lengthsAligned) {
    return { exact: false, score: 0 };
  }

  const safeMatches = Math.max(0, maxMatches);
  const maxJaro =
    safeMatches > 0 ? (safeMatches / qLen + safeMatches / cLen + 1) / 3 : 0;
  const maxLev = safeMatches / maxLen;

  if (effectiveMin > 0 && lengthsAligned) {
    const maxJw4 = Math.min(1, maxJaro + 0.4 * (1 - maxJaro));
    if (JARO_WINKLER_WEIGHT * maxJw4 + LEVENSHTEIN_WEIGHT * maxLev < effectiveMin) {
      return { exact: false, score: 0 };
    }
  }

  const directScore =
    effectiveMin > 0
      ? boundedBlendedSimilarity(qNorm, cNorm, maxJaro, maxLev, effectiveMin)
      : blendedSimilarity(qNorm, cNorm);

  let sortedScore = 0;
  if (directScore < MAX_FUZZY_SCORE) {
    const sortedFloor = Math.max(directScore, effectiveMin);
    if (sortedFloor > 0 && lengthsAligned) {
      const sortedRawFloor = sortedFloor / TOKEN_SORTED_PENALTY;
      const rawSorted = boundedBlendedSimilarity(
        query.sorted,
        candidate.sorted,
        maxJaro,
        maxLev,
        sortedRawFloor
      );
      sortedScore = rawSorted * TOKEN_SORTED_PENALTY;
    } else {
      sortedScore = blendedSimilarity(query.sorted, candidate.sorted) * TOKEN_SORTED_PENALTY;
    }
  }

  const fuzzyScore = Math.min(MAX_FUZZY_SCORE, Math.max(directScore, sortedScore));
  return {
    exact: false,
    score: roundScore(fuzzyScore),
  };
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
