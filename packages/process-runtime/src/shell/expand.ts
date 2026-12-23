/**
 * Word expansion in POSIX order (XCU 2.6): tilde, parameter, command substitution and arithmetic
 * (left to right), then field splitting, pathname expansion and quote removal.
 *
 * Every expansion first becomes segments that remember two facts about their text: whether it
 * was quoted (so it is literal to pathname expansion) and whether it came from an unquoted
 * expansion (so IFS splits it). Splitting and globbing then work on segments, never on strings.
 */
import { ArithError, evaluateArith } from "./arith.ts";
import type { List, ParamOp, Word, WordPart } from "./ast.ts";
import { fnmatch, globEscape, globUnescape, hasMagic } from "./pattern.ts";

type Segment =
  | { readonly text: string; readonly quoted: boolean; readonly split: boolean }
  | { readonly fieldBreak: true };

/** One field before pathname expansion: its literal text, the same as a pattern, and whether it has a live `*?[`. */
type Field = { text: string; pattern: string; magic: boolean };

export interface ExpandHost {
  readonly bash: boolean;
  readonly nounset: boolean;
  readonly noglob: boolean;
  /** A variable, positional or special parameter; undefined when unset. `@` and `*` are not asked. */
  parameter(name: string): string | undefined;
  positional(): readonly string[];
  setVariable(name: string, value: string): void;
  home(user: string): string | undefined;
  substitute(body: List): Promise<string>;
  glob(pattern: string): string[];
  /** An expansion error: fatal in a non-interactive shell. */
  fail(message: string): never;
}

const DEFAULT_IFS = " \t\n";

export class Expander {
  readonly #host: ExpandHost;

  constructor(host: ExpandHost) {
    this.#host = host;
  }

  get #flags(): { readonly bangOnly: boolean } {
    return { bangOnly: !this.#host.bash };
  }

  /** A command's words to fields, with splitting and pathname expansion. */
  async fields(words: readonly Word[]): Promise<string[]> {
    const out: string[] = [];
    for (const word of words) {
      for (const expanded of this.#host.bash ? braceExpand(word) : [word]) {
        for (const field of this.#split(await this.#segments(expanded, false))) {
          if (field.magic && !this.#host.noglob) {
            const matches = this.#host.glob(field.pattern);
            if (matches.length > 0) {
              out.push(...matches);
              continue;
            }
          }
          out.push(field.text);
        }
      }
    }
    return out;
  }

  /** One string, unsplit and unglobbed: assignment values, redirection targets, case words. */
  async string(word: Word): Promise<string> {
    let text = "";
    for (const segment of await this.#segments(word, false)) {
      if ("fieldBreak" in segment) text += " ";
      else text += segment.text;
    }
    return text;
  }

  /** A pattern: quoted characters escaped so they match only themselves. */
  async pattern(word: Word): Promise<string> {
    let pattern = "";
    for (const segment of await this.#segments(word, false)) {
      if ("fieldBreak" in segment) pattern += " ";
      else pattern += segment.quoted ? globEscape(segment.text) : segment.text;
    }
    return pattern;
  }

  /** Here-document bodies and arithmetic: expansions only, everything quoted. */
  async quoted(word: Word): Promise<string> {
    let text = "";
    for (const segment of await this.#segments(word, true)) text += "fieldBreak" in segment ? " " : segment.text;
    return text;
  }

  // ---- segments ----

  async #segments(parts: readonly WordPart[], quoted: boolean): Promise<Segment[]> {
    const out: Segment[] = [];
    for (const part of parts) {
      switch (part.kind) {
        case "text":
          out.push({ text: part.text, quoted: quoted || part.quoted, split: false });
          break;
        case "dquote": {
          const inner = await this.#segments(part.parts, true);
          // An empty "" still makes a field; a "$@" with no parameters does not.
          const onlyAt =
            part.parts.length > 0 &&
            part.parts.every((inside) => inside.kind === "param" && inside.name === "@" && inside.op === undefined);
          if (inner.length === 0 && !onlyAt) out.push({ text: "", quoted: true, split: false });
          else out.push(...inner);
          break;
        }
        case "tilde": {
          const home = this.#host.home(part.user);
          out.push({ text: home ?? `~${part.user}`, quoted: true, split: false });
          break;
        }
        case "length": {
          const value =
            part.name === "@" || part.name === "*"
              ? String(this.#host.positional().length)
              : this.#value(part.name, true);
          out.push({ text: String([...(value ?? "")].length), quoted, split: !quoted });
          break;
        }
        case "param":
          out.push(...(await this.#param(part, quoted)));
          break;
        case "command": {
          const text = (await this.#host.substitute(part.body)).replace(/\n+$/, "");
          out.push({ text, quoted, split: !quoted });
          break;
        }
        case "arith": {
          const source = await this.quoted(part.expr);
          let value: bigint;
          try {
            value = evaluateArith(
              source,
              { get: (name) => this.#host.parameter(name), set: (name, text) => this.#host.setVariable(name, text) },
              this.#host.bash
            );
          } catch (error) {
            if (error instanceof ArithError) this.#host.fail(`arithmetic expression: ${error.message}`);
            throw error;
          }
          out.push({ text: String(value), quoted, split: !quoted });
          break;
        }
      }
    }
    return out;
  }

  /** A parameter's value; `nounset` fails on an unset one unless `tolerate`. */
  #value(name: string, strict: boolean): string | undefined {
    const value = this.#host.parameter(name);
    if (value === undefined && strict && this.#host.nounset && name !== "@" && name !== "*")
      this.#host.fail(`${name}: parameter not set`);
    return value;
  }

  /** `$@`/`$*` as segments: each parameter its own field where the context calls for it. */
  #positional(name: "@" | "*", quoted: boolean): Segment[] {
    const params = this.#host.positional();
    if (quoted && name === "*") {
      const ifs = this.#host.parameter("IFS");
      const separator = ifs === undefined ? " " : ifs.slice(0, 1);
      return [{ text: params.join(separator), quoted: true, split: false }];
    }
    const out: Segment[] = [];
    params.forEach((param, index) => {
      if (index > 0) out.push({ fieldBreak: true });
      out.push({ text: param, quoted, split: !quoted });
    });
    return out;
  }

  async #param(part: Extract<WordPart, { kind: "param" }>, quoted: boolean): Promise<Segment[]> {
    const { name, op } = part;
    const list = name === "@" || name === "*";
    const plain = (text: string): Segment[] => [{ text, quoted, split: !quoted }];
    if (op === undefined) {
      if (list) return this.#positional(name, quoted);
      return plain(this.#value(name, true) ?? "");
    }
    const value = list
      ? this.#host.positional().length === 0
        ? undefined
        : this.#host.positional().join(" ")
      : this.#host.parameter(name);
    const colon = op.startsWith(":") && op !== "substring";
    const unset = value === undefined || (colon && value === "");
    const arg = part.arg ?? [];
    const current = (): Segment[] => (list ? this.#positional(name, quoted) : plain(value ?? ""));
    // Unquoted, the word's own literal text is split like the expansion it stands in for.
    const word = async (): Promise<Segment[]> =>
      (await this.#segments(arg, quoted)).map((segment) =>
        "fieldBreak" in segment || segment.quoted || quoted ? segment : { ...segment, split: true }
      );
    switch (op) {
      case "-":
      case ":-":
        return unset ? word() : current();
      case "+":
      case ":+":
        return unset ? [] : word();
      case "=":
      case ":=": {
        if (!unset) return current();
        if (list || /^\d/.test(name) || !/^[A-Za-z_]/.test(name)) this.#host.fail(`${name}: bad variable name`);
        const text = await this.string(arg);
        this.#host.setVariable(name, text);
        return plain(text);
      }
      case "?":
      case ":?": {
        if (!unset) return current();
        const message = await this.string(arg);
        return this.#host.fail(`${name}: ${message === "" ? "parameter not set" : message}`);
      }
      default:
        break;
    }
    if (value === undefined && this.#host.nounset && !list) this.#host.fail(`${name}: parameter not set`);
    const text = value ?? "";
    return plain(await this.#operate(op, text, part));
  }

  /** The pattern and case operators on a value. */
  async #operate(op: ParamOp, text: string, part: Extract<WordPart, { kind: "param" }>): Promise<string> {
    const arg = part.arg ?? [];
    switch (op) {
      case "#":
      case "##": {
        const pattern = await this.pattern(arg);
        const lengths = Array.from({ length: text.length + 1 }, (_, index) => index);
        for (const length of op === "#" ? lengths : lengths.reverse())
          if (fnmatch(pattern, text.slice(0, length), this.#flags)) return text.slice(length);
        return text;
      }
      case "%":
      case "%%": {
        const pattern = await this.pattern(arg);
        const starts = Array.from({ length: text.length + 1 }, (_, index) => index);
        for (const start of op === "%" ? starts.reverse() : starts)
          if (fnmatch(pattern, text.slice(start), this.#flags)) return text.slice(0, start);
        return text;
      }
      case "/":
      case "//":
      case "/#":
      case "/%":
        return this.#replace(op, text, await this.pattern(arg), await this.string(part.replacement ?? []));
      case "^^":
        return text.toUpperCase();
      case ",,":
        return text.toLowerCase();
      case "^":
        return text.slice(0, 1).toUpperCase() + text.slice(1);
      case ",":
        return text.slice(0, 1).toLowerCase() + text.slice(1);
      case "substring": {
        const vars = {
          get: (name: string) => this.#host.parameter(name),
          set: (name: string, value: string) => this.#host.setVariable(name, value)
        };
        let offset = Number(evaluateArith(await this.string(arg), vars, true));
        if (offset < 0) offset = Math.max(0, text.length + offset);
        if (part.replacement === undefined) return text.slice(offset);
        let length = Number(evaluateArith(await this.string(part.replacement), vars, true));
        if (length < 0) length = Math.max(0, text.length + length - offset);
        return text.slice(offset, offset + length);
      }
      default:
        return text;
    }
  }

  #replace(op: "/" | "//" | "/#" | "/%", text: string, pattern: string, replacement: string): string {
    if (pattern === "") return text;
    let out = "";
    for (let start = 0; start <= text.length;) {
      if (op === "/%" && start > 0) break;
      let matched = -1;
      for (let end = text.length; end >= start; end -= 1) {
        if (op === "/%" && end !== text.length) break;
        if (fnmatch(pattern, text.slice(start, end), this.#flags)) {
          matched = end;
          break;
        }
      }
      if (op === "/%" && matched === -1) {
        for (let from = 0; from <= text.length; from += 1)
          if (fnmatch(pattern, text.slice(from), this.#flags)) return text.slice(0, from) + replacement;
        return text;
      }
      if (matched === -1 || matched === start) {
        if (op === "/#") return text;
        out += text[start] ?? "";
        start += 1;
        continue;
      }
      out += replacement;
      if (op !== "//") return out + text.slice(matched);
      start = matched;
    }
    return out;
  }

  // ---- field splitting ----

  #split(segments: readonly Segment[]): Field[] {
    const ifs = this.#host.parameter("IFS") ?? DEFAULT_IFS;
    const whitespace = [...ifs].filter((char) => DEFAULT_IFS.includes(char)).join("");
    const fields: Field[] = [];
    let field: Field = { text: "", pattern: "", magic: false };
    let started = false;
    let afterWhitespace = false;
    const emit = (): void => {
      fields.push(field);
      field = { text: "", pattern: "", magic: false };
      started = false;
    };
    const append = (text: string, live: boolean): void => {
      field.text += text;
      field.pattern += live ? text : globEscape(text);
      if (live && hasMagic(text)) field.magic = true;
      started = true;
      afterWhitespace = false;
    };
    for (const segment of segments) {
      if ("fieldBreak" in segment) {
        if (started) emit();
        continue;
      }
      if (segment.quoted) {
        append(segment.text, false);
        continue;
      }
      if (!segment.split || ifs === "") {
        if (segment.text !== "" || !segment.split) append(segment.text, true);
        continue;
      }
      let run = "";
      for (const char of segment.text) {
        if (!ifs.includes(char)) {
          run += char;
          continue;
        }
        if (run !== "") {
          append(run, true);
          run = "";
        }
        if (whitespace.includes(char)) {
          if (started) {
            emit();
            afterWhitespace = true;
          }
          continue;
        }
        if (started || !afterWhitespace) emit();
        afterWhitespace = false;
      }
      if (run !== "") append(run, true);
    }
    if (started) emit();
    return fields;
  }
}

/** Removes quoting from a pattern-escaped string. */
export function unescapePattern(pattern: string): string {
  return globUnescape(pattern);
}

/** bash brace expansion `{a,b}` and `{1..3}` over a word's unquoted text. */
function braceExpand(word: Word): Word[] {
  for (let index = 0; index < word.length; index += 1) {
    const part = word[index] as WordPart;
    if (part.kind !== "text" || part.quoted) continue;
    const open = part.text.indexOf("{");
    if (open === -1) continue;
    let depth = 0;
    let close = -1;
    const commas: number[] = [];
    for (let at = open; at < part.text.length; at += 1) {
      const char = part.text[at];
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          close = at;
          break;
        }
      } else if (char === "," && depth === 1) commas.push(at);
    }
    if (close === -1) continue;
    const inner = part.text.slice(open + 1, close);
    let alternatives: string[];
    const range = /^(-?\d+)\.\.(-?\d+)$/.exec(inner) ?? /^([a-zA-Z])\.\.([a-zA-Z])$/.exec(inner);
    if (commas.length > 0) {
      alternatives = [];
      let from = open + 1;
      for (const comma of [...commas, close]) {
        alternatives.push(part.text.slice(from, comma));
        from = comma + 1;
      }
    } else if (range !== null) {
      const [, a = "", b = ""] = range;
      const numeric = /\d/.test(a);
      const start = numeric ? Number(a) : a.charCodeAt(0);
      const end = numeric ? Number(b) : b.charCodeAt(0);
      const step = start <= end ? 1 : -1;
      alternatives = [];
      for (let value = start; step > 0 ? value <= end : value >= end; value += step)
        alternatives.push(numeric ? String(value) : String.fromCharCode(value));
    } else continue;
    const before: WordPart = { kind: "text", text: part.text.slice(0, open), quoted: false };
    const after: WordPart = { kind: "text", text: part.text.slice(close + 1), quoted: false };
    return alternatives.flatMap((alternative) =>
      braceExpand([
        ...word.slice(0, index),
        before,
        { kind: "text", text: alternative, quoted: false },
        after,
        ...word.slice(index + 1)
      ])
    );
  }
  return [word];
}
