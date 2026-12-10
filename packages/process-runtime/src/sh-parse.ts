/** A piece of a word. `quoted` parts are never field-split; `param` names one of `NAMES` or a variable. */
export type WordPart =
  | { readonly kind: "literal"; readonly text: string; readonly quoted: boolean }
  | { readonly kind: "param"; readonly name: string; readonly quoted: boolean }
  | { readonly kind: "tilde" };

export type Word = readonly WordPart[];

export type Redirect =
  | { readonly kind: "file"; readonly fd: number; readonly mode: "read" | "write" | "append"; readonly target: Word }
  | { readonly kind: "dup"; readonly fd: number; readonly from: number };

export type Assignment = { readonly name: string; readonly value: Word };

export type SimpleCommand = { readonly assignments: readonly Assignment[]; readonly words: readonly Word[]; readonly redirects: readonly Redirect[] };

/** One or more commands joined by `|`. */
export type Pipeline = readonly SimpleCommand[];

export type AndOr = { readonly first: Pipeline; readonly rest: readonly { readonly op: "&&" | "||"; readonly pipeline: Pipeline }[] };

/** And-or lists separated by `;` or newlines, run in order. */
export type List = readonly AndOr[];

/** `unsupported`: valid POSIX this shell does not run. `syntax`: not valid shell at all. */
export class ShellSyntaxError extends Error {
  readonly kind: "unsupported" | "syntax";
  readonly what: string;

  constructor(kind: "unsupported" | "syntax", what: string) {
    super(`${kind === "unsupported" ? "unsupported syntax" : "syntax error"}: ${what}`);
    this.kind = kind;
    this.what = what;
  }
}

type Operator = "&&" | "||" | ";" | "|" | "\n" | "<" | ">" | ">>" | "<&" | ">&";

type Token =
  | { readonly kind: "word"; readonly word: Word }
  | { readonly kind: "op"; readonly op: Operator }
  | { readonly kind: "io"; readonly fd: number };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SPECIAL_PARAMS = new Set(["?", "$", "#", "@"]);
const RESERVED = new Set(["!", "{", "}", "case", "do", "done", "elif", "else", "esac", "fi", "for", "if", "in", "then", "until", "while"]);
const BLANK = new Set([" ", "\t"]);
const OPERATOR_START = new Set([";", "&", "|", "<", ">", "(", ")"]);
const GLOB = new Set(["*", "?", "["]);
const DQUOTE_ESCAPES = new Set(["$", "`", '"', "\\"]);

const unsupported = (what: string): ShellSyntaxError => new ShellSyntaxError("unsupported", what);
const syntax = (what: string): ShellSyntaxError => new ShellSyntaxError("syntax", what);

class Lexer {
  readonly #src: string;
  #at = 0;

  constructor(src: string) {
    this.#src = src;
  }

  tokens(): Token[] {
    const tokens: Token[] = [];
    for (let token = this.#next(); token !== undefined; token = this.#next()) tokens.push(token);
    return tokens;
  }

  #peek(offset = 0): string {
    return this.#src[this.#at + offset] ?? "";
  }

  #startsWith(text: string): boolean {
    return this.#src.startsWith(text, this.#at);
  }

  #next(): Token | undefined {
    for (;;) {
      const char = this.#peek();
      if (BLANK.has(char)) this.#at += 1;
      else if (char === "\\" && this.#peek(1) === "\n") this.#at += 2;
      else if (char === "#") while (this.#at < this.#src.length && this.#peek() !== "\n") this.#at += 1;
      else break;
    }
    if (this.#at >= this.#src.length) return undefined;
    const io = /^\d+(?=[<>])/.exec(this.#src.slice(this.#at));
    if (io !== null) {
      this.#at += io[0].length;
      return { kind: "io", fd: Number(io[0]) };
    }
    if (this.#peek() === "\n") {
      this.#at += 1;
      return { kind: "op", op: "\n" };
    }
    if (OPERATOR_START.has(this.#peek())) return { kind: "op", op: this.#operator() };
    return { kind: "word", word: this.#word() };
  }

  #operator(): Operator {
    for (const [text, what] of [
      ["&>", "redirection &>"],
      ["<<", "here-document <<"],
      ["<>", "redirection <>"],
      [">|", "redirection >|"],
      [";;", "case terminator ;;"],
      ["|&", "pipe |&"]
    ] as const) {
      if (this.#startsWith(text)) throw unsupported(what);
    }
    for (const op of ["&&", "||", ">>", "<&", ">&", ";", "|", "<", ">"] as const) {
      if (this.#startsWith(op)) {
        this.#at += op.length;
        return op;
      }
    }
    const char = this.#peek();
    throw unsupported(char === "&" ? "background &" : `grouping ${char}`);
  }

  #word(): Word {
    const parts: WordPart[] = [];
    const push = (part: WordPart): void => {
      const last = parts.at(-1);
      if (part.kind === "literal" && last?.kind === "literal" && last.quoted === part.quoted) parts[parts.length - 1] = { ...last, text: last.text + part.text };
      else parts.push(part);
    };
    const start = this.#at;
    for (;;) {
      const char = this.#peek();
      if (char === "" || char === "\n" || BLANK.has(char) || OPERATOR_START.has(char)) break;
      if (char === "~" && this.#tildeAllowed(parts, start)) {
        const user = /^~([^/\s;&|<>()]*)/.exec(this.#src.slice(this.#at))?.[1] ?? "";
        if (user !== "") throw unsupported(`tilde prefix ~${user}`);
        this.#at += 1;
        push({ kind: "tilde" });
      } else if (char === "'") {
        const end = this.#src.indexOf("'", this.#at + 1);
        if (end === -1) throw syntax("unterminated '");
        push({ kind: "literal", text: this.#src.slice(this.#at + 1, end), quoted: true });
        this.#at = end + 1;
      } else if (char === '"') {
        this.#at += 1;
        this.#doubleQuoted(push);
      } else if (char === "\\") {
        const escaped = this.#peek(1);
        this.#at += escaped === "" ? 1 : 2;
        if (escaped !== "\n") push({ kind: "literal", text: escaped === "" ? "\\" : escaped, quoted: true });
      } else if (char === "$") {
        push(this.#dollar(false));
      } else if (char === "`") {
        throw unsupported("command substitution `");
      } else if (GLOB.has(char)) {
        throw unsupported(`pattern ${char}`);
      } else {
        push({ kind: "literal", text: char, quoted: false });
        this.#at += 1;
      }
    }
    return parts;
  }

  /** `~` expands at the start of a word or right after `NAME=` at the start of one. */
  #tildeAllowed(parts: readonly WordPart[], start: number): boolean {
    if (this.#at === start) return true;
    const only = parts[0];
    return parts.length === 1 && only?.kind === "literal" && !only.quoted && /^[A-Za-z_][A-Za-z0-9_]*=$/.test(only.text);
  }

  /** `""` is an empty field, so an empty pair leaves an empty literal; `"$@"` with no arguments leaves none. */
  #doubleQuoted(push: (part: WordPart) => void): void {
    const start = this.#at;
    for (;;) {
      const char = this.#peek();
      if (char === "") throw syntax('unterminated "');
      if (char === '"') {
        if (this.#at === start) push({ kind: "literal", text: "", quoted: true });
        this.#at += 1;
        return;
      }
      if (char === "\\") {
        const escaped = this.#peek(1);
        if (escaped === "\n") this.#at += 2;
        else if (DQUOTE_ESCAPES.has(escaped)) {
          push({ kind: "literal", text: escaped, quoted: true });
          this.#at += 2;
        } else {
          push({ kind: "literal", text: "\\", quoted: true });
          this.#at += 1;
        }
      } else if (char === "$") {
        push(this.#dollar(true));
      } else if (char === "`") {
        throw unsupported("command substitution `");
      } else {
        push({ kind: "literal", text: char, quoted: true });
        this.#at += 1;
      }
    }
  }

  #dollar(quoted: boolean): WordPart {
    const next = this.#peek(1);
    if (next === "(") throw unsupported(this.#peek(2) === "(" ? "arithmetic expansion $((" : "command substitution $(");
    if (next === "{") {
      const end = this.#src.indexOf("}", this.#at + 2);
      if (end === -1) throw syntax("unterminated ${");
      const name = this.#src.slice(this.#at + 2, end);
      if (!NAME.test(name) && !/^\d+$/.test(name) && !SPECIAL_PARAMS.has(name)) throw unsupported(`parameter expansion \${${name}}`);
      this.#at = end + 1;
      return { kind: "param", name, quoted };
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.#src.slice(this.#at + 1))?.[0] ?? (/[0-9]/.test(next) || SPECIAL_PARAMS.has(next) ? next : undefined);
    if (name === undefined) {
      if (next === "*" || next === "!" || next === "-") throw unsupported(`special parameter $${next}`);
      this.#at += 1;
      return { kind: "literal", text: "$", quoted };
    }
    this.#at += 1 + name.length;
    return { kind: "param", name, quoted };
  }
}

function literalText(word: Word): string | undefined {
  const only = word[0];
  return word.length === 1 && only?.kind === "literal" && !only.quoted ? only.text : undefined;
}

class Parser {
  readonly #tokens: readonly Token[];
  #at = 0;

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  list(): List {
    const list: AndOr[] = [];
    for (;;) {
      this.#skipSeparators();
      if (this.#at >= this.#tokens.length) return list;
      list.push(this.#andOr());
      const token = this.#tokens[this.#at];
      if (token !== undefined && !(token.kind === "op" && (token.op === ";" || token.op === "\n"))) throw syntax(`unexpected ${describe(token)}`);
    }
  }

  #skipSeparators(): void {
    for (let token = this.#tokens[this.#at]; token?.kind === "op" && (token.op === ";" || token.op === "\n"); token = this.#tokens[this.#at]) {
      if (token.op === ";" && this.#previousIsSeparator()) throw syntax("unexpected ;");
      this.#at += 1;
    }
  }

  #previousIsSeparator(): boolean {
    const previous = this.#tokens[this.#at - 1];
    return previous === undefined || (previous.kind === "op" && (previous.op === ";" || previous.op === "\n"));
  }

  #skipNewlines(): void {
    while (this.#isOp("\n")) this.#at += 1;
  }

  #isOp(op: Operator): boolean {
    const token = this.#tokens[this.#at];
    return token?.kind === "op" && token.op === op;
  }

  #andOr(): AndOr {
    const first = this.#pipeline();
    const rest: { op: "&&" | "||"; pipeline: Pipeline }[] = [];
    for (let token = this.#tokens[this.#at]; token?.kind === "op" && (token.op === "&&" || token.op === "||"); token = this.#tokens[this.#at]) {
      this.#at += 1;
      this.#skipNewlines();
      rest.push({ op: token.op, pipeline: this.#pipeline() });
    }
    return { first, rest };
  }

  #pipeline(): Pipeline {
    const commands = [this.#command()];
    while (this.#isOp("|")) {
      this.#at += 1;
      this.#skipNewlines();
      commands.push(this.#command());
    }
    return commands;
  }

  #command(): SimpleCommand {
    const assignments: Assignment[] = [];
    const words: Word[] = [];
    const redirects: Redirect[] = [];
    for (let token = this.#tokens[this.#at]; token !== undefined; token = this.#tokens[this.#at]) {
      if (token.kind === "word") {
        this.#at += 1;
        const assignment = words.length === 0 ? asAssignment(token.word) : undefined;
        if (assignment !== undefined) {
          assignments.push(assignment);
          continue;
        }
        const text = literalText(token.word);
        if (words.length === 0 && assignments.length === 0 && text !== undefined && RESERVED.has(text)) throw unsupported(`reserved word ${text}`);
        words.push(token.word);
      } else if (token.kind === "io" || isRedirectOp(token)) {
        redirects.push(this.#redirect());
      } else break;
    }
    if (assignments.length === 0 && words.length === 0 && redirects.length === 0) {
      const token = this.#tokens[this.#at];
      throw syntax(token === undefined ? "unexpected end of command" : `unexpected ${describe(token)}`);
    }
    return { assignments, words, redirects };
  }

  #redirect(): Redirect {
    let token = this.#tokens[this.#at];
    let fd: number | undefined;
    if (token?.kind === "io") {
      fd = token.fd;
      this.#at += 1;
      token = this.#tokens[this.#at];
    }
    if (token === undefined || !isRedirectOp(token)) throw syntax("redirection without an operator");
    this.#at += 1;
    const target = this.#tokens[this.#at];
    if (target?.kind !== "word") throw syntax(`${token.op} without a target`);
    this.#at += 1;
    const op = token.op;
    if (op === "<&" || op === ">&") {
      const text = literalText(target.word);
      if (text === undefined || !/^\d+$/.test(text)) throw unsupported(`${op}${text ?? "<word>"} (only ${op} to a descriptor number)`);
      return { kind: "dup", fd: fd ?? (op === "<&" ? 0 : 1), from: Number(text) };
    }
    const mode = op === "<" ? "read" : op === ">" ? "write" : "append";
    return { kind: "file", fd: fd ?? (op === "<" ? 0 : 1), mode, target: target.word };
  }
}

function isRedirectOp(token: Token): token is { kind: "op"; op: "<" | ">" | ">>" | "<&" | ">&" } {
  return token.kind === "op" && (token.op === "<" || token.op === ">" || token.op === ">>" || token.op === "<&" || token.op === ">&");
}

function asAssignment(word: Word): Assignment | undefined {
  const head = word[0];
  if (head?.kind !== "literal" || head.quoted) return undefined;
  const eq = head.text.indexOf("=");
  if (eq <= 0 || !NAME.test(head.text.slice(0, eq))) return undefined;
  const rest = head.text.slice(eq + 1);
  return { name: head.text.slice(0, eq), value: [...(rest === "" ? [] : [{ ...head, text: rest }]), ...word.slice(1)] };
}

function describe(token: Token): string {
  if (token.kind === "op") return token.op === "\n" ? "newline" : token.op;
  return token.kind === "io" ? `${token.fd}` : "word";
}

/** Parses a whole command string; throws `ShellSyntaxError` before anything can run. */
export function parse(src: string): List {
  return new Parser(new Lexer(src).tokens()).list();
}
