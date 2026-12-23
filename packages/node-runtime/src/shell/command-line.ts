/**
 * The terminal shell's command-line grammar: words with quotes, `$NAME`, `${NAME}`, `$(...)` and
 * backquote substitution, `~`, pipelines, `&&`, `||`, `;`, `&` background lists, and the
 * redirections `>`, `>>`, `<`, `<<<`, `&>`, `&>>`, `N>&M` and here-documents (`<<`, `<<-`, quoted
 * delimiters). It parses only; ShellRuntime expands and runs. Package scripts keep the narrower
 * `parseShell` grammar in parser.ts.
 */
import { ShellSyntaxError } from "./parser.ts";

export type WordPart =
  | { readonly kind: "text"; readonly text: string; readonly quoted: boolean }
  | { readonly kind: "param"; readonly name: string; readonly quoted: boolean }
  | { readonly kind: "command"; readonly source: string; readonly quoted: boolean }
  | { readonly kind: "tilde" };

export type Word = readonly WordPart[];

export type Redirection =
  | { readonly kind: "file"; readonly fd: 0 | 1 | 2; readonly op: ">" | ">>" | "<"; readonly target: Word }
  | { readonly kind: "both"; readonly op: ">" | ">>"; readonly target: Word }
  | { readonly kind: "dup"; readonly fd: 1 | 2; readonly to: 1 | 2 }
  | { readonly kind: "herestring"; readonly target: Word }
  | { readonly kind: "heredoc"; readonly body: Word };

export type CommandOp = "&&" | "||" | "|" | null;

export interface CommandStep {
  readonly op: CommandOp;
  readonly words: readonly Word[];
  readonly redirections: readonly Redirection[];
}

/** One `;`-, `&`- or newline-terminated list: an and-or chain of pipelines. */
export interface CommandList {
  readonly steps: readonly CommandStep[];
  readonly background: boolean;
  /** The list's source text, as `jobs` shows it. */
  readonly text: string;
}

/** The input ends inside a construct that more lines would finish: a quote, a here-document, a trailing `|`. */
export class IncompleteCommandError extends ShellSyntaxError {}

type Token =
  | { readonly kind: "word"; readonly word: WordPart[]; readonly start: number; readonly end: number }
  | {
      readonly kind: "op";
      readonly op: string;
      readonly start: number;
      readonly end: number;
      readonly fd?: number;
      readonly heredoc?: MutableHeredoc;
    };

type MutableHeredoc = { body: Word; readonly delimiter: string; readonly strip: boolean; readonly expand: boolean };

const OPERATORS = [
  "&&",
  "||",
  ";;",
  "&>>",
  "&>",
  "<<<",
  "<<-",
  "<<",
  ">>",
  ">&",
  "<&",
  ">|",
  "|",
  ";",
  "&",
  "<",
  ">",
  "(",
  ")"
];
const REDIRECTIONS = new Set(["&>>", "&>", "<<<", "<<-", "<<", ">>", ">&", "<&", ">|", "<", ">"]);
const WORD_END = /[\s|&;<>()]/;

function unsupported(feature: string): never {
  throw new ShellSyntaxError(
    `unsupported shell syntax: ${feature}; supported forms are quoted words, $NAME and $(...) expansion, pipelines (|), &&, ||, ;, background jobs (&), redirections (>, >>, <, 2>&1) and here-documents (<<)`
  );
}

function incomplete(message: string): never {
  throw new IncompleteCommandError(message);
}

class Lexer {
  readonly #src: string;
  #pos = 0;
  #pending: MutableHeredoc[] = [];

  constructor(source: string) {
    this.#src = source;
  }

  tokens(): Token[] {
    const tokens: Token[] = [];
    const src = this.#src;
    for (;;) {
      while (src[this.#pos] === " " || src[this.#pos] === "\t") this.#pos += 1;
      if (this.#pos >= src.length) break;
      const char = src[this.#pos] as string;
      if (char === "\\" && src[this.#pos + 1] === "\n") {
        this.#pos += 2;
        continue;
      }
      if (char === "#") {
        while (this.#pos < src.length && src[this.#pos] !== "\n") this.#pos += 1;
        continue;
      }
      if (char === "\n") {
        tokens.push({ kind: "op", op: "\n", start: this.#pos, end: this.#pos + 1 });
        this.#pos += 1;
        this.#readHeredocs();
        continue;
      }
      const op = OPERATORS.find((candidate) => src.startsWith(candidate, this.#pos));
      if (op !== undefined) {
        if (op === "(" || op === ")") unsupported("subshells and grouping ( )");
        if (op === ";;") unsupported("case statements");
        if (op === "<&") unsupported("input descriptor duplication (<&)");
        const start = this.#pos;
        this.#pos += op.length;
        let fd: number | undefined;
        const last = tokens.at(-1);
        if (
          REDIRECTIONS.has(op) &&
          !op.startsWith("&") &&
          last?.kind === "word" &&
          last.end === start &&
          last.word.length === 1
        ) {
          const [part] = last.word;
          if (part?.kind === "text" && !part.quoted && /^[0-9]$/.test(part.text)) {
            fd = Number(part.text);
            tokens.pop();
          }
        }
        if (op === "<<" || op === "<<-") {
          const heredoc = this.#delimiter(op === "<<-");
          tokens.push({ kind: "op", op, start, end: this.#pos, ...(fd === undefined ? {} : { fd }), heredoc });
          continue;
        }
        tokens.push({
          kind: "op",
          op: op === ">|" ? ">" : op,
          start,
          end: this.#pos,
          ...(fd === undefined ? {} : { fd })
        });
        continue;
      }
      const start = this.#pos;
      const word = this.#word();
      tokens.push({ kind: "word", word, start, end: this.#pos });
    }
    if (this.#pending.length > 0) incomplete(`here-document wanted \`${this.#pending[0]?.delimiter ?? ""}'`);
    return tokens;
  }

  /** A here-document body: text with `$` and backquote expansion, where quotes are literal. */
  heredocBody(): Word {
    return this.#quoted("heredoc");
  }

  #word(): WordPart[] {
    const src = this.#src;
    const parts: WordPart[] = [];
    let text = "";
    const flush = (): void => {
      if (text !== "") parts.push({ kind: "text", text, quoted: false });
      text = "";
    };
    while (this.#pos < src.length) {
      const char = src[this.#pos] as string;
      if (WORD_END.test(char)) break;
      if (char === "{" || char === "}") unsupported("shell blocks and brace expansion");
      if (char === "'") {
        flush();
        const end = src.indexOf("'", this.#pos + 1);
        if (end === -1) incomplete("unterminated quote");
        parts.push({ kind: "text", text: src.slice(this.#pos + 1, end), quoted: true });
        this.#pos = end + 1;
        continue;
      }
      if (char === '"') {
        flush();
        this.#pos += 1;
        parts.push(...this.#quoted("dquote"));
        continue;
      }
      if (char === "\\") {
        const next = src[this.#pos + 1];
        if (next === undefined) incomplete("line continues after \\");
        if (next === "\n") {
          this.#pos += 2;
          continue;
        }
        flush();
        parts.push({ kind: "text", text: next, quoted: true });
        this.#pos += 2;
        continue;
      }
      if (char === "$") {
        const part = this.#dollar(false);
        if (part !== undefined) {
          flush();
          parts.push(part);
        } else {
          text += "$";
          this.#pos += 1;
        }
        continue;
      }
      if (char === "`") {
        flush();
        parts.push({ kind: "command", source: this.#backquote(), quoted: false });
        continue;
      }
      if (char === "~" && parts.length === 0 && text === "") {
        const next = src[this.#pos + 1];
        if (next === undefined || next === "/" || WORD_END.test(next)) {
          parts.push({ kind: "tilde" });
          this.#pos += 1;
          continue;
        }
      }
      text += char;
      this.#pos += 1;
    }
    flush();
    return parts;
  }

  /** Text inside double quotes (up to the closing `"`) or a whole here-document body. */
  #quoted(mode: "dquote" | "heredoc"): WordPart[] {
    const src = this.#src;
    const parts: WordPart[] = [];
    let text = "";
    const flush = (): void => {
      if (text !== "") parts.push({ kind: "text", text, quoted: true });
      text = "";
    };
    const escapes = mode === "dquote" ? '$`"\\\n' : "$`\\\n";
    for (;;) {
      if (this.#pos >= src.length) {
        if (mode === "dquote") incomplete("unterminated quote");
        break;
      }
      const char = src[this.#pos] as string;
      if (mode === "dquote" && char === '"') {
        this.#pos += 1;
        break;
      }
      if (char === "\\") {
        const next = src[this.#pos + 1];
        if (next !== undefined && escapes.includes(next)) {
          if (next !== "\n") text += next;
          this.#pos += 2;
          continue;
        }
        text += char;
        this.#pos += 1;
        continue;
      }
      if (char === "$") {
        const part = this.#dollar(true);
        if (part !== undefined) {
          flush();
          parts.push(part);
        } else {
          text += "$";
          this.#pos += 1;
        }
        continue;
      }
      if (char === "`") {
        flush();
        parts.push({ kind: "command", source: this.#backquote(), quoted: true });
        continue;
      }
      text += char;
      this.#pos += 1;
    }
    flush();
    if (parts.length === 0) parts.push({ kind: "text", text: "", quoted: true });
    return parts;
  }

  #dollar(quoted: boolean): WordPart | undefined {
    const src = this.#src;
    const next = src[this.#pos + 1];
    if (next === "(") {
      if (src[this.#pos + 2] === "(") unsupported("arithmetic expansion $((...))");
      this.#pos += 2;
      return { kind: "command", source: this.#balanced(), quoted };
    }
    if (next === "{") {
      const end = src.indexOf("}", this.#pos + 2);
      if (end === -1) incomplete("missing }");
      const name = src.slice(this.#pos + 2, end);
      if (!/^(?:[A-Za-z_][A-Za-z0-9_]*|[?$!#0-9])$/.test(name)) unsupported(`parameter expansion \${${name}}`);
      this.#pos = end + 1;
      return { kind: "param", name, quoted };
    }
    if (next !== undefined && /[A-Za-z_]/.test(next)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(this.#pos + 1)) as RegExpExecArray;
      this.#pos += 1 + match[0].length;
      return { kind: "param", name: match[0], quoted };
    }
    if (next !== undefined && /[?$!#0-9]/.test(next)) {
      this.#pos += 2;
      return { kind: "param", name: next, quoted };
    }
    return undefined;
  }

  /** The source of `$(...)`, from after `$(` through its matching `)`, which it consumes. */
  #balanced(): string {
    const src = this.#src;
    const start = this.#pos;
    let depth = 1;
    while (this.#pos < src.length) {
      const char = src[this.#pos] as string;
      if (char === "\\") {
        this.#pos += 2;
        continue;
      }
      if (char === "'") {
        const end = src.indexOf("'", this.#pos + 1);
        if (end === -1) incomplete("unterminated quote");
        this.#pos = end + 1;
        continue;
      }
      if (char === '"') {
        this.#pos += 1;
        while (this.#pos < src.length && src[this.#pos] !== '"') this.#pos += src[this.#pos] === "\\" ? 2 : 1;
        if (this.#pos >= src.length) incomplete("unterminated quote");
        this.#pos += 1;
        continue;
      }
      if (char === "(") depth += 1;
      if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          this.#pos += 1;
          return src.slice(start, this.#pos - 1);
        }
      }
      this.#pos += 1;
    }
    return incomplete("missing ) in $(...)");
  }

  #backquote(): string {
    const src = this.#src;
    this.#pos += 1;
    let text = "";
    for (;;) {
      const char = src[this.#pos];
      if (char === undefined) incomplete("unterminated backquote");
      if (char === "`") {
        this.#pos += 1;
        return text;
      }
      if (char === "\\" && "$`\\".includes(src[this.#pos + 1] ?? "x")) {
        text += src[this.#pos + 1];
        this.#pos += 2;
        continue;
      }
      text += char;
      this.#pos += 1;
    }
  }

  /** The delimiter word after `<<`: any quoting in it turns expansion off for the body. */
  #delimiter(strip: boolean): MutableHeredoc {
    const src = this.#src;
    while (src[this.#pos] === " " || src[this.#pos] === "\t") this.#pos += 1;
    let delimiter = "";
    let quoted = false;
    while (this.#pos < src.length && !WORD_END.test(src[this.#pos] as string)) {
      const char = src[this.#pos] as string;
      if (char === "'" || char === '"') {
        const end = src.indexOf(char, this.#pos + 1);
        if (end === -1) incomplete("unterminated quote");
        delimiter += src.slice(this.#pos + 1, end);
        quoted = true;
        this.#pos = end + 1;
        continue;
      }
      if (char === "\\" && this.#pos + 1 < src.length) {
        delimiter += src[this.#pos + 1];
        quoted = true;
        this.#pos += 2;
        continue;
      }
      delimiter += char;
      this.#pos += 1;
    }
    if (delimiter === "") throw new ShellSyntaxError("missing here-document delimiter");
    const heredoc: MutableHeredoc = { body: [], delimiter, strip, expand: !quoted };
    this.#pending.push(heredoc);
    return heredoc;
  }

  /** Reads the bodies of the here-documents the line just ended named, in order. */
  #readHeredocs(): void {
    const src = this.#src;
    const pending = this.#pending;
    this.#pending = [];
    for (const heredoc of pending) {
      let body = "";
      for (;;) {
        if (this.#pos >= src.length) {
          this.#pending = pending.slice(pending.indexOf(heredoc));
          return;
        }
        const newline = src.indexOf("\n", this.#pos);
        const end = newline === -1 ? src.length : newline;
        let line = src.slice(this.#pos, end);
        this.#pos = newline === -1 ? src.length : newline + 1;
        if (heredoc.strip) line = line.replace(/^\t+/, "");
        if (line === heredoc.delimiter) break;
        body += `${line}\n`;
      }
      heredoc.body = heredoc.expand ? new Lexer(body).heredocBody() : [{ kind: "text", text: body, quoted: true }];
    }
  }
}

/** Parses a command line, which may span lines (here-documents, `\` continuations). */
export function parseCommandLine(input: string): CommandList[] {
  const tokens = new Lexer(input).tokens();
  const lists: CommandList[] = [];
  let steps: CommandStep[] = [];
  let words: Word[] = [];
  let redirections: Redirection[] = [];
  let op: CommandOp = null;
  let listStart: number | undefined;
  let listEnd = 0;

  const endStep = (): boolean => {
    if (words.length === 0 && redirections.length === 0) return false;
    steps.push({ op, words, redirections });
    words = [];
    redirections = [];
    return true;
  };
  const endList = (background: boolean): void => {
    lists.push({ steps, background, text: input.slice(listStart ?? 0, listEnd).trim() });
    steps = [];
    op = null;
    listStart = undefined;
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as Token;
    if (token.kind === "word") {
      listStart ??= token.start;
      listEnd = token.end;
      words.push(token.word);
      continue;
    }
    if (REDIRECTIONS.has(token.op)) {
      listStart ??= token.start;
      listEnd = token.end;
      if (token.heredoc !== undefined) {
        if (token.fd !== undefined && token.fd !== 0) unsupported(`here-documents on descriptor ${token.fd}`);
        // The lexer read every body before parsing starts.
        redirections.push({ kind: "heredoc", body: token.heredoc.body });
        continue;
      }
      const target = tokens[index + 1];
      if (target?.kind !== "word") {
        if (target === undefined) incomplete(`missing target after ${token.op}`);
        throw new ShellSyntaxError(`missing redirect target after ${token.op}`);
      }
      index += 1;
      listEnd = target.end;
      redirections.push(redirection(token.op, token.fd, target.word));
      continue;
    }
    if (token.op === "|" || token.op === "&&" || token.op === "||") {
      if (!endStep()) throw new ShellSyntaxError("missing command");
      op = token.op;
      listEnd = token.end;
      const next = tokens.slice(index + 1).find((candidate) => !(candidate.kind === "op" && candidate.op === "\n"));
      if (next === undefined) incomplete(`missing command after ${token.op}`);
      // A newline after |, && or || continues the list, as in sh.
      while (tokens[index + 1]?.kind === "op" && (tokens[index + 1] as { op: string }).op === "\n") index += 1;
      continue;
    }
    // ;, & or a newline ends the list.
    const ended = endStep();
    if (!ended && steps.length === 0) {
      if (token.op === "\n") continue;
      throw new ShellSyntaxError(`missing command before ${token.op}`);
    }
    if (!ended) throw new ShellSyntaxError("missing command");
    endList(token.op === "&");
  }
  if (endStep() || steps.length > 0) endList(false);
  return lists;
}

function redirection(op: string, fd: number | undefined, target: WordPart[]): Redirection {
  if (op === "&>" || op === "&>>") return { kind: "both", op: op === "&>" ? ">" : ">>", target };
  if (op === "<<<") return { kind: "herestring", target };
  if (op === ">&") {
    const [part] = target;
    const to = target.length === 1 && part?.kind === "text" && !part.quoted ? part.text : undefined;
    const from = fd ?? 1;
    if ((to === "1" || to === "2") && (from === 1 || from === 2))
      return { kind: "dup", fd: from, to: to === "1" ? 1 : 2 };
    if (to === undefined || /^[0-9]+$/.test(to)) unsupported(`descriptor duplication ${from}>&${to ?? "…"}`);
    if (fd !== undefined) unsupported(`descriptor duplication ${from}>&${to}`);
    return { kind: "both", op: ">", target };
  }
  const descriptor = fd ?? (op === "<" ? 0 : 1);
  if (descriptor > 2) unsupported(`redirections on descriptor ${descriptor}`);
  if (op === "<" && descriptor !== 0) unsupported(`input redirection on descriptor ${descriptor}`);
  if (op !== "<" && descriptor === 0) unsupported("output redirection on descriptor 0");
  return { kind: "file", fd: descriptor as 0 | 1 | 2, op: op as ">" | ">>" | "<", target };
}

/** True when the line ends inside a quote, a here-document, `$(...)`, a trailing `|`/`&&`/`||` or `\`. */
export function commandLineIncomplete(input: string): boolean {
  try {
    parseCommandLine(input);
    return false;
  } catch (error) {
    return error instanceof IncompleteCommandError;
  }
}
