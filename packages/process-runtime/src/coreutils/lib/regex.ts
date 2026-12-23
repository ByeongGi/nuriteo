/**
 * POSIX basic and extended regular expressions (XBD 9) with the GNU extensions people use,
 * translated to JavaScript RegExp source over byte strings (one char per byte, C locale). Nothing
 * in a pattern reaches the JS engine unexamined: every atom is parsed and re-emitted, so JS-only
 * syntax (`(?`, `\d`, lazy `+?`) means what POSIX says it means.
 *
 * Translation rules:
 * - Literals are emitted as `\xHH` (letters as themselves, or `[aA]` when folding case). Case
 *   folding is ASCII only and done here, never with the JS `i` flag, which would fold Latin-1.
 * - `.` is any byte, newline included (GNU sed's pattern space, grep -z).
 * - Bracket expressions become a 256-entry byte set: `]` first is literal, `\` is literal, ranges
 *   are byte ranges, `[:class:]` is the C locale's class, `[=c=]` and `[.c.]` name one byte. The set
 *   is emitted as a positive JS class (negation is complemented here).
 * - BRE: `\( \) \{ \} \| \+ \?` are operators, `( ) { } | + ?` literals. `*` is literal at the start
 *   of the RE, after `\(`, `\|` or an anchoring `^`. `^` anchors only at the start of the RE or after
 *   `\(` or `\|`, `$` only at the end or before `\)` or `\|`; elsewhere they are literal.
 * - ERE: `^ $` always anchor; a `{` that does not open a valid interval is literal; an unmatched
 *   `)` is literal; `* + ? {}` with nothing to repeat repeat the empty string (a warning).
 * - Repetitions stack as POSIX says (`a**`, `a+?` is `(a+)?`, never JS lazy), and an anchor may be
 *   repeated; both are wrapped in `(?:)` before the next operator applies.
 * - `\< \> \b \B \w \W \s \S \` \'` are GNU's; `\1`..`\9` back-references; any other escaped
 *   character is that character (`\d` is `d`). With `escapes` (sed), `\n \t \f \v \a \r`,
 *   `\dNNN \oNNN \xHH \cX` name bytes, inside brackets too.
 *
 * The one gap: POSIX picks the leftmost-longest match, JS the leftmost-first. `Matcher` closes it for
 * alternation at the top level (`a|ab` finds `ab`) by also trying each alternative alone at the
 * match's start and keeping the longest. Alternation nested in a group (`(a|ab)(c|bcd)`) keeps the
 * JS choice, as do subexpression bounds, which POSIX also makes leftmost-longest.
 */
export type RegexSyntax = {
  readonly extended: boolean;
  readonly icase?: boolean;
  /** GNU sed's escapes for bytes (`\n`, `\t`, `\x41`, ...), recognized in brackets as well. */
  readonly escapes?: boolean;
  /** grep's ERE: a `{` that opens no valid interval is literal rather than an error. */
  readonly literalBrace?: boolean;
};

/** A pattern the GNU matchers reject, with their message. */
export class RegexError extends Error {}

/** A parsed pattern: JS source per top-level alternative, and how many groups it numbers. */
export type Regex = {
  readonly alternatives: readonly string[];
  readonly groups: number;
  /** GNU grep's warnings (`* at start of expression`); the pattern still compiles. */
  readonly warnings: readonly string[];
};

const RE_DUP_MAX = 32_767;
const WORD = "[0-9A-Z_a-z]";
const NOT_WORD = "[^0-9A-Z_a-z]";

const CLASSES: Readonly<Record<string, (byte: number) => boolean>> = {
  alpha: (b) => (b >= 65 && b <= 90) || (b >= 97 && b <= 122),
  digit: (b) => b >= 48 && b <= 57,
  alnum: (b) => (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122),
  upper: (b) => b >= 65 && b <= 90,
  lower: (b) => b >= 97 && b <= 122,
  space: (b) => b === 32 || (b >= 9 && b <= 13),
  blank: (b) => b === 32 || b === 9,
  punct: (b) => (b >= 33 && b <= 47) || (b >= 58 && b <= 64) || (b >= 91 && b <= 96) || (b >= 123 && b <= 126),
  print: (b) => b >= 32 && b <= 126,
  graph: (b) => b >= 33 && b <= 126,
  cntrl: (b) => b < 32 || b === 127,
  xdigit: (b) => (b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102)
};

function hex(byte: number): string {
  return `\\x${byte.toString(16).padStart(2, "0")}`;
}

function isLetter(byte: number): boolean {
  return (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122);
}

function isAlnum(byte: number): boolean {
  return isLetter(byte) || (byte >= 48 && byte <= 57);
}

/** One byte as a JS atom. */
function literal(byte: number, icase: boolean): string {
  if (icase && isLetter(byte)) return `[${String.fromCharCode(byte & ~32)}${String.fromCharCode(byte | 32)}]`;
  return isAlnum(byte) ? String.fromCharCode(byte) : hex(byte);
}

/** A byte set as a JS atom: a positive class of ranges, `[^]` for every byte, `(?!)` for none. */
function setSource(set: Uint8Array): string {
  let body = "";
  let count = 0;
  for (let low = 0; low < 256; low += 1) {
    if (set[low] !== 1) continue;
    let high = low;
    while (high + 1 < 256 && set[high + 1] === 1) high += 1;
    count += high - low + 1;
    body += high === low ? hex(low) : high === low + 1 ? hex(low) + hex(high) : `${hex(low)}-${hex(high)}`;
    low = high;
  }
  if (count === 256) return "[^]";
  if (count === 0) return "(?!)";
  return `[${body}]`;
}

/** GNU sed's byte escapes after a backslash at `at` (the char after `\`): the byte and where it ends. */
function byteEscape(pattern: string, at: number): { readonly byte: number; readonly end: number } | undefined {
  const char = pattern[at];
  const simple: Readonly<Record<string, number>> = { n: 10, t: 9, f: 12, v: 11, a: 7, r: 13 };
  const named = char === undefined ? undefined : simple[char];
  if (named !== undefined) return { byte: named, end: at + 1 };
  const radix = char === "d" ? 10 : char === "o" ? 8 : char === "x" ? 16 : undefined;
  if (radix !== undefined) {
    const width = radix === 16 ? 2 : 3;
    const digits = /^[0-9A-Fa-f]*/.exec(pattern.slice(at + 1, at + 1 + width))?.[0] ?? "";
    let valid = "";
    for (const digit of digits) {
      if (Number.isNaN(parseInt(digit, radix))) break;
      valid += digit;
    }
    if (valid === "") return undefined;
    return { byte: parseInt(valid, radix) & 0xff, end: at + 1 + valid.length };
  }
  if (char === "c" && at + 1 < pattern.length) return { byte: (pattern.charCodeAt(at + 1) & ~32) ^ 64, end: at + 2 };
  return undefined;
}

/** A bracket expression from `start` (just after `[`): its atom and the index after `]`. */
function bracket(
  pattern: string,
  start: number,
  syntax: RegexSyntax
): { readonly source: string; readonly end: number } {
  const unmatched = () => new RegexError("Unmatched [, [^, [:, [., or [=");
  const set = new Uint8Array(256);
  let at = start;
  const negate = pattern[at] === "^";
  if (negate) at += 1;
  const opening = at;
  /** One collating element: a byte, or a class (returned as -1 after filling `set`). */
  const element = (): number => {
    const char = pattern[at];
    if (char === undefined) throw unmatched();
    if (char === "[" && (pattern[at + 1] === ":" || pattern[at + 1] === "=" || pattern[at + 1] === ".")) {
      const kind = pattern[at + 1] as string;
      const close = pattern.indexOf(`${kind}]`, at + 2);
      if (close === -1) throw unmatched();
      const name = pattern.slice(at + 2, close);
      at = close + 2;
      if (kind === ":") {
        const test = CLASSES[name];
        if (test === undefined) throw new RegexError("Invalid character class name");
        for (let byte = 0; byte < 256; byte += 1) if (test(byte)) set[byte] = 1;
        return -1;
      }
      if (name.length !== 1) throw new RegexError("Invalid collation character");
      return name.charCodeAt(0);
    }
    if (char === "\\" && syntax.escapes === true) {
      const escape = byteEscape(pattern, at + 1);
      if (escape !== undefined) {
        at = escape.end;
        return escape.byte;
      }
    }
    at += 1;
    return char.charCodeAt(0);
  };
  for (;;) {
    if (at >= pattern.length) throw unmatched();
    if (pattern[at] === "]" && at > opening) break;
    const low = element();
    if (low === -1) continue;
    if (pattern[at] === "-" && pattern[at + 1] !== "]" && at + 1 < pattern.length) {
      at += 1;
      const high = element();
      if (high === -1) throw new RegexError("Invalid range end");
      if (high < low) throw new RegexError("Invalid range end");
      for (let byte = low; byte <= high; byte += 1) set[byte] = 1;
      continue;
    }
    set[low] = 1;
  }
  const body = pattern.slice(opening, at);
  if (body.length >= 2 && body.startsWith(":") && body.endsWith(":") && !negate) {
    throw new RegexError("character class syntax is [[:space:]], not [:space:]");
  }
  if (syntax.icase === true) {
    for (let byte = 65; byte <= 90; byte += 1)
      if (set[byte] === 1 || set[byte + 32] === 1) set[byte] = set[byte + 32] = 1;
  }
  if (negate) for (let byte = 0; byte < 256; byte += 1) set[byte] = set[byte] === 1 ? 0 : 1;
  return { source: setSource(set), end: at + 1 };
}

type Piece = { source: string; /** Can take a repetition operator without wrapping. */ atom: boolean };

/** The parser's position and what it has numbered so far. */
class Parser {
  readonly pattern: string;
  readonly syntax: RegexSyntax;
  readonly icase: boolean;
  at = 0;
  groups = 0;
  /** Groups numbered by earlier patterns of the same list, which this one's numbers follow. */
  readonly base: number;
  readonly closed = new Set<number>();
  readonly warnings: string[] = [];

  constructor(pattern: string, syntax: RegexSyntax, base: number) {
    this.base = base;
    this.pattern = pattern;
    this.syntax = syntax;
    this.icase = syntax.icase === true;
  }

  /** Alternatives until the end of the pattern (depth 0) or the group's close. */
  alternatives(depth: number): string[] {
    const list: string[] = [this.sequence(depth)];
    while (this.atAlternation()) {
      this.at += this.syntax.extended ? 1 : 2;
      list.push(this.sequence(depth));
    }
    return list;
  }

  atAlternation(): boolean {
    const { pattern, at } = this;
    return this.syntax.extended ? pattern[at] === "|" : pattern[at] === "\\" && pattern[at + 1] === "|";
  }

  atGroupClose(depth: number): boolean {
    const { pattern, at } = this;
    if (depth === 0) return false;
    return this.syntax.extended ? pattern[at] === ")" : pattern[at] === "\\" && pattern[at + 1] === ")";
  }

  /** One alternative: pieces, each an atom and its repetitions. */
  sequence(depth: number): string {
    const pieces: Piece[] = [];
    /** At the start of the alternative or right after an anchoring `^`, where nothing can repeat. */
    let start = true;
    while (this.at < this.pattern.length && !this.atAlternation() && !this.atGroupClose(depth)) {
      if (start && !this.syntax.extended) {
        const { pattern, at } = this;
        const char = pattern[at];
        const op = char === "\\" ? pattern[at + 1] : char;
        if (char === "*" || (char === "\\" && (op === "{" || op === "+" || op === "?"))) {
          this.at += char === "*" ? 1 : 2;
          pieces.push({ source: hex((op as string).charCodeAt(0)), atom: true });
          start = false;
          continue;
        }
      }
      const repeat = this.repetition();
      if (repeat !== undefined) {
        const last = pieces.at(-1);
        if (start || last === undefined) {
          this.warnings.push(`${repeat.name} at start of expression`);
          continue;
        }
        last.source = `${last.atom ? last.source : `(?:${last.source})`}${repeat.quantifier}`;
        last.atom = false;
        continue;
      }
      const piece = this.atom(depth, start);
      start = piece.anchorStart;
      pieces.push({ source: piece.source, atom: piece.atom });
    }
    return pieces.map((piece) => piece.source).join("");
  }

  /** A repetition operator here: its JS quantifier and its name for warnings. Consumes it. */
  repetition(): { readonly quantifier: string; readonly name: string } | undefined {
    const { pattern, at } = this;
    const char = pattern[at];
    const extended = this.syntax.extended;
    if (char === "*") {
      this.at += 1;
      return { quantifier: "*", name: "*" };
    }
    const escaped = !extended && char === "\\";
    const op = escaped ? pattern[at + 1] : char;
    if (extended === !escaped && (op === "+" || op === "?")) {
      this.at += escaped ? 2 : 1;
      return { quantifier: op, name: op };
    }
    if (op !== "{" || extended === escaped) return undefined;
    const bodyStart = at + (extended ? 1 : 2);
    const shape = extended ? /^(\d*)(,(\d*))?\}/ : /^(\d*)(,(\d*))?\\\}/;
    const found = shape.exec(pattern.slice(bodyStart));
    if (found === null || (found[1] === "" && found[2] === undefined)) {
      if (extended && this.syntax.literalBrace === true) return undefined;
      const closes = pattern.indexOf(extended ? "}" : "\\}", bodyStart) !== -1;
      throw new RegexError(closes ? "Invalid content of \\{\\}" : "Unmatched \\{");
    }
    const low = found[1] === "" ? 0 : Number(found[1]);
    const high = found[2] === undefined ? low : found[3] === "" ? undefined : Number(found[3]);
    if (low > RE_DUP_MAX || (high !== undefined && high > RE_DUP_MAX))
      throw new RegexError("Regular expression too big");
    if (high !== undefined && high < low) throw new RegexError("Invalid content of \\{\\}");
    this.at = bodyStart + found[0].length;
    return { quantifier: `{${low},${high ?? ""}}`, name: "{...}" };
  }

  /** One atom. `anchorStart` says whether a BRE `*` after it would still be at the start. */
  atom(
    depth: number,
    start: boolean
  ): { readonly source: string; readonly atom: boolean; readonly anchorStart: boolean } {
    const { pattern, syntax, icase } = this;
    const extended = syntax.extended;
    const char = pattern[this.at] as string;
    const code = char.charCodeAt(0);
    const plain = (source: string) => ({ source, atom: true, anchorStart: false });
    if (char === "[") {
      const found = bracket(pattern, this.at + 1, syntax);
      this.at = found.end;
      return plain(found.source);
    }
    if (char === ".") {
      this.at += 1;
      return plain("[^]");
    }
    if (char === "^") {
      this.at += 1;
      if (extended || start) return { source: "^", atom: false, anchorStart: true };
      return plain(hex(code));
    }
    if (char === "$") {
      this.at += 1;
      const last = this.at === pattern.length || this.atAlternation() || this.atGroupClose(depth);
      if (extended || last) return { source: "$", atom: false, anchorStart: false };
      return plain(hex(code));
    }
    if (extended && char === "(") return this.group(depth, 1);
    if (extended && (char === "{" || char === ")")) {
      this.at += 1;
      return plain(hex(code));
    }
    if (char !== "\\") {
      this.at += 1;
      return plain(literal(code, icase));
    }
    const next = pattern[this.at + 1];
    if (next === undefined) throw new RegexError("Trailing backslash");
    if (!extended && next === "(") return this.group(depth, 2);
    if (!extended && next === ")") throw new RegexError("Unmatched ) or \\)");
    if (!extended && next === "{") throw new RegexError("Invalid preceding regular expression");
    if (next >= "1" && next <= "9") {
      const group = Number(next);
      if (!this.closed.has(group)) throw new RegexError("Invalid back reference");
      this.at += 2;
      return plain(`(?:\\${this.base + group})`);
    }
    if (syntax.escapes === true) {
      const escape = byteEscape(pattern, this.at + 1);
      if (escape !== undefined) {
        this.at = escape.end;
        return plain(literal(escape.byte, icase));
      }
    }
    this.at += 2;
    const assertion: Readonly<Record<string, string>> = {
      "<": `\\b(?=${WORD})`,
      ">": `\\b(?<=${WORD})`,
      b: "\\b",
      B: "\\B",
      "`": "(?<![^])",
      "'": "(?![^])"
    };
    const found = assertion[next];
    if (found !== undefined) return { source: found, atom: false, anchorStart: false };
    const classes: Readonly<Record<string, string>> = { w: WORD, W: NOT_WORD, s: "[\\t-\\r ]", S: "[^\\t-\\r ]" };
    const cls = classes[next];
    if (cls !== undefined) return plain(cls);
    return plain(literal(next.charCodeAt(0), icase));
  }

  group(
    depth: number,
    width: number
  ): { readonly source: string; readonly atom: boolean; readonly anchorStart: boolean } {
    this.at += width;
    this.groups += 1;
    const number = this.groups;
    const inner = this.alternatives(depth + 1);
    if (!this.atGroupClose(depth + 1)) throw new RegexError("Unmatched ( or \\(");
    this.at += width;
    this.closed.add(number);
    return { source: `(${inner.join("|")})`, atom: true, anchorStart: false };
  }
}

/** Parses `pattern` (a byte string) as `syntax` says. Throws `RegexError` with GNU's message. */
export function parseRegex(pattern: string, syntax: RegexSyntax): Regex {
  return parseRegexes([pattern], syntax);
}

/** Patterns that match where any of them does (grep's `-e` list): their alternatives side by side, groups numbered on. */
export function parseRegexes(patterns: readonly string[], syntax: RegexSyntax): Regex {
  const alternatives: string[] = [];
  const warnings: string[] = [];
  let groups = 0;
  for (const pattern of patterns) {
    const parser = new Parser(pattern, syntax, groups);
    alternatives.push(...parser.alternatives(0));
    warnings.push(...parser.warnings);
    groups += parser.groups;
  }
  return { alternatives, groups, warnings };
}

export type Match = {
  readonly start: number;
  readonly end: number;
  /** The text of each group, `undefined` where it did not take part. */
  readonly groups: readonly (string | undefined)[];
};

/** How a matcher frames the alternatives: as written, as a whole word, or as the whole subject. */
export type Frame = "none" | "word" | "line";

function framed(alternatives: readonly string[], frame: Frame): string {
  const body = alternatives.join("|");
  if (frame === "line") return `^(?:${body})$`;
  if (frame === "word") return `(?<!${WORD})(?:${body})(?!${WORD})`;
  return body;
}

/** Searches with a compiled pattern; `longest` applies the top-level leftmost-longest rule. */
export class Matcher {
  readonly regex: Regex;
  readonly #search: RegExp;
  /** One sticky regex per top-level alternative, the others disabled so group numbers hold. */
  #alone: readonly RegExp[] | undefined;
  readonly #frame: Frame;
  readonly #flags: string;

  /** `multiline` makes `^` and `$` match at newlines too (sed's `M`); `\`` and `\'` stay buffer anchors. */
  constructor(regex: Regex, frame: Frame = "none", multiline = false) {
    this.regex = regex;
    const flags = multiline ? "m" : "";
    this.#search = new RegExp(framed(regex.alternatives, frame), `g${flags}`);
    this.#frame = frame;
    this.#flags = flags;
  }

  get #alternativesAlone(): readonly RegExp[] {
    const { alternatives } = this.regex;
    this.#alone ??=
      alternatives.length < 2
        ? []
        : alternatives.map(
            (_, index) =>
              new RegExp(
                framed(
                  alternatives.map((source, other) => (other === index ? source : `(?!)${source}`)),
                  this.#frame
                ),
                `y${this.#flags}`
              )
          );
    return this.#alone;
  }

  test(subject: string): boolean {
    this.#search.lastIndex = 0;
    return this.#search.test(subject);
  }

  /** The first match at or after `from`, the longest of the top-level alternatives at its start when `longest`. */
  exec(subject: string, from = 0, longest = true): Match | undefined {
    const search = this.#search;
    search.lastIndex = from;
    let found = search.exec(subject);
    if (found === null) return undefined;
    const start = found.index;
    if (longest) {
      for (const alone of this.#alternativesAlone) {
        alone.lastIndex = start;
        const other = alone.exec(subject);
        if (other !== null && other[0].length > found[0].length) found = other;
      }
    }
    return { start, end: start + found[0].length, groups: found.slice(1) };
  }
}
