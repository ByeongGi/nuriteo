/**
 * The shell grammar (XCU 2.3 and 2.10) read straight from the source with one cursor, as dash
 * does: one complete command at a time (`next`), so a syntax error on a later line does not stop
 * earlier lines from running and an alias defined on one line applies to the next.
 */
import type {
  AndOr,
  Assignment,
  CaseItem,
  Command,
  Compound,
  CondExpr,
  List,
  ListItem,
  ParamOp,
  Pipeline,
  Redirect,
  RedirOp,
  Simple,
  Word,
  WordPart
} from "./ast.ts";

export class ShellSyntaxError extends Error {
  readonly line: number;

  constructor(message: string, line: number) {
    super(message);
    this.line = line;
  }
}

/** The input ended inside a construct: an interactive shell reads another line and tries again. */
export class Incomplete extends ShellSyntaxError {}

export type ParserOptions = {
  readonly bash: boolean;
  /** Looked up when a command name is read; the parser never changes it. */
  readonly aliases: ReadonlyMap<string, string>;
  readonly line?: number;
  /**
   * A here-document still open at the end of the source is Incomplete rather than ending there:
   * the interactive shell then reads more lines (with PS2) until the delimiter, as bash does.
   */
  readonly heredocsContinue?: boolean;
};

type Token =
  | { readonly kind: "op"; readonly op: string }
  | { readonly kind: "word"; readonly word: Word; readonly raw: string; readonly start: number }
  | { readonly kind: "eof" };

/** A here-document waiting for its body, which starts after the next newline token. */
type PendingHeredoc = { readonly delimiter: string; readonly strip: boolean; readonly expand: boolean; body: Word };
type PeekedToken = { readonly pos: number; readonly token: Token; readonly end: number; readonly endLine: number };

const RESERVED = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "case",
  "esac",
  "while",
  "until",
  "for",
  "{",
  "}",
  "!",
  "in"
]);
const BASH_RESERVED = new Set(["[[", "]]", "function"]);
const OPERATORS = [
  "&&",
  "||",
  ";;",
  "<<-",
  "<<",
  "<&",
  "<>",
  ">>",
  ">&",
  ">|",
  "<",
  ">",
  "&",
  "|",
  ";",
  "(",
  ")",
  "\n"
];
const BASH_OPERATORS = ["&>>", "&>", "|&", ";&", "<<<"];
const REDIRECTS = new Set<string>(["<", ">", ">>", ">|", "<>", "<&", ">&", "<<", "<<-", "<<<", "&>", "&>>"]);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SPECIAL_PARAMS = "@*#?-$!0123456789";
const METACHARS = " \t\n;&|()<>";

function quoteToken(token: Token): string {
  if (token.kind === "eof") return "end of file";
  if (token.kind === "op") return token.op === "\n" ? "newline" : `"${token.op}"`;
  return `"${token.raw}"`;
}

/** Whether `word` is an unquoted literal, and its text. */
export function literalText(word: Word | undefined): string | undefined {
  if (word === undefined) return undefined;
  let text = "";
  for (const part of word) {
    if (part.kind !== "text" || part.quoted) return undefined;
    text += part.text;
  }
  return text;
}

export class Parser {
  #src: string;
  #pos = 0;
  line: number;
  readonly #bash: boolean;
  readonly #aliases: ReadonlyMap<string, string>;
  readonly #heredocsContinue: boolean;
  #pending: PendingHeredoc[] = [];
  #peeked: PeekedToken | undefined;
  /** Aliases being expanded, each until the cursor passes the end of its text. */
  #expanding: { readonly name: string; readonly end: number }[] = [];
  /** A trailing blank in an alias value makes the word starting here a command-name position too. */
  #aliasNextAt: number | undefined;

  constructor(source: string, options: ParserOptions) {
    this.#src = source;
    this.#bash = options.bash;
    this.#aliases = options.aliases;
    this.#heredocsContinue = options.heredocsContinue ?? false;
    this.line = options.line ?? 1;
  }

  get atEnd(): boolean {
    return this.#peek().kind === "eof";
  }

  expansionText(): Word {
    return this.#word("heredoc");
  }

  /** Every command in the source: for `$(...)`, backquotes and `eval`-like whole-source parses. */
  parseAll(): List {
    const items: ListItem[] = [];
    for (let list = this.next(); list !== undefined; list = this.next()) items.push(...list);
    return items;
  }

  /** The next complete command, or undefined at the end of the source. */
  next(): List | undefined {
    this.#skipNewlines();
    if (this.#peek().kind === "eof") return undefined;
    const list = this.#list(new Set(), true);
    const token = this.#peek();
    if (token.kind === "op" && token.op === "\n") this.#consume();
    else if (token.kind !== "eof") this.#unexpected(token);
    return list;
  }

  // ---- tokens ----

  #error(message: string): never {
    throw new ShellSyntaxError(`Syntax error: ${message}`, this.line);
  }

  #incomplete(message: string): never {
    throw new Incomplete(`Syntax error: ${message}`, this.line);
  }

  #unexpected(token: Token, expecting?: string): never {
    const suffix = expecting === undefined ? "" : ` (expecting "${expecting}")`;
    if (token.kind === "eof") this.#incomplete(`end of file unexpected${suffix}`);
    this.#error(`${quoteToken(token)} unexpected${suffix}`);
  }

  #peek(): Token {
    if (this.#peeked !== undefined && this.#peeked.pos === this.#pos) return this.#peeked.token;
    const start = this.#pos;
    const startLine = this.line;
    const token = this.#lex();
    this.#peeked = { pos: start, token, end: this.#pos, endLine: this.line };
    this.#pos = start;
    this.line = startLine;
    return token;
  }

  #consume(): Token {
    const token = this.#peek();
    const peeked = this.#peeked as PeekedToken;
    this.#pos = peeked.end;
    this.line = peeked.endLine;
    this.#peeked = undefined;
    if (token.kind === "op" && token.op === "\n") this.#readHeredocs();
    this.#expanding = this.#expanding.filter((guard) => guard.end > this.#pos);
    return token;
  }

  #isOp(op: string): boolean {
    const token = this.#peek();
    return token.kind === "op" && token.op === op;
  }

  /** The unquoted literal text of the next word token, for reserved-word checks. */
  #peekReserved(): string | undefined {
    const token = this.#peek();
    if (token.kind !== "word") return undefined;
    const text = literalText(token.word);
    if (text === undefined) return undefined;
    return RESERVED.has(text) || (this.#bash && BASH_RESERVED.has(text)) ? text : undefined;
  }

  #expectReserved(word: string): void {
    if (this.#peekReserved() !== word) this.#unexpected(this.#peek(), word);
    this.#consume();
  }

  #skipNewlines(): void {
    while (this.#isOp("\n")) this.#consume();
  }

  #skipBlanks(): void {
    const src = this.#src;
    for (;;) {
      const char = src[this.#pos];
      if (char === " " || char === "\t") this.#pos += 1;
      else if (char === "\\" && src[this.#pos + 1] === "\n") {
        this.#pos += 2;
        this.line += 1;
      } else if (char === "#") {
        while (this.#pos < src.length && src[this.#pos] !== "\n") this.#pos += 1;
      } else return;
    }
  }

  #lex(): Token {
    this.#skipBlanks();
    const src = this.#src;
    if (this.#pos >= src.length) return { kind: "eof" };
    if (src[this.#pos] === "\n") {
      this.#pos += 1;
      this.line += 1;
      return { kind: "op", op: "\n" };
    }
    for (const op of this.#bash ? [...BASH_OPERATORS, ...OPERATORS] : OPERATORS) {
      if (op !== "\n" && src.startsWith(op, this.#pos)) {
        this.#pos += op.length;
        return { kind: "op", op };
      }
    }
    const start = this.#pos;
    const word = this.#word("word");
    return { kind: "word", word, raw: src.slice(start, this.#pos), start };
  }

  // ---- words ----

  /**
   * Reads word parts from the cursor. `word` stops at an unquoted metacharacter; `dquote` at the
   * closing `"`; `brace` at the `}` (or, for bash patterns, `/`) closing `${...}`; `heredoc` and
   * `arith` read to the end of the source.
   */
  #word(mode: "word" | "dquote" | "brace" | "brace-pattern" | "heredoc" | "arith"): WordPart[] {
    const src = this.#src;
    const parts: WordPart[] = [];
    let text = "";
    const quotedText = mode === "dquote" || mode === "heredoc";
    const flush = (): void => {
      if (text !== "") parts.push({ kind: "text", text, quoted: quotedText });
      text = "";
    };
    for (;;) {
      const char = src[this.#pos];
      if (char === undefined) {
        if (mode === "dquote") this.#incomplete("Unterminated quoted string");
        if (mode === "brace" || mode === "brace-pattern") this.#incomplete("Missing '}'");
        break;
      }
      if (mode === "word" && METACHARS.includes(char)) break;
      if (mode === "dquote" && char === '"') break;
      if ((mode === "brace" || mode === "brace-pattern") && char === "}") break;
      if (mode === "brace-pattern" && char === "/") break;
      if (char === "\n") this.line += 1;
      if (char === "\\") {
        const next = src[this.#pos + 1];
        if (next === "\n") {
          this.#pos += 2;
          this.line += 1;
          continue;
        }
        if (next === undefined) {
          text += "\\";
          this.#pos += 1;
          continue;
        }
        const escapes = mode === "dquote" ? '$`"\\' : mode === "heredoc" || mode === "arith" ? "$`\\" : undefined;
        if (escapes !== undefined && !escapes.includes(next)) {
          text += "\\";
          this.#pos += 1;
          continue;
        }
        flush();
        parts.push({ kind: "text", text: next, quoted: true });
        this.#pos += 2;
        continue;
      }
      if (char === "'" && (mode === "word" || mode === "brace" || mode === "brace-pattern")) {
        const close = src.indexOf("'", this.#pos + 1);
        if (close === -1) this.#incomplete("Unterminated quoted string");
        flush();
        const quoted = src.slice(this.#pos + 1, close);
        this.line += quoted.split("\n").length - 1;
        parts.push({ kind: "text", text: quoted, quoted: true });
        this.#pos = close + 1;
        continue;
      }
      if (char === '"' && mode !== "dquote" && mode !== "heredoc") {
        flush();
        this.#pos += 1;
        const inner = this.#word("dquote");
        this.#pos += 1;
        parts.push({ kind: "dquote", parts: inner });
        continue;
      }
      if (char === "$") {
        const part = this.#dollar(mode);
        if (part !== undefined) {
          flush();
          parts.push(...(Array.isArray(part) ? part : [part]));
          continue;
        }
        text += "$";
        this.#pos += 1;
        continue;
      }
      if (char === "`") {
        flush();
        parts.push(this.#backquote(mode === "dquote"));
        continue;
      }
      text += char;
      this.#pos += 1;
    }
    flush();
    return parts;
  }

  /** `$...` at the cursor, or undefined when the `$` is literal. An array for bash `$'...'`. */
  #dollar(mode: string): WordPart | WordPart[] | undefined {
    const src = this.#src;
    const next = src[this.#pos + 1];
    if (next === "{") {
      this.#pos += 2;
      return this.#braceParam();
    }
    if (next === "(") {
      if (src[this.#pos + 2] === "(") {
        const arith = this.#arith();
        if (arith !== undefined) return arith;
      }
      this.#pos += 2;
      const body = this.#list(new Set(), false, ")");
      if (!this.#isOp(")")) this.#unexpected(this.#peek(), ")");
      this.#pos = (this.#peeked as { end: number }).end;
      this.line = (this.#peeked as { endLine: number }).endLine;
      this.#peeked = undefined;
      return { kind: "command", body };
    }
    if (next === "'" && this.#bash && mode === "word") {
      this.#pos += 2;
      return { kind: "text", text: this.#ansiC(), quoted: true };
    }
    if (next !== undefined && SPECIAL_PARAMS.includes(next)) {
      this.#pos += 2;
      return { kind: "param", name: next };
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(this.#pos + 1, this.#pos + 256))?.[0];
    if (name === undefined) return undefined;
    this.#pos += 1 + name.length;
    return { kind: "param", name };
  }

  /** `$((...))` when the parentheses balance as arithmetic; otherwise undefined and `$( (...) )` it is. */
  #arith(): WordPart | undefined {
    const src = this.#src;
    let depth = 0;
    for (let at = this.#pos + 3; at < src.length; at += 1) {
      const char = src[at];
      if (char === "(") depth += 1;
      else if (char === ")") {
        if (depth === 0) {
          if (src[at + 1] !== ")") return undefined;
          const inner = src.slice(this.#pos + 3, at);
          const sub = new Parser(inner, { bash: this.#bash, aliases: this.#aliases, line: this.line });
          const expr = sub.#word("arith");
          this.line += inner.split("\n").length - 1;
          this.#pos = at + 2;
          return { kind: "arith", expr };
        }
        depth -= 1;
      }
    }
    this.#incomplete("Missing '))'");
  }

  #braceParam(): WordPart {
    const src = this.#src;
    const bad = (): never => this.#error("Bad substitution");
    if (src[this.#pos] === "#" && src[this.#pos + 1] !== "}") {
      const rest = src.slice(this.#pos + 1);
      const name = /^([A-Za-z_][A-Za-z0-9_]*|\d+|[@*#?\-$!])\}/.exec(rest)?.[1];
      if (name !== undefined) {
        this.#pos += 1 + name.length + 1;
        return { kind: "length", name };
      }
    }
    const name = /^([A-Za-z_][A-Za-z0-9_]*|\d+|[@*#?\-$!])/.exec(src.slice(this.#pos, this.#pos + 256))?.[1];
    if (name === undefined) return bad();
    this.#pos += name.length;
    if (src[this.#pos] === "}") {
      this.#pos += 1;
      return { kind: "param", name };
    }
    const ops: readonly ParamOp[] = this.#bash
      ? [":-", ":=", ":?", ":+", "-", "=", "?", "+", "##", "#", "%%", "%", "//", "/#", "/%", "/", "^^", "^", ",,", ","]
      : [":-", ":=", ":?", ":+", "-", "=", "?", "+", "##", "#", "%%", "%"];
    let op = ops.find((candidate) => src.startsWith(candidate, this.#pos));
    if (op === undefined && this.#bash && src[this.#pos] === ":") op = "substring";
    if (op === undefined) return bad();
    this.#pos += op === "substring" ? 1 : op.length;
    if (op === "substring") {
      const offset = this.#rawUntil(":}");
      let length: string | undefined;
      if (src[this.#pos] === ":") {
        this.#pos += 1;
        length = this.#rawUntil("}");
      }
      this.#pos += 1;
      const arith = (text: string): Word => [{ kind: "text", text, quoted: false }];
      return {
        kind: "param",
        name,
        op,
        arg: arith(offset),
        ...(length === undefined ? {} : { replacement: arith(length) })
      };
    }
    if (op === "/" || op === "//" || op === "/#" || op === "/%") {
      const pattern = this.#word("brace-pattern");
      let replacement: WordPart[] = [];
      if (src[this.#pos] === "/") {
        this.#pos += 1;
        replacement = this.#word("brace");
      }
      this.#pos += 1;
      return { kind: "param", name, op, arg: pattern, replacement };
    }
    const arg = this.#word("brace");
    this.#pos += 1;
    return { kind: "param", name, op, arg };
  }

  #rawUntil(stops: string): string {
    const start = this.#pos;
    let depth = 0;
    while (this.#pos < this.#src.length) {
      const char = this.#src[this.#pos] as string;
      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
      else if (depth === 0 && stops.includes(char)) break;
      this.#pos += 1;
    }
    if (this.#pos >= this.#src.length) this.#incomplete("Missing '}'");
    return this.#src.slice(start, this.#pos);
  }

  #backquote(inDquote: boolean): WordPart {
    const src = this.#src;
    let inner = "";
    let at = this.#pos + 1;
    for (;;) {
      const char = src[at];
      if (char === undefined) this.#incomplete("EOF in backquote substitution");
      if (char === "`") break;
      if (char === "\\") {
        const next = src[at + 1];
        if (next === "$" || next === "`" || next === "\\" || (inDquote && next === '"')) {
          inner += next;
          at += 2;
          continue;
        }
        if (next === "\n") {
          at += 2;
          continue;
        }
      }
      inner += char;
      at += 1;
    }
    const line = this.line;
    this.line += src.slice(this.#pos, at).split("\n").length - 1;
    this.#pos = at + 1;
    const body = new Parser(inner, { bash: this.#bash, aliases: this.#aliases, line }).parseAll();
    return { kind: "command", body };
  }

  /** bash `$'...'`: ANSI-C escapes. */
  #ansiC(): string {
    const src = this.#src;
    let out = "";
    for (;;) {
      const char = src[this.#pos];
      if (char === undefined) this.#incomplete("Unterminated quoted string");
      this.#pos += 1;
      if (char === "'") return out;
      if (char !== "\\") {
        out += char;
        continue;
      }
      const esc = src[this.#pos] ?? "";
      this.#pos += 1;
      const simple: Record<string, string> = {
        n: "\n",
        t: "\t",
        r: "\r",
        a: "\x07",
        b: "\b",
        e: "\x1b",
        E: "\x1b",
        f: "\f",
        v: "\v",
        "\\": "\\",
        "'": "'",
        '"': '"',
        "?": "?"
      };
      if (esc in simple) out += simple[esc];
      else if (/[0-7]/.test(esc)) {
        const digits = (esc + src.slice(this.#pos, this.#pos + 2)).match(/^[0-7]{1,3}/)?.[0] ?? esc;
        this.#pos += digits.length - 1;
        out += String.fromCharCode(parseInt(digits, 8) & 0xff);
      } else if (esc === "x") {
        const digits = src.slice(this.#pos, this.#pos + 2).match(/^[0-9a-fA-F]{1,2}/)?.[0] ?? "";
        this.#pos += digits.length;
        out += digits === "" ? "\\x" : String.fromCharCode(parseInt(digits, 16));
      } else out += `\\${esc}`;
    }
  }

  // ---- here-documents ----

  #readHeredocs(): void {
    const pending = this.#pending;
    this.#pending = [];
    for (const heredoc of pending) {
      const src = this.#src;
      let body = "";
      for (;;) {
        if (this.#pos >= src.length) break;
        let end = src.indexOf("\n", this.#pos);
        const terminated = end !== -1;
        if (end === -1) end = src.length;
        let lineText = src.slice(this.#pos, end);
        this.#pos = Math.min(end + 1, src.length);
        this.line += 1;
        if (heredoc.strip) lineText = lineText.replace(/^\t+/, "");
        if (lineText === heredoc.delimiter) {
          heredoc.body = this.#heredocWord(body, heredoc.expand);
          body = "\0done";
          break;
        }
        body += terminated ? `${lineText}\n` : lineText;
      }
      if (body === "\0done") continue;
      if (this.#heredocsContinue)
        this.#incomplete(`here-document delimited by end-of-file (wanted \`${heredoc.delimiter}')`);
      heredoc.body = this.#heredocWord(body, heredoc.expand);
    }
  }

  #heredocWord(body: string, expand: boolean): Word {
    if (!expand) return body === "" ? [] : [{ kind: "text", text: body, quoted: true }];
    const sub = new Parser(body, { bash: this.#bash, aliases: this.#aliases, line: this.line });
    return sub.#word("heredoc");
  }

  // ---- grammar ----

  /**
   * A list up to a terminator: a reserved word in `stops` at command position, `)` when `close`
   * is `)`, `;;`, or (at top level) a newline.
   */
  #list(stops: ReadonlySet<string>, topLevel: boolean, close?: ")"): List {
    const items: ListItem[] = [];
    for (;;) {
      if (!topLevel) this.#skipNewlines();
      const token = this.#peek();
      if (token.kind === "eof") break;
      if (token.kind === "op" && (token.op === ")" || token.op === ";;" || token.op === ";&" || token.op === "\n"))
        break;
      const reserved = this.#peekReserved();
      if (reserved !== undefined && stops.has(reserved)) break;
      const andOr = this.#andOr();
      const separator = this.#peek();
      if (separator.kind === "op" && (separator.op === ";" || separator.op === "&")) {
        this.#consume();
        items.push({ andOr, async: separator.op === "&" });
        if (topLevel && this.#isOp("\n")) break;
        continue;
      }
      items.push({ andOr, async: false });
      if (separator.kind === "op" && separator.op === "\n") {
        if (topLevel) break;
        continue;
      }
      break;
    }
    if (close === ")" && items.length === 0 && !this.#isOp(")")) this.#unexpected(this.#peek(), ")");
    return items;
  }

  /** A list that must not be empty, inside a compound command. */
  #compoundList(stops: ReadonlySet<string>, expecting: string): List {
    const list = this.#list(stops, false);
    if (list.length === 0) this.#unexpected(this.#peek(), expecting);
    return list;
  }

  #andOr(): AndOr {
    const first = this.#pipeline();
    const rest: { op: "&&" | "||"; pipeline: Pipeline }[] = [];
    for (;;) {
      const token = this.#peek();
      if (token.kind !== "op" || (token.op !== "&&" && token.op !== "||")) break;
      this.#consume();
      this.#skipNewlines();
      rest.push({ op: token.op, pipeline: this.#pipeline() });
    }
    return { first, rest };
  }

  #pipeline(): Pipeline {
    let bang = false;
    while (this.#peekReserved() === "!") {
      if (bang && !this.#bash) this.#unexpected(this.#peek());
      this.#consume();
      bang = !bang;
    }
    const commands: Command[] = [this.#command()];
    for (;;) {
      const token = this.#peek();
      if (token.kind !== "op" || (token.op !== "|" && token.op !== "|&")) break;
      this.#consume();
      if (token.op === "|&")
        commands[commands.length - 1] = withRedirect(commands[commands.length - 1] as Command, {
          fd: 2,
          op: ">&",
          target: [{ kind: "text", text: "1", quoted: false }]
        });
      this.#skipNewlines();
      commands.push(this.#command());
    }
    return { bang, commands };
  }

  #command(): Command {
    this.#expandAlias();
    const token = this.#peek();
    if (token.kind === "eof") this.#unexpected(token);
    if (token.kind === "op") {
      if (token.op === "(") {
        if (
          this.#bash &&
          this.#src[this.#pos + this.#src.slice(this.#pos).search(/\S/)] === "(" &&
          this.#src.slice(this.#pos).trimStart().startsWith("((")
        ) {
          const arith = this.#arithCommand();
          if (arith !== undefined) return arith;
        }
        const line = this.line;
        this.#consume();
        const body = this.#list(new Set(), false, ")");
        if (body.length === 0 || !this.#isOp(")")) this.#unexpected(this.#peek(), body.length === 0 ? undefined : ")");
        this.#consume();
        return { kind: "subshell", line, body, redirects: this.#redirects() };
      }
      if (!REDIRECTS.has(token.op)) this.#unexpected(token);
      return this.#simple();
    }
    const reserved = this.#peekReserved();
    if (reserved !== undefined) return this.#compound(reserved);
    const name = literalText(token.word);
    if (name !== undefined && (NAME.test(name) || /^[^\s=$`'"\\]+$/.test(name))) {
      const after = this.#afterWord();
      if (after.startsWith("(")) {
        const rest = after.slice(1).trimStart();
        if (rest.startsWith(")")) return this.#functionDef(name);
      }
    }
    return this.#simple();
  }

  /** The source after the peeked word, for the `name ()` lookahead. */
  #afterWord(): string {
    this.#peek();
    return this.#src.slice((this.#peeked as { end: number }).end).replace(/^[ \t]+/, "");
  }

  #functionDef(name: string): Command {
    const line = this.line;
    if (!this.#bash && !NAME.test(name)) this.#error("Bad function name");
    this.#consume();
    this.#consume();
    this.#consume();
    this.#skipNewlines();
    const body = this.#command();
    if (body.kind === "simple" || body.kind === "function") this.#error(`"${name}" body is not a compound command`);
    return { kind: "function", line, name, body };
  }

  #compound(reserved: string): Command {
    const line = this.line;
    const node = ((): Compound | Command => {
      switch (reserved) {
        case "{": {
          this.#consume();
          const body = this.#compoundList(new Set(["}"]), "}");
          this.#expectReserved("}");
          return { kind: "group", line, body, redirects: [] };
        }
        case "if": {
          this.#consume();
          const clauses: { test: List; body: List }[] = [];
          let otherwise: List | undefined;
          for (;;) {
            const test = this.#compoundList(new Set(["then"]), "then");
            this.#expectReserved("then");
            const body = this.#compoundList(new Set(["elif", "else", "fi"]), "fi");
            clauses.push({ test, body });
            const next = this.#peekReserved();
            if (next === "elif") {
              this.#consume();
              continue;
            }
            if (next === "else") {
              this.#consume();
              otherwise = this.#compoundList(new Set(["fi"]), "fi");
            }
            this.#expectReserved("fi");
            break;
          }
          return { kind: "if", line, clauses, ...(otherwise === undefined ? {} : { otherwise }), redirects: [] };
        }
        case "while":
        case "until": {
          this.#consume();
          const test = this.#compoundList(new Set(["do"]), "do");
          this.#expectReserved("do");
          const body = this.#compoundList(new Set(["done"]), "done");
          this.#expectReserved("done");
          return { kind: "loop", line, until: reserved === "until", test, body, redirects: [] };
        }
        case "for":
          return this.#for(line);
        case "case":
          return this.#case(line);
        case "[[":
          return this.#cond(line);
        case "function": {
          this.#consume();
          const token = this.#peek();
          const name = token.kind === "word" ? literalText(token.word) : undefined;
          if (name === undefined) this.#unexpected(token);
          this.#consume();
          if (this.#isOp("(")) {
            this.#consume();
            if (!this.#isOp(")")) this.#unexpected(this.#peek(), ")");
            this.#consume();
          }
          this.#skipNewlines();
          const body = this.#command();
          if (body.kind === "simple" || body.kind === "function")
            this.#error(`"${name}" body is not a compound command`);
          return { kind: "function", line, name, body };
        }
        default:
          return this.#unexpected(this.#peek());
      }
    })();
    if (node.kind === "function") return node;
    const redirects = this.#redirects();
    return redirects.length === 0 ? node : { ...node, redirects };
  }

  #for(line: number): Compound {
    this.#consume();
    const token = this.#peek();
    const name = token.kind === "word" ? literalText(token.word) : undefined;
    if (name === undefined || !NAME.test(name)) this.#error(`Bad for loop variable`);
    this.#consume();
    let items: Word[] | undefined;
    this.#skipNewlines();
    if (this.#peekReserved() === "in") {
      this.#consume();
      items = [];
      for (;;) {
        const next = this.#peek();
        if (next.kind !== "word") break;
        items.push(this.#tilde(next.word, false));
        this.#consume();
      }
      const separator = this.#peek();
      if (separator.kind === "op" && (separator.op === ";" || separator.op === "\n")) this.#consume();
      else this.#unexpected(separator, "do");
    } else if (this.#isOp(";")) this.#consume();
    this.#skipNewlines();
    this.#expectReserved("do");
    const body = this.#compoundList(new Set(["done"]), "done");
    this.#expectReserved("done");
    return { kind: "for", line, name, ...(items === undefined ? {} : { items }), body, redirects: [] };
  }

  #case(line: number): Compound {
    this.#consume();
    const subject = this.#peek();
    if (subject.kind !== "word") this.#unexpected(subject);
    this.#consume();
    this.#skipNewlines();
    this.#expectReserved("in");
    const items: CaseItem[] = [];
    for (;;) {
      this.#skipNewlines();
      if (this.#peekReserved() === "esac") break;
      if (this.#isOp("(")) this.#consume();
      const patterns: Word[] = [];
      for (;;) {
        const pattern = this.#peek();
        if (pattern.kind !== "word") this.#unexpected(pattern);
        patterns.push(this.#tilde(pattern.word, false));
        this.#consume();
        if (this.#isOp("|")) {
          this.#consume();
          continue;
        }
        if (!this.#isOp(")")) this.#unexpected(this.#peek(), ")");
        this.#consume();
        break;
      }
      const body = this.#list(new Set(["esac"]), false);
      const end = this.#peek();
      if (end.kind === "op" && (end.op === ";;" || end.op === ";&")) {
        this.#consume();
        items.push({ patterns, body, fallthrough: end.op === ";&" });
        continue;
      }
      items.push({ patterns, body, fallthrough: false });
      this.#skipNewlines();
      if (this.#peekReserved() !== "esac") this.#unexpected(this.#peek(), "esac");
      break;
    }
    this.#expectReserved("esac");
    return { kind: "case", line, word: this.#tilde(subject.word, false), items, redirects: [] };
  }

  /** bash `((expr))`, or undefined when the parentheses are two nested subshells instead. */
  #arithCommand(): Compound | undefined {
    const src = this.#src;
    const open = src.indexOf("((", this.#pos);
    let depth = 0;
    for (let at = open + 2; at < src.length; at += 1) {
      const char = src[at];
      if (char === "(") depth += 1;
      else if (char === ")") {
        if (depth > 0) {
          depth -= 1;
          continue;
        }
        if (src[at + 1] !== ")") return undefined;
        const line = this.line;
        const inner = src.slice(open + 2, at);
        const expr = new Parser(inner, { bash: true, aliases: this.#aliases, line }).#word("arith");
        this.#peeked = undefined;
        this.#pos = at + 2;
        return { kind: "arithcmd", line, expr, redirects: this.#redirects() };
      }
    }
    return undefined;
  }

  /** bash `[[ expr ]]`: words are not split or globbed; `==` and `!=` match patterns, `=~` an ERE. */
  #cond(line: number): Compound {
    this.#consume();
    const words = (): Token => this.#peek();
    const text = (token: Token): string | undefined =>
      token.kind === "word" ? literalText(token.word) : token.kind === "op" ? token.op : undefined;
    const primary = (): CondExpr => {
      const token = words();
      const head = text(token);
      if (head === "!") {
        this.#consume();
        return { kind: "not", expr: primary() };
      }
      if (head === "(") {
        this.#consume();
        const expr = or();
        if (!this.#isOp(")")) this.#unexpected(this.#peek(), ")");
        this.#consume();
        return expr;
      }
      if (token.kind !== "word") this.#unexpected(token);
      this.#consume();
      if (head !== undefined && /^-[a-zA-Z]$/.test(head)) {
        const arg = words();
        if (arg.kind === "word" && text(arg) !== "]]") {
          this.#consume();
          return { kind: "unary", op: head, arg: arg.word };
        }
      }
      const op = words();
      const opText = text(op);
      if (
        opText !== undefined &&
        ["==", "=", "!=", "=~", "<", ">", "-eq", "-ne", "-lt", "-le", "-gt", "-ge", "-nt", "-ot", "-ef"].includes(
          opText
        )
      ) {
        this.#consume();
        if (opText === "=~") {
          const right = this.#condRegex();
          return { kind: "binary", op: opText, left: token.word, right };
        }
        const right = words();
        if (right.kind !== "word") this.#unexpected(right);
        this.#consume();
        return { kind: "binary", op: opText, left: token.word, right: right.word };
      }
      return { kind: "word", arg: token.word };
    };
    const and = (): CondExpr => {
      let left = primary();
      while (this.#isOp("&&")) {
        this.#consume();
        left = { kind: "and", left, right: primary() };
      }
      return left;
    };
    const or = (): CondExpr => {
      let left = and();
      while (this.#isOp("||")) {
        this.#consume();
        left = { kind: "or", left, right: and() };
      }
      return left;
    };
    const expr = or();
    const close = words();
    if (text(close) !== "]]") this.#unexpected(close, "]]");
    this.#consume();
    return { kind: "cond", line, expr, redirects: this.#redirects() };
  }

  /** The right side of `=~`: read raw up to `]]`, parentheses and `|` included. */
  #condRegex(): Word {
    this.#skipBlanks();
    this.#peeked = undefined;
    const parts: WordPart[] = [];
    let depth = 0;
    for (;;) {
      const char = this.#src[this.#pos];
      if (char === undefined || char === "\n") break;
      if (depth === 0 && (char === " " || char === "\t")) break;
      if (char === "(") depth += 1;
      if (char === ")") depth -= 1;
      if (char === "'" || char === '"' || char === "$" || char === "\\") {
        const save = this.#pos;
        const word = this.#word("word");
        if (this.#pos === save) this.#pos += 1;
        parts.push(...word);
        continue;
      }
      parts.push({ kind: "text", text: char, quoted: false });
      this.#pos += 1;
    }
    return parts;
  }

  #redirects(): Redirect[] {
    const redirects: Redirect[] = [];
    for (;;) {
      const redirect = this.#redirect();
      if (redirect === undefined) return redirects;
      redirects.push(redirect);
    }
  }

  /** A redirection at the cursor (`[n]op word`), or undefined. */
  #redirect(): Redirect | undefined {
    let token = this.#peek();
    let fd: number | undefined;
    if (token.kind === "word") {
      const digits = literalText(token.word);
      const after = this.#src[(this.#peeked as { end: number }).end];
      if (digits === undefined || !/^\d+$/.test(digits) || (after !== "<" && after !== ">")) return undefined;
      fd = Number(digits);
      this.#consume();
      token = this.#peek();
    }
    if (token.kind !== "op" || !REDIRECTS.has(token.op)) return undefined;
    const op = token.op as RedirOp;
    this.#consume();
    const target = this.#peek();
    if (target.kind !== "word") this.#unexpected(target);
    this.#consume();
    if (op === "<<" || op === "<<-") {
      const raw = target.raw;
      const quoted = /['"\\]/.test(raw);
      const delimiter = quotedRemoved(target.word);
      const heredoc: PendingHeredoc = { delimiter, strip: op === "<<-", expand: !quoted, body: [] };
      this.#pending.push(heredoc);
      const redirect = { fd, op, heredoc: { expand: !quoted } } as {
        fd: number | undefined;
        op: RedirOp;
        heredoc: { expand: boolean };
        target: Word;
      };
      Object.defineProperty(redirect, "target", { enumerable: true, get: () => heredoc.body });
      return redirect;
    }
    return { fd, op, target: this.#tilde(target.word, false) };
  }

  #simple(): Simple {
    const line = this.line;
    const assignments: Assignment[] = [];
    const words: Word[] = [];
    const redirects: Redirect[] = [];
    for (;;) {
      const redirect = this.#redirect();
      if (redirect !== undefined) {
        redirects.push(redirect);
        continue;
      }
      const token = this.#peek();
      if (token.kind !== "word") break;
      if (words.length === 0) {
        const assignment = this.#assignment(token.word);
        if (assignment !== undefined) {
          assignments.push(assignment);
          this.#consume();
          continue;
        }
        if (this.#expandAlias()) continue;
      } else if (this.#aliasNextAt !== undefined && token.start >= this.#aliasNextAt) {
        this.#aliasNextAt = undefined;
        if (this.#expandAlias()) continue;
      }
      const declaration = words.length > 0 && isDeclaration(words[0]);
      const assignment = declaration ? this.#assignment(token.word) : undefined;
      words.push(
        assignment === undefined
          ? this.#tilde(token.word, false)
          : [{ kind: "text", text: `${assignment.name}=`, quoted: false }, ...assignment.value]
      );
      this.#consume();
    }
    if (assignments.length === 0 && words.length === 0 && redirects.length === 0) this.#unexpected(this.#peek());
    return { kind: "simple", line, assignments, words, redirects };
  }

  /** `NAME=value` (or bash `NAME+=value`) with an unquoted name. */
  #assignment(word: Word): Assignment | undefined {
    const head = word[0];
    if (head?.kind !== "text" || head.quoted) return undefined;
    const match = (this.#bash ? /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/ : /^([A-Za-z_][A-Za-z0-9_]*)()=/).exec(head.text);
    if (match === null) return undefined;
    const [all, name = "", plus] = match;
    const rest = head.text.slice(all.length);
    const value: WordPart[] = [
      ...(rest === "" ? [] : [{ kind: "text" as const, text: rest, quoted: false }]),
      ...word.slice(1)
    ];
    return { name, value: this.#tilde(value, true), ...(plus === "+" ? { append: true } : {}) };
  }

  /**
   * Replaces an alias at the command-name position with its value, re-reading from there.
   * Returns whether it did.
   */
  #expandAlias(): boolean {
    if (this.#aliases.size === 0) return false;
    const token = this.#peek();
    if (token.kind !== "word") return false;
    const name = literalText(token.word);
    if (name === undefined || this.#expanding.some((guard) => guard.name === name)) return false;
    const value = this.#aliases.get(name);
    if (value === undefined) return false;
    const end = (this.#peeked as { end: number }).end;
    this.#src = this.#src.slice(0, token.start) + value + this.#src.slice(end);
    this.#pos = token.start;
    this.#peeked = undefined;
    this.#expanding.push({ name, end: token.start + value.length });
    this.#aliasNextAt = /[ \t]$/.test(value) ? token.start + value.length : undefined;
    return true;
  }

  /** Tilde-prefixes: at the start of the word and, in assignment values, after each unquoted `:`. */
  #tilde(word: Word, assignment: boolean): Word {
    const out: WordPart[] = [];
    let atStart = true;
    for (let index = 0; index < word.length; index += 1) {
      const part = word[index] as WordPart;
      if (part.kind !== "text" || part.quoted) {
        out.push(part);
        atStart = false;
        continue;
      }
      let text = part.text;
      let rest = "";
      const segments = assignment ? text.split(":") : [text];
      for (let seg = 0; seg < segments.length; seg += 1) {
        const segment = segments[seg] as string;
        const separator = seg > 0 ? ":" : "";
        const canTilde = (seg > 0 || atStart) && segment.startsWith("~");
        if (!canTilde) {
          rest += separator + segment;
          continue;
        }
        const slash = segment.indexOf("/");
        const user = segment.slice(1, slash === -1 ? undefined : slash);
        const nextPart = word[index + 1];
        const wholeSegment = slash === -1 && seg === segments.length - 1;
        if (wholeSegment && nextPart !== undefined && !(nextPart.kind === "text" && !nextPart.quoted)) {
          rest += separator + segment;
          continue;
        }
        if (rest !== "" || separator !== "") out.push({ kind: "text", text: rest + separator, quoted: false });
        rest = "";
        out.push({ kind: "tilde", user });
        if (slash !== -1) rest = segment.slice(slash);
      }
      text = rest;
      if (text !== "") out.push({ kind: "text", text, quoted: false });
      atStart = false;
    }
    return out;
  }
}

/** The word with quotes removed and expansions left as written: here-document delimiters. */
function quotedRemoved(word: Word): string {
  return word
    .map((part) => {
      if (part.kind === "text") return part.text;
      if (part.kind === "dquote") return quotedRemoved(part.parts);
      if (part.kind === "param") return `$${part.name}`;
      return "";
    })
    .join("");
}

const DECLARATIONS = new Set(["export", "readonly", "local"]);

function isDeclaration(word: Word | undefined): boolean {
  const text = literalText(word);
  return text !== undefined && DECLARATIONS.has(text);
}

function withRedirect(command: Command, redirect: Redirect): Command {
  if (command.kind === "function") return command;
  return { ...command, redirects: [...command.redirects, redirect] } as Command;
}

/** `text` with its parameter, command and arithmetic expansions parsed, as a prompt or here-document body. */
export function expansionWord(text: string, bash: boolean): Word {
  return new Parser(text, { bash, aliases: new Map() }).expansionText();
}

/** Parses all of `source`; throws `ShellSyntaxError`. */
export function parseScript(source: string, options: ParserOptions): List {
  return new Parser(source, options).parseAll();
}
