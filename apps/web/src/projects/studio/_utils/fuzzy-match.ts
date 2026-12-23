export interface FuzzyMatch {
  /** Indexes of the matched characters in the candidate, ascending. */
  readonly positions: readonly number[];
  readonly score: number;
}

export interface RankedMatch<T> extends FuzzyMatch {
  readonly item: T;
}

const SCORE_MATCH = 16;
const BONUS_CONSECUTIVE = 12;
const BONUS_BOUNDARY = 10;
const BONUS_FIRST_CHARACTER = 8;
const BONUS_BASENAME = 24;
const PENALTY_GAP = 1;
const SEPARATORS = new Set(["/", "\\", ".", "-", "_", " ", ":"]);

function isBoundary(candidate: string, index: number): boolean {
  if (index === 0) return true;
  const previous = candidate[index - 1] ?? "";
  const current = candidate[index] ?? "";
  if (SEPARATORS.has(previous)) return true;
  // camelCase: "fileTree" has a boundary at "T".
  return previous === previous.toLowerCase() && current !== current.toLowerCase();
}

/**
 * Matches `query` as a subsequence of `candidate`, case-insensitively, ignoring spaces in the query.
 * Each try starts at the first occurrence or a word boundary, runs forward to a full match and is
 * tightened backwards from its end (as fzf v1 does); the best-scoring try wins, so "app" in
 * "a/p/App.tsx" prefers the contiguous "App". Higher scores are better; undefined means no match.
 */
export function fuzzyMatch(query: string, candidate: string): FuzzyMatch | undefined {
  const needle = query.replace(/\s+/gu, "").toLowerCase();
  if (needle.length === 0) return { positions: [], score: 0 };
  const haystack = candidate.toLowerCase();
  let best: FuzzyMatch | undefined;
  for (
    let start = haystack.indexOf(needle[0] ?? "");
    start >= 0;
    start = haystack.indexOf(needle[0] ?? "", start + 1)
  ) {
    if (best !== undefined && !isBoundary(candidate, start)) continue;
    const positions = matchFrom(needle, haystack, start);
    if (positions === undefined) break;
    const score = scorePositions(candidate, positions);
    if (best === undefined || score > best.score) best = { positions, score };
  }
  return best;
}

function matchFrom(needle: string, haystack: string, start: number): number[] | undefined {
  let queryIndex = 0;
  let end = -1;
  for (let index = start; index < haystack.length; index += 1) {
    if (haystack[index] !== needle[queryIndex]) continue;
    queryIndex += 1;
    if (queryIndex === needle.length) {
      end = index;
      break;
    }
  }
  if (end < 0) return undefined;
  const positions = new Array<number>(needle.length);
  queryIndex = needle.length - 1;
  for (let index = end; index >= start && queryIndex >= 0; index -= 1) {
    if (haystack[index] !== needle[queryIndex]) continue;
    positions[queryIndex] = index;
    queryIndex -= 1;
  }
  return positions;
}

function scorePositions(candidate: string, positions: readonly number[]): number {
  let score = 0;
  let previous = -2;
  for (const position of positions) {
    score += SCORE_MATCH;
    if (position === previous + 1) score += BONUS_CONSECUTIVE;
    else if (previous >= 0) score -= PENALTY_GAP * Math.min(position - previous - 1, 8);
    if (isBoundary(candidate, position)) score += BONUS_BOUNDARY;
    previous = position;
  }
  if (positions[0] === 0) score += BONUS_FIRST_CHARACTER;
  // Shorter candidates win ties: "App.tsx" before "AppLayout.tsx".
  return score - candidate.length / 100;
}

/**
 * Matches a file path, preferring a match inside the file name: "btn" finds "src/Button.tsx"
 * before "src/b/t/n.ts". Positions index into the whole path.
 */
export function fuzzyMatchPath(query: string, path: string): FuzzyMatch | undefined {
  const whole = fuzzyMatch(query, path);
  if (whole === undefined) return undefined;
  const nameStart = path.lastIndexOf("/") + 1;
  if (nameStart === 0) return { positions: whole.positions, score: whole.score + BONUS_BASENAME };
  const name = fuzzyMatch(query, path.slice(nameStart));
  if (name === undefined || name.score + BONUS_BASENAME <= whole.score) return whole;
  return { positions: name.positions.map((position) => position + nameStart), score: name.score + BONUS_BASENAME };
}

/** Ranks `items` by `match`, best first; ties keep the input order. An empty query keeps every match in order. */
export function rankFuzzy<T>(
  query: string,
  items: readonly T[],
  match: (query: string, item: T) => FuzzyMatch | undefined,
  limit?: number
): readonly RankedMatch<T>[] {
  const ranked: (RankedMatch<T> & { readonly order: number })[] = [];
  for (const [order, item] of items.entries()) {
    const result = match(query, item);
    if (result !== undefined) ranked.push({ ...result, item, order });
  }
  if (query.trim().length > 0) ranked.sort((left, right) => right.score - left.score || left.order - right.order);
  return (limit === undefined ? ranked : ranked.slice(0, limit)).map(({ item, positions, score }) => ({
    item,
    positions,
    score
  }));
}
