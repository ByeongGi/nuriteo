/**
 * Reads the static shapes tool configuration files take (JSON5, flat YAML, a JavaScript module
 * that exports an object literal) and matches the glob and ignore patterns they hold, without
 * evaluating any project code: the editor runs on the app's origin, where project code must not run.
 */

export interface ConfigRecord {
  readonly [key: string]: unknown;
}

/** Parses JSON with comments, trailing commas, single quotes and unquoted keys; undefined when it is not that. */
export function parseRelaxedJson(source: string): unknown {
  const parser = new RelaxedJsonParser(source);
  try {
    const value = parser.value();
    parser.skipTrivia();
    return parser.atEnd() ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The object a JavaScript config module exports, when it is a literal: `export default {…}`,
 * `module.exports = {…}`, or either naming a `const` that holds one. Spreads, calls and imports
 * make it undefined, since only running the module could tell its value.
 */
export function exportedObjectLiteral(source: string): ConfigRecord | undefined {
  const code = stripComments(source);
  const direct = /(?:export\s+default|module\.exports\s*=)\s*(?:\(\s*)?\{/u.exec(code);
  if (direct) return objectAt(code, direct.index + direct[0].length - 1);
  const named = /(?:export\s+default|module\.exports\s*=)\s*([A-Za-z_$][\w$]*)\s*(?:;|$)/mu.exec(code);
  if (!named?.[1]) return undefined;
  const declaration = new RegExp(String.raw`(?:const|let|var)\s+${named[1]}\s*(?::[^=]+)?=\s*\{`, "u").exec(code);
  if (!declaration) return undefined;
  return objectAt(code, declaration.index + declaration[0].length - 1);
}

/**
 * The object literals among the entries of an exported config array: `export default [ … ]`,
 * or the arguments of a helper such as `defineConfig([ … ])` or `tseslint.config( … )`. Entries
 * that are not literals (imported configs, spreads) are left out; undefined when nothing is exported.
 */
export function exportedConfigObjects(source: string): readonly ConfigRecord[] | undefined {
  const code = stripComments(source);
  const exported = /(?:export\s+default|module\.exports\s*=)\s*(?:[\w$.]+\s*(\())?\s*(\[)?/u.exec(code);
  if (!exported) return undefined;
  const single = exportedObjectLiteral(source);
  if (single !== undefined) return [single];
  const objects: ConfigRecord[] = [];
  const opener = exported[2] ?? exported[1];
  if (opener === undefined) return objects;
  const closer = opener === "[" ? "]" : ")";
  let depth = 0;
  for (let index = exported.index + exported[0].length; index < code.length; index += 1) {
    const character = code[index];
    if (depth === 0 && character === closer) break;
    if (depth === 0 && character === "{") {
      const end = matchingBrace(code, index);
      if (end === undefined) break;
      const value = parseRelaxedJson(code.slice(index, end + 1));
      if (isConfigRecord(value)) objects.push(value);
      index = end;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") index = skipString(code, index);
    else if (character === "[" || character === "(" || character === "{") depth += 1;
    else if (character === "]" || character === ")" || character === "}") depth -= 1;
  }
  return objects;
}

function skipString(code: string, start: number): number {
  const quote = code[start];
  for (let index = start + 1; index < code.length; index += 1) {
    if (code[index] === "\\") index += 1;
    else if (code[index] === quote) return index;
  }
  return code.length;
}

function objectAt(code: string, start: number): ConfigRecord | undefined {
  const end = matchingBrace(code, start);
  if (end === undefined) return undefined;
  const value = parseRelaxedJson(code.slice(start, end + 1));
  return isConfigRecord(value) ? value : undefined;
}

function matchingBrace(code: string, start: number): number | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let index = start; index < code.length; index += 1) {
    const character = code[index];
    if (quote !== undefined) {
      if (character === "\\") index += 1;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") quote = character;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

function stripComments(source: string): string {
  let result = "";
  let quote: string | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    const next = source[index + 1];
    if (quote !== undefined) {
      result += character;
      if (character === "\\" && next !== undefined) {
        result += next;
        index += 1;
      } else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      result += character;
    } else if (character === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      result += "\n";
    } else if (character === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 1;
      result += " ";
    } else result += character;
  }
  return result;
}

/**
 * Parses YAML made of top-level `key: scalar` lines and `key:` lines followed by `- scalar` items,
 * the shape Prettier's YAML configs take; undefined for anything nested deeper.
 */
export function parseFlatYaml(source: string): ConfigRecord | undefined {
  const record: Record<string, unknown> = {};
  let listKey: string | undefined;
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+#.*$/u, "").replace(/^#.*$/u, "");
    if (line.trim() === "" || line.trim() === "---") continue;
    const item = /^\s+-\s+(.+)$/u.exec(line);
    if (item?.[1] !== undefined && listKey !== undefined) {
      (record[listKey] as unknown[]).push(yamlScalar(item[1]));
      continue;
    }
    const entry = /^([A-Za-z_$][\w$-]*)\s*:\s*(.*)$/u.exec(line);
    if (!entry?.[1]) return undefined;
    const value = entry[2] ?? "";
    if (value === "") {
      listKey = entry[1];
      record[listKey] = [];
      continue;
    }
    listKey = undefined;
    record[entry[1]] = value.startsWith("[") || value.startsWith("{") ? parseRelaxedJson(value) : yamlScalar(value);
  }
  return record;
}

function yamlScalar(text: string): unknown {
  const value = text.trim();
  if (/^(?:true|yes|on)$/iu.test(value)) return true;
  if (/^(?:false|no|off)$/iu.test(value)) return false;
  if (/^(?:null|~)$/u.test(value)) return null;
  if (/^-?\d+(?:\.\d+)?$/u.test(value)) return Number(value);
  const quoted = /^(["'])(.*)\1$/u.exec(value);
  return quoted ? quoted[2] : value;
}

/**
 * Whether a project-relative path matches a glob: `*` and `?` stay within a segment, `**` crosses
 * segments, `{a,b}` alternates. A pattern without a slash matches the base name at any depth, as
 * Prettier's `overrides` and ESLint's `files` read them.
 */
export function matchesGlob(path: string, pattern: string): boolean {
  const normalized = pattern.replace(/^\.\//u, "");
  if (!normalized.includes("/")) return globRegExp(normalized).test(path.split("/").at(-1) ?? path);
  return globRegExp(normalized.replace(/^\//u, "")).test(path);
}

function globRegExp(pattern: string): RegExp {
  let source = "";
  let braceDepth = 0;
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        const slashAfter = pattern[index + 2] === "/";
        source += slashAfter ? "(?:.*/)?" : ".*";
        index += slashAfter ? 2 : 1;
      } else source += "[^/]*";
    } else if (character === "?") source += "[^/]";
    else if (character === "{") {
      braceDepth += 1;
      source += "(?:";
    } else if (character === "}" && braceDepth > 0) {
      braceDepth -= 1;
      source += ")";
    } else if (character === "," && braceDepth > 0) source += "|";
    else source += character.replace(/[.+^$()|[\]\\]/u, String.raw`\$&`);
  }
  return new RegExp(`^${source}$`, "u");
}

/**
 * Whether gitignore-style rules ignore a project-relative path: the last rule that matches the
 * path or one of its parent directories decides, `!` re-includes, a trailing `/` matches only
 * directories, and a rule with an inner or leading slash is anchored to the root.
 */
export function isIgnoredByRules(path: string, ignoreText: string): boolean {
  const segments = path.split("/");
  let ignored = false;
  for (const rawLine of ignoreText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    let pattern = negated ? line.slice(1) : line;
    const directoryOnly = pattern.endsWith("/");
    if (directoryOnly) pattern = pattern.slice(0, -1);
    const anchored = pattern.startsWith("/") || pattern.slice(0, -1).includes("/");
    pattern = pattern.replace(/^\//u, "");
    const expression = globRegExp(anchored ? pattern : `**/${pattern}`);
    // Every prefix of the path is a directory it sits in, except the path itself.
    const matches = segments.some((_, index) => {
      const isDirectory = index < segments.length - 1;
      if (directoryOnly && !isDirectory) return false;
      return expression.test(segments.slice(0, index + 1).join("/"));
    });
    if (matches) ignored = !negated;
  }
  return ignored;
}

/** The directories a path sits in, nearest first, ending with the project root (""). */
export function ancestorDirectories(path: string): readonly string[] {
  const parts = path.split("/").slice(0, -1);
  const directories: string[] = [];
  for (let length = parts.length; length >= 0; length -= 1) directories.push(parts.slice(0, length).join("/"));
  return directories;
}

export function joinPath(directory: string, name: string): string {
  return directory === "" ? name : `${directory}/${name}`;
}

export function isConfigRecord(value: unknown): value is ConfigRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class RelaxedJsonParser {
  #index = 0;
  readonly #source: string;

  constructor(source: string) {
    this.#source = source;
  }

  atEnd(): boolean {
    return this.#index >= this.#source.length;
  }

  skipTrivia(): void {
    for (;;) {
      const rest = this.#source.slice(this.#index);
      const trivia = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)/u.exec(rest);
      if (!trivia) return;
      this.#index += trivia[0].length;
    }
  }

  value(): unknown {
    this.skipTrivia();
    const character = this.#source[this.#index];
    if (character === "{") return this.#object();
    if (character === "[") return this.#array();
    if (character === '"' || character === "'") return this.#string();
    const literal = /^(?:-?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)|true|false|null)/u.exec(
      this.#source.slice(this.#index)
    );
    if (!literal) throw new SyntaxError(`unexpected input at ${this.#index}`);
    this.#index += literal[0].length;
    if (literal[0] === "true") return true;
    if (literal[0] === "false") return false;
    if (literal[0] === "null") return null;
    return Number(literal[0]);
  }

  #object(): ConfigRecord {
    const record: Record<string, unknown> = {};
    this.#index += 1;
    for (;;) {
      this.skipTrivia();
      if (this.#source[this.#index] === "}") {
        this.#index += 1;
        return record;
      }
      const key = this.#key();
      this.skipTrivia();
      this.#expect(":");
      record[key] = this.value();
      this.skipTrivia();
      if (this.#source[this.#index] === ",") this.#index += 1;
      else if (this.#source[this.#index] !== "}") throw new SyntaxError(`expected , or } at ${this.#index}`);
    }
  }

  #array(): unknown[] {
    const items: unknown[] = [];
    this.#index += 1;
    for (;;) {
      this.skipTrivia();
      if (this.#source[this.#index] === "]") {
        this.#index += 1;
        return items;
      }
      items.push(this.value());
      this.skipTrivia();
      if (this.#source[this.#index] === ",") this.#index += 1;
      else if (this.#source[this.#index] !== "]") throw new SyntaxError(`expected , or ] at ${this.#index}`);
    }
  }

  #key(): string {
    const character = this.#source[this.#index];
    if (character === '"' || character === "'") return this.#string();
    const identifier = /^[A-Za-z_$][\w$]*/u.exec(this.#source.slice(this.#index));
    if (!identifier) throw new SyntaxError(`expected a key at ${this.#index}`);
    this.#index += identifier[0].length;
    return identifier[0];
  }

  #string(): string {
    const quote = this.#source[this.#index];
    let result = "";
    this.#index += 1;
    while (this.#index < this.#source.length) {
      const character = this.#source[this.#index] ?? "";
      this.#index += 1;
      if (character === quote) return result;
      if (character !== "\\") {
        result += character;
        continue;
      }
      const escaped = this.#source[this.#index] ?? "";
      this.#index += 1;
      if (escaped === "u") {
        result += String.fromCharCode(Number.parseInt(this.#source.slice(this.#index, this.#index + 4), 16));
        this.#index += 4;
      } else result += ({ b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" } as Record<string, string>)[escaped] ?? escaped;
    }
    throw new SyntaxError("unterminated string");
  }

  #expect(character: string): void {
    if (this.#source[this.#index] !== character) throw new SyntaxError(`expected ${character} at ${this.#index}`);
    this.#index += 1;
  }
}
