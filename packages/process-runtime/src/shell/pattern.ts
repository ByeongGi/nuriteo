/**
 * POSIX pattern matching notation (XCU 2.13), as `fnmatch` reads it: `*`, `?`, bracket
 * expressions with `!` or `^`, ranges and `[:class:]`, and backslash quoting the next character.
 * The shell passes quoted characters backslash-escaped, so they match only themselves.
 */
export type GlobFlags = {
  /** `FNM_PATHNAME`: wildcards and brackets never match `/`. */
  readonly pathname?: boolean;
  /** `FNM_PERIOD`: a leading `.` must be matched by a literal `.`. */
  readonly period?: boolean;
  /** `FNM_CASEFOLD`, for `find -iname`: ASCII letters match either case. */
  readonly casefold?: boolean;
  /** Only `!` negates a bracket expression, as in dash; glibc's fnmatch also takes `^`. */
  readonly bangOnly?: boolean;
};

const CLASSES: Readonly<Record<string, string>> = {
  alpha: "a-zA-Z",
  digit: "0-9",
  alnum: "0-9a-zA-Z",
  upper: "A-Z",
  lower: "a-z",
  space: " \\t\\n\\r\\f\\v",
  blank: " \\t",
  punct: "!-\\/:-@\\[-`{-~",
  print: " -~",
  graph: "!-~",
  cntrl: "\\x00-\\x1f\\x7f",
  xdigit: "0-9A-Fa-f"
};

const REGEX_SPECIAL = /[\\^$.*+?()[\]{}|/-]/g;

function escapeRegex(char: string): string {
  return char.replace(REGEX_SPECIAL, "\\$&");
}

/** Whether `pattern` has an unquoted `*`, `?` or bracket expression: only then is it a pattern rather than a literal. */
export function hasMagic(pattern: string): boolean {
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at];
    if (char === "\\") at += 1;
    else if (char === "*" || char === "?" || (char === "[" && bracket(pattern, at, {}) !== undefined)) return true;
  }
  return false;
}

/** `text` with every pattern character quoted. */
export function globEscape(text: string): string {
  return text.replace(/[\\*?[\]]/g, "\\$&");
}

/** The pattern with its quoting removed, for a word that turned out not to be a pattern. */
export function globUnescape(pattern: string): string {
  return pattern.replace(/\\(.)/gs, "$1");
}

/** A bracket expression starting at `start` (the `[`): the regex class and where it ends, or undefined if unterminated. */
function bracket(
  pattern: string,
  start: number,
  flags: GlobFlags
): { readonly regex: string; readonly end: number } | undefined {
  let at = start + 1;
  let negate = false;
  if (pattern[at] === "!" || (pattern[at] === "^" && flags.bangOnly !== true)) {
    negate = true;
    at += 1;
  }
  let body = "";
  let first = true;
  for (; at < pattern.length; at += 1) {
    const char = pattern[at] as string;
    if (char === "]" && !first) {
      const exclude = flags.pathname === true ? "/" : "";
      if (body === "") return { regex: negate ? `[^${exclude === "" ? "" : "\\/"}]` : "(?!)", end: at };
      return {
        regex: negate
          ? `[^${body}${exclude === "" ? "" : "\\/"}]`
          : flags.pathname === true
            ? `(?!\\/)[${body}]`
            : `[${body}]`,
        end: at
      };
    }
    first = false;
    if (char === "[" && pattern[at + 1] === ":") {
      const close = pattern.indexOf(":]", at + 2);
      const name = close === -1 ? undefined : pattern.slice(at + 2, close);
      const cls = name === undefined ? undefined : CLASSES[name];
      if (cls !== undefined && close !== -1) {
        body += cls;
        at = close + 1;
        continue;
      }
    }
    if ((char === "[" && pattern[at + 1] === "=") || (char === "[" && pattern[at + 1] === ".")) {
      const kind = pattern[at + 1] as string;
      const close = pattern.indexOf(`${kind}]`, at + 2);
      if (close !== -1) {
        body += escapeRegex(pattern.slice(at + 2, close));
        at = close + 1;
        continue;
      }
    }
    let literal = char;
    if (char === "\\" && at + 1 < pattern.length) {
      at += 1;
      literal = pattern[at] as string;
    }
    if (pattern[at + 1] === "-" && pattern[at + 2] !== undefined && pattern[at + 2] !== "]") {
      let high = pattern[at + 2] as string;
      let skip = 2;
      if (high === "\\" && pattern[at + 3] !== undefined) {
        high = pattern[at + 3] as string;
        skip = 3;
      }
      if (high.charCodeAt(0) >= literal.charCodeAt(0)) body += `${escapeRegex(literal)}-${escapeRegex(high)}`;
      at += skip;
      continue;
    }
    body += escapeRegex(literal);
  }
  return undefined;
}

/** The regex source matching what `pattern` matches, anchored by the caller. */
export function globSource(pattern: string, flags: GlobFlags = {}): string {
  const any = flags.pathname === true ? "[^/]" : "[\\s\\S]";
  let source = "";
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at] as string;
    const atStart = at === 0 || (flags.pathname === true && pattern[at - 1] === "/");
    const guard = flags.period === true && atStart ? "(?!\\.)" : "";
    if (char === "*") {
      while (pattern[at + 1] === "*") at += 1;
      source += `${guard}${any}*`;
    } else if (char === "?") source += `${guard}${any}`;
    else if (char === "[") {
      const found = bracket(pattern, at, flags);
      if (found === undefined) source += "\\[";
      else {
        source += `${guard}${found.regex}`;
        at = found.end;
      }
    } else if (char === "\\") {
      at += 1;
      source += at < pattern.length ? escapeRegex(pattern[at] as string) : "\\\\";
    } else source += escapeRegex(char);
  }
  return source;
}

const cache = new Map<string, RegExp>();

/** A regex that matches exactly the strings `pattern` matches. */
export function compileGlob(pattern: string, flags: GlobFlags = {}): RegExp {
  const key = `${flags.pathname === true ? "p" : ""}${flags.period === true ? "." : ""}${flags.casefold === true ? "i" : ""}${flags.bangOnly === true ? "!" : ""}\0${pattern}`;
  let regex = cache.get(key);
  if (regex === undefined) {
    regex = new RegExp(`^(?:${globSource(pattern, flags)})$`, flags.casefold === true ? "i" : "");
    if (cache.size > 512) cache.clear();
    cache.set(key, regex);
  }
  return regex;
}

export function fnmatch(pattern: string, text: string, flags: GlobFlags = {}): boolean {
  return compileGlob(pattern, flags).test(text);
}
