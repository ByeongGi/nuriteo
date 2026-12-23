/**
 * The subset of npm semver ranges the substitution table uses: `*`, `x`, exact versions,
 * `^`, `~`, comparators (`>=`, `>`, `<=`, `<`, `=`), x-ranges (`1.x`, `1`), space-joined
 * intersections and `||` unions. Prerelease versions satisfy a range only through an exact
 * match. Anything else is rejected at table parse time.
 */

type Version = readonly [major: number, minor: number, patch: number];
type Comparator = { readonly op: "<" | "<=" | ">" | ">=" | "="; readonly version: Version };
export type Range = readonly (readonly Comparator[])[];

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const PARTIAL = /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/;

export function parseVersion(text: string): { readonly version: Version; readonly prerelease: boolean } | null {
  const match = VERSION.exec(text.trim());
  if (match === null) return null;
  return { version: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] !== undefined };
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function wildcard(part: string | undefined): boolean {
  return part === undefined || part === "x" || part === "X" || part === "*";
}

/** Expands one term (`^1.2.3`, `>=4`, `1.x`) into comparators, or null if it is not in the subset. */
function term(text: string): Comparator[] | null {
  const operator = /^(\^|~|>=|<=|>|<|=)?\s*(.*)$/.exec(text);
  const op = operator?.[1] ?? "";
  const match = PARTIAL.exec(operator?.[2] ?? "");
  if (match === null) return null;
  const [major, minor, patch] = [match[1], match[2], match[3]];
  if (wildcard(major)) return op === "" || op === "=" || op === ">=" ? [] : null;
  const M = Number(major);
  const m = wildcard(minor) ? 0 : Number(minor);
  const p = wildcard(patch) ? 0 : Number(patch);
  const low: Version = [M, m, p];
  const nextMajor: Version = [M + 1, 0, 0];
  const nextMinor: Version = [M, m + 1, 0];
  const upper: Version = wildcard(minor) ? nextMajor : wildcard(patch) ? nextMinor : [M, m, p + 1];
  switch (op) {
    case "":
    case "=":
      return wildcard(minor) || wildcard(patch)
        ? [
            { op: ">=", version: low },
            { op: "<", version: upper }
          ]
        : [{ op: "=", version: low }];
    case "^": {
      const ceiling: Version =
        M > 0 || wildcard(minor) ? nextMajor : m > 0 || wildcard(patch) ? nextMinor : [M, m, p + 1];
      return [
        { op: ">=", version: low },
        { op: "<", version: ceiling }
      ];
    }
    case "~":
      return [
        { op: ">=", version: low },
        { op: "<", version: wildcard(minor) ? nextMajor : nextMinor }
      ];
    case ">=":
      return [{ op: ">=", version: low }];
    case ">":
      return [
        {
          op: wildcard(minor) || wildcard(patch) ? ">=" : ">",
          version: wildcard(minor) || wildcard(patch) ? upper : low
        }
      ];
    case "<":
      return [{ op: "<", version: low }];
    case "<=":
      return [wildcard(minor) || wildcard(patch) ? { op: "<", version: upper } : { op: "<=", version: low }];
    default:
      return null;
  }
}

export function parseRange(text: string): Range | null {
  const alternatives: Comparator[][] = [];
  for (const alternative of text.split("||")) {
    const comparators: Comparator[] = [];
    for (const part of alternative
      .trim()
      .replace(/(\^|~|>=|<=|>|<|=)\s+/g, "$1")
      .split(/\s+/)) {
      if (part === "") continue;
      const expanded = term(part);
      if (expanded === null) return null;
      comparators.push(...expanded);
    }
    alternatives.push(comparators);
  }
  return alternatives;
}

function holds(comparator: Comparator, version: Version): boolean {
  const order = compare(version, comparator.version);
  switch (comparator.op) {
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "=":
      return order === 0;
  }
}

export function satisfies(versionText: string, range: Range): boolean {
  const parsed = parseVersion(versionText);
  if (parsed === null) return false;
  return range.some((comparators) => {
    if (
      parsed.prerelease &&
      !comparators.some((comparator) => comparator.op === "=" && compare(comparator.version, parsed.version) === 0)
    )
      return false;
    return comparators.every((comparator) => holds(comparator, parsed.version));
  });
}
