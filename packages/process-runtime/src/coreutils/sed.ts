import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { bin, utf8Bin } from "./lib/bytes.ts";
import { errnoOf, strerror } from "./lib/errors.ts";
import { closeInput, lines, openInput, Output, readAll } from "./lib/io.ts";
import { Matcher, parseRegex, RegexError } from "./lib/regex.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, open: O, mode: MODE } = SYSCALL_FLAGS;

/** A regex in a script; `undefined` matcher means the empty regex, which reuses the last one used. */
type Pattern = { readonly matcher: Matcher | undefined };

type Address =
  | { readonly kind: "line"; readonly line: number }
  | { readonly kind: "last" }
  | { readonly kind: "zero" }
  | { readonly kind: "step"; readonly first: number; readonly step: number }
  | ({ readonly kind: "regex" } & Pattern);

type RangeEnd =
  | Address
  | { readonly kind: "plus"; readonly count: number }
  | { readonly kind: "multiple"; readonly of: number };

type Part =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "group"; readonly group: number }
  | { readonly kind: "case"; readonly to: "U" | "L" | "E" | "u" | "l" };

type Substitute = Pattern & {
  readonly name: "s";
  readonly replacement: readonly Part[];
  readonly global: boolean;
  readonly nth: number;
  readonly print: boolean;
  readonly write: Writer | undefined;
};

type Body =
  | { readonly name: "{"; end: number }
  | { readonly name: "}" }
  | { readonly name: ":"; readonly label: string }
  | { readonly name: "b" | "t" | "T"; readonly label: string; target: number }
  | Substitute
  | { readonly name: "y"; readonly map: ReadonlyMap<string, string> }
  | { readonly name: "a" | "i" | "c"; readonly text: string }
  | { readonly name: "r" | "R" | "w" | "W"; readonly file: string; readonly writer: Writer | undefined }
  | { readonly name: "q" | "Q"; readonly status: number }
  | { readonly name: "l"; readonly width: number | undefined }
  | { readonly name: "=" | "d" | "D" | "g" | "G" | "h" | "H" | "x" | "n" | "N" | "p" | "P" | "z" | "F" };

type Command = Body & {
  readonly first: Address | undefined;
  readonly last: RangeEnd | undefined;
  readonly negate: boolean;
  /** Range state: inside the range, and where a `+N` range ends. */
  active: boolean;
  endLine: number;
};

/** Where an error in the script is: GNU names the `-e` expression and char, or the file and line. */
type Source = {
  readonly start: number;
  readonly text: string;
  readonly where:
    | { readonly kind: "expression"; readonly index: number }
    | { readonly kind: "file"; readonly name: string };
};

class ScriptError extends Error {
  readonly status: number;

  constructor(message: string, status = 1) {
    super(message);
    this.status = status;
  }
}

/** Output that remembers a line written without its newline, and supplies it before anything else, as GNU sed does. */
class Sink {
  readonly out: Output;
  missing = false;

  constructor(out: Output) {
    this.out = out;
  }

  write(text: string): void {
    if (text === "") return;
    if (this.missing) this.out.bin("\n");
    this.missing = false;
    this.out.bin(text);
  }

  line(text: string, newline: boolean, eol: string): void {
    this.write(text + (newline ? eol : ""));
    if (!newline) this.missing = true;
  }
}

/** A `w` file, opened (and truncated) when the script is parsed, as GNU opens them. */
type Writer = { readonly path: string; readonly sink: Sink };

const COMMANDS = "{}:btTsyaicrRwWqQl=dDgGhHxnNpPzF#v";
const NO_ADDRESS = new Set([":", "}", "#"]);
const ONE_ADDRESS = new Set(["q", "Q"]);

/** The script parser: one pass over the joined `-e`/`-f` text, positions counted as GNU counts them. */
class Parser {
  readonly text: string;
  readonly sources: readonly Source[];
  readonly extended: boolean;
  readonly writers: Map<string, Writer>;
  readonly openWriter: (path: string) => Writer;
  readonly sandbox: boolean;
  at = 0;
  readonly commands: Command[] = [];

  constructor(
    sources: readonly Source[],
    extended: boolean,
    sandbox: boolean,
    writers: Map<string, Writer>,
    openWriter: (path: string) => Writer
  ) {
    this.sources = sources;
    this.sandbox = sandbox;
    this.text = sources.map((source) => source.text).join("\n");
    this.extended = extended;
    this.writers = writers;
    this.openWriter = openWriter;
  }

  fail(message: string): never {
    const position = this.at;
    const source =
      [...this.sources].reverse().find((candidate) => candidate.start <= Math.max(0, position - 1)) ?? this.sources[0];
    if (source === undefined) throw new ScriptError(message);
    if (source.where.kind === "file") {
      const line = this.text.slice(source.start, Math.max(source.start, position - 1)).split("\n").length;
      throw new ScriptError(`file ${source.where.name} line ${line}: ${message}`);
    }
    throw new ScriptError(
      `-e expression #${source.where.index}, char ${Math.min(position, source.start + source.text.length + 1) - source.start}: ${message}`
    );
  }

  peek(): string | undefined {
    return this.text[this.at];
  }

  next(): string | undefined {
    const char = this.text[this.at];
    if (char !== undefined) this.at += 1;
    return char;
  }

  skipSpaces(): void {
    while (this.peek() === " " || this.peek() === "\t") this.at += 1;
  }

  number(): number | undefined {
    const found = /^\d+/.exec(this.text.slice(this.at));
    if (found === null) return undefined;
    this.at += found[0].length;
    return Number(found[0]);
  }

  /** Text up to the unescaped `delimiter`, with `\delimiter` unescaped and `\n` (as newline escape) kept for the regex parser. */
  delimited(delimiter: string, what: string, regex: boolean): string {
    let body = "";
    for (;;) {
      const char = this.next();
      if (char === undefined) this.fail(what);
      if (char === delimiter) return body;
      if (char === "\n" && regex) this.fail(what);
      if (char === "\\") {
        const escaped = this.next();
        if (escaped === undefined) this.fail(what);
        if (escaped === delimiter) body += delimiter;
        else if (escaped === "\n" && regex) body += "\\n";
        else body += `\\${escaped}`;
        continue;
      }
      body += char;
    }
  }

  regex(body: string, icase: boolean, multiline: boolean): Pattern {
    if (body === "") return { matcher: undefined };
    try {
      return {
        matcher: new Matcher(
          parseRegex(utf8Bin(body), { extended: this.extended, icase, escapes: true }),
          "none",
          multiline
        )
      };
    } catch (error) {
      if (!(error instanceof RegexError)) throw error;
      if (error.message.startsWith("character class syntax")) throw new ScriptError(error.message, 4);
      return this.fail(error.message);
    }
  }

  address(): Address | undefined {
    const char = this.peek();
    if (char !== undefined && char >= "0" && char <= "9") {
      const line = this.number() as number;
      if (this.peek() === "~") {
        this.at += 1;
        const step = this.number() ?? 0;
        return { kind: "step", first: line, step };
      }
      return line === 0 ? { kind: "zero" } : { kind: "line", line };
    }
    if (char === "$") {
      this.at += 1;
      return { kind: "last" };
    }
    if (char === "/" || char === "\\") {
      this.at += 1;
      let delimiter = "/";
      if (char === "\\") {
        const custom = this.next();
        if (custom === undefined || custom === "\n" || custom === "\\") this.fail("unexpected `,'");
        delimiter = custom;
      }
      const body = this.delimited(delimiter, "unterminated address regex", true);
      let icase = false;
      let multiline = false;
      for (;;) {
        if (this.peek() === "I") icase = true;
        else if (this.peek() === "M") multiline = true;
        else break;
        this.at += 1;
      }
      return { kind: "regex", ...this.regex(body, icase, multiline) };
    }
    return undefined;
  }

  rangeEnd(): RangeEnd {
    const char = this.peek();
    if (char === "+" || char === "~") {
      this.at += 1;
      const count = this.number();
      if (count === undefined) this.fail("expected newer version of sed");
      return char === "+" ? { kind: "plus", count } : { kind: "multiple", of: count };
    }
    const end = this.address();
    if (end === undefined) this.fail("unexpected `,'");
    if (end.kind === "zero") this.fail("invalid usage of line address 0");
    return end;
  }

  /** The end of a command: spaces, then `;`, newline, `#`, `}` or the end. */
  end(): void {
    this.skipSpaces();
    const char = this.peek();
    if (char === undefined || char === "\n" || char === ";") {
      if (char !== undefined) this.at += 1;
      return;
    }
    if (char === "#" || char === "}") return;
    this.at += 1;
    this.fail("extra characters after command");
  }

  label(): string {
    this.skipSpaces();
    let label = "";
    while (this.peek() !== undefined && this.peek() !== "\n" && this.peek() !== ";") label += this.next();
    if (this.peek() !== undefined) this.at += 1;
    return label.trimEnd();
  }

  fileName(): string {
    this.skipSpaces();
    let name = "";
    while (this.peek() !== undefined && this.peek() !== "\n") name += this.next();
    if (this.peek() === "\n") this.at += 1;
    return name;
  }

  /** `a`, `i`, `c` text: GNU's one-liner (`a text`) or POSIX's (`a\` newline text), backslash-newline continuing. */
  textArgument(): string {
    this.skipSpaces();
    if (this.peek() === "\\") {
      this.at += 1;
      if (this.peek() === "\n") this.at += 1;
    } else if (this.peek() === undefined || this.peek() === "\n") this.fail(`expected \\ after \`a', \`c' or \`i'`);
    let text = "";
    for (;;) {
      const char = this.next();
      if (char === undefined || char === "\n") break;
      if (char === "\\") {
        const escaped = this.next();
        if (escaped === undefined) break;
        text += escaped;
        continue;
      }
      text += char;
    }
    return `${utf8Bin(text)}\n`;
  }

  replacement(body: string): Part[] {
    const parts: Part[] = [];
    let text = "";
    const flush = () => {
      if (text !== "") parts.push({ kind: "text", text });
      text = "";
    };
    for (let at = 0; at < body.length; at += 1) {
      const char = body[at] as string;
      if (char === "&") {
        flush();
        parts.push({ kind: "group", group: 0 });
        continue;
      }
      if (char !== "\\") {
        text += char;
        continue;
      }
      at += 1;
      const next = body[at];
      if (next === undefined) break;
      if (next >= "0" && next <= "9") {
        flush();
        parts.push({ kind: "group", group: Number(next) });
      } else if ("ULEul".includes(next)) {
        flush();
        parts.push({ kind: "case", to: next as "U" | "L" | "E" | "u" | "l" });
      } else if (next === "n") text += "\n";
      else if (next === "\n") text += "\n";
      else {
        const simple: Readonly<Record<string, string>> = { t: "\t", f: "\f", v: "\v", a: "\x07", r: "\r" };
        const radix = next === "d" ? 10 : next === "o" ? 8 : next === "x" ? 16 : undefined;
        if (simple[next] !== undefined) text += simple[next];
        else if (next === "c" && body[at + 1] !== undefined) {
          at += 1;
          text += String.fromCharCode(((body.charCodeAt(at) & ~32) ^ 64) & 0xff);
        } else if (radix !== undefined) {
          const width = radix === 16 ? 2 : 3;
          let digits = "";
          while (
            digits.length < width &&
            body[at + 1] !== undefined &&
            !Number.isNaN(parseInt(body[at + 1] as string, radix))
          ) {
            at += 1;
            digits += body[at];
          }
          text += digits === "" ? next : String.fromCharCode(parseInt(digits, radix) & 0xff);
        } else text += next;
      }
    }
    flush();
    return parts;
  }

  substitute(): Substitute {
    const delimiter = this.next();
    if (delimiter === undefined || delimiter === "\n" || delimiter === "\\") this.fail("unterminated `s' command");
    const regexBody = this.delimited(delimiter, "unterminated `s' command", true);
    const replacementBody = this.delimited(delimiter, "unterminated `s' command", false);
    let global = false;
    let nth: number | undefined;
    let print = false;
    let icase = false;
    let multiline = false;
    let write: Writer | undefined;
    for (;;) {
      const char = this.peek();
      if (char === "g") {
        if (global) {
          this.at += 1;
          this.fail("multiple `g' options to `s' command");
        }
        global = true;
      } else if (char === "p") {
        if (print) {
          this.at += 1;
          this.fail("multiple `p' options to `s' command");
        }
        print = true;
      } else if (char === "i" || char === "I") icase = true;
      else if (char === "m" || char === "M") multiline = true;
      else if (char !== undefined && char >= "0" && char <= "9") {
        if (nth !== undefined) {
          this.at += 1;
          this.fail("multiple number options to `s' command");
        }
        nth = this.number() as number;
        if (nth === 0) this.fail("number option to `s' command may not be zero");
        continue;
      } else if (char === "w") {
        this.at += 1;
        if (this.sandbox) this.fail("e/r/w commands disabled in sandbox mode");
        const path = this.fileName();
        write = this.writer(path);
        break;
      } else break;
      this.at += 1;
    }
    if (write === undefined) {
      const char = this.peek();
      if (
        char !== undefined &&
        char !== "\n" &&
        char !== ";" &&
        char !== " " &&
        char !== "\t" &&
        char !== "}" &&
        char !== "#"
      ) {
        this.at += 1;
        this.fail("unknown option to `s'");
      }
    }
    const pattern = this.regex(regexBody, icase, multiline);
    const replacement = this.replacement(utf8Bin(replacementBody));
    const groups = pattern.matcher?.regex.groups;
    if (groups !== undefined) {
      for (const part of replacement)
        if (part.kind === "group" && part.group > groups)
          this.fail(`invalid reference \\${part.group} on \`s' command's RHS`);
    }
    if (write === undefined) this.end();
    return { name: "s", ...pattern, replacement, global, nth: nth ?? 1, print, write };
  }

  writer(path: string): Writer {
    if (path === "") this.fail("missing filename in r/R/w/W commands");
    let writer = this.writers.get(path);
    if (writer === undefined) {
      writer = this.openWriter(path);
      this.writers.set(path, writer);
    }
    return writer;
  }

  transliterate(): Body {
    const delimiter = this.next();
    if (delimiter === undefined || delimiter === "\n" || delimiter === "\\") this.fail("unterminated `y' command");
    const unescape = (body: string) => {
      let result = "";
      for (let at = 0; at < body.length; at += 1) {
        if (body[at] === "\\") {
          at += 1;
          const next = body[at];
          if (next === "n") result += "\n";
          else if (next === "\\") result += "\\";
          else if (next === "t") result += "\t";
          else this.fail("unknown option to `s'");
        } else result += body[at];
      }
      return utf8Bin(result);
    };
    const from = unescape(this.delimited(delimiter, "unterminated `y' command", false));
    const to = unescape(this.delimited(delimiter, "unterminated `y' command", false));
    if (from.length !== to.length) this.fail("strings for `y' command are different lengths");
    const map = new Map<string, string>();
    for (let at = 0; at < from.length; at += 1) map.set(from[at] as string, to[at] as string);
    this.end();
    return { name: "y", map };
  }

  body(name: string): Body {
    switch (name) {
      case "{":
        return { name: "{", end: -1 };
      case "}":
        this.end();
        return { name: "}" };
      case ":": {
        const label = this.label();
        if (label === "") this.fail('":" lacks a label');
        return { name: ":", label };
      }
      case "b":
      case "t":
      case "T":
        return { name, label: this.label(), target: -1 };
      case "s":
        return this.substitute();
      case "y":
        return this.transliterate();
      case "a":
      case "i":
      case "c":
        return { name, text: this.textArgument() };
      case "r":
      case "R": {
        const file = this.fileName();
        if (file === "") this.fail("missing filename in r/R/w/W commands");
        return { name, file, writer: undefined };
      }
      case "w":
      case "W": {
        const file = this.fileName();
        return { name, file, writer: this.writer(file) };
      }
      case "q":
      case "Q": {
        this.skipSpaces();
        const status = this.number() ?? 0;
        this.end();
        return { name, status };
      }
      case "l": {
        this.skipSpaces();
        const width = this.number();
        this.end();
        return { name: "l", width };
      }
      default:
        this.end();
        return { name: name as "=" };
    }
  }

  parse(): Command[] {
    const blocks: number[] = [];
    for (;;) {
      while (this.peek() !== undefined && /[\s;]/.test(this.peek() as string)) this.at += 1;
      if (this.peek() === undefined) break;
      if (this.peek() === "#") {
        while (this.peek() !== undefined && this.peek() !== "\n") this.at += 1;
        continue;
      }
      const first = this.address();
      let last: RangeEnd | undefined;
      if (first !== undefined) {
        this.skipSpaces();
        if (this.peek() === ",") {
          this.at += 1;
          this.skipSpaces();
          last = this.rangeEnd();
        }
      }
      this.skipSpaces();
      let negate = false;
      if (this.peek() === "!") {
        this.at += 1;
        negate = true;
        while (this.peek() === " " || this.peek() === "\t" || this.peek() === "!") {
          if (this.peek() === "!") {
            this.at += 1;
            this.fail("multiple `!'s");
          }
          this.at += 1;
        }
      }
      const name = this.next();
      if (name === undefined || name === "\n" || name === ";") this.fail("missing command");
      if (!COMMANDS.includes(name)) this.fail(`unknown command: \`${name}'`);
      if (first?.kind === "zero" && (last === undefined || last.kind !== "regex"))
        this.fail("invalid usage of line address 0");
      if (this.sandbox && "rRwW".includes(name)) this.fail("e/r/w commands disabled in sandbox mode");
      if (first !== undefined && NO_ADDRESS.has(name))
        this.fail(
          name === "}"
            ? "unexpected `}'"
            : name === "#"
              ? "comments don't accept any addresses"
              : ": doesn't want any addresses"
        );
      if (last !== undefined && ONE_ADDRESS.has(name)) this.fail("command only uses one address");
      if (name === "#") {
        while (this.peek() !== undefined && this.peek() !== "\n") this.at += 1;
        continue;
      }
      if (name === "v") {
        this.label();
        continue;
      }
      if (name === "}" && blocks.length === 0) this.fail("unexpected `}'");
      const body = this.body(name);
      const command = { ...body, first, last, negate, active: false, endLine: 0 } as Command;
      if (command.name === "{") blocks.push(this.commands.length);
      if (command.name === "}") {
        const open = this.commands[blocks.pop() as number] as Command & { name: "{" };
        open.end = this.commands.length;
      }
      this.commands.push(command);
    }
    if (blocks.length > 0) throw new ScriptError("-e expression #1, char 0: unmatched `{'");
    const labels = new Map<string, number>();
    this.commands.forEach((command, index) => {
      if (command.name === ":") {
        if (labels.has(command.label))
          throw new ScriptError(`-e expression #1, char 0: duplicate label \`${command.label}'`);
        labels.set(command.label, index);
      }
    });
    for (const command of this.commands) {
      if (command.name !== "b" && command.name !== "t" && command.name !== "T") continue;
      if (command.label === "") command.target = this.commands.length;
      else {
        const target = labels.get(command.label);
        if (target === undefined) throw new ScriptError(`can't find label for jump to \`${command.label}'`, 4);
        command.target = target;
      }
    }
    return this.commands;
  }
}

/** One input line: its text and whether a newline (or NUL with -z) ended it. */
type Line = { readonly text: string; readonly newline: boolean };

/** Lines from the input files in turn, one line of lookahead so `$` is known. */
class Input {
  readonly run: Run;
  readonly files: readonly string[];
  readonly eol: string;
  fileIndex = -1;
  name = "-";
  #lines: Generator<string> | undefined;
  #fd = -1;
  #ahead: (Line & { readonly name: string }) | undefined;
  /** Whether lookahead stops at the end of the current file (-s, -i). */
  readonly separate: boolean;
  /** Called when a new file starts being read (for -i). */
  onFile: ((name: string) => void) | undefined;
  failed = false;

  constructor(run: Run, files: readonly string[], eol: string, separate: boolean) {
    this.run = run;
    this.files = files;
    this.eol = eol;
    this.separate = separate;
  }

  /** The next raw line from the open file, opening following files as needed; `crossFiles` false stops at a file's end. */
  #read(crossFiles: boolean): (Line & { readonly name: string }) | undefined {
    for (;;) {
      if (this.#lines !== undefined) {
        const next = this.#lines.next();
        if (!next.done) {
          const value = next.value;
          const newline = value.endsWith(this.eol);
          return { text: newline ? value.slice(0, -1) : value, newline, name: this.files[this.fileIndex] as string };
        }
        closeInput(this.run.sys, this.#fd);
        this.#lines = undefined;
        if (!crossFiles) return undefined;
      }
      if (this.fileIndex + 1 >= this.files.length) return undefined;
      this.fileIndex += 1;
      const file = this.files[this.fileIndex] as string;
      try {
        this.#fd = openInput(this.run.sys, file);
        if (this.#fd !== 0 && (this.run.sys.fstat(this.#fd).st_mode & MODE.S_IFMT) === MODE.S_IFDIR)
          this.run.fail(`read error on ${file}: Is a directory`, 4);
        this.#lines = lines(this.run.sys, this.#fd, this.eol);
      } catch (error) {
        if (errnoOf(error) === undefined) throw error;
        this.run.error(`can't read ${file}: ${strerror(error)}`, 2);
        this.failed = true;
      }
    }
  }

  /** The next line, or undefined at the end of all input. */
  next(): Line | undefined {
    const line = this.#ahead ?? this.#readStarting();
    this.#ahead = undefined;
    if (line !== undefined) this.name = line.name;
    return line;
  }

  #readStarting(): (Line & { readonly name: string }) | undefined {
    const before = this.fileIndex;
    const line = this.#read(true);
    if (line !== undefined && this.fileIndex !== before) this.onFile?.(line.name);
    return line;
  }

  /** Whether the line just read was the last (of all input, or of its file with -s). */
  isLast(): boolean {
    if (this.#ahead !== undefined) return this.separate && this.#ahead.name !== this.name;
    if (this.separate) {
      const ahead = this.#read(false);
      if (ahead === undefined) return true;
      this.#ahead = ahead;
      return false;
    }
    const ahead = this.#readStarting();
    if (ahead === undefined) return true;
    this.#ahead = ahead;
    return false;
  }

  /** With -s/-i, whether another file follows the one just finished. */
  hasMoreFiles(): boolean {
    return this.#ahead !== undefined || this.fileIndex + 1 < this.files.length;
  }
}

function escapeForL(text: string, width: number): string {
  const names: Readonly<Record<string, string>> = {
    "\\": "\\\\",
    "\x07": "\\a",
    "\b": "\\b",
    "\f": "\\f",
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
    "\v": "\\v"
  };
  let out = "";
  let column = 0;
  for (const char of text) {
    const code = char.charCodeAt(0);
    const piece = names[char] ?? (code < 32 || code >= 127 ? `\\${code.toString(8).padStart(3, "0")}` : char);
    if (width > 1 && column + piece.length > width - 1) {
      out += "\\\n";
      column = 0;
    }
    out += piece;
    column += piece.length;
  }
  return `${out}$\n`;
}

/** The replacement for one match, with GNU's case conversions. */
function replace(parts: readonly Part[], whole: string, groups: readonly (string | undefined)[]): string {
  let out = "";
  let mode: "U" | "L" | "E" = "E";
  let once: "u" | "l" | undefined;
  const add = (text: string) => {
    if (text === "") return;
    let converted = mode === "U" ? text.toUpperCase() : mode === "L" ? text.toLowerCase() : text;
    if (once !== undefined) {
      const head = converted[0] as string;
      converted = (once === "u" ? head.toUpperCase() : head.toLowerCase()) + converted.slice(1);
      once = undefined;
    }
    out += converted;
  };
  for (const part of parts) {
    if (part.kind === "text") add(part.text);
    else if (part.kind === "group") add(part.group === 0 ? whole : (groups[part.group - 1] ?? ""));
    else if (part.to === "u" || part.to === "l") once = part.to;
    else {
      mode = part.to;
      once = undefined;
    }
  }
  return out;
}

export default utility({
  name: "sed",
  usage: "[OPTION]... {script-only-if-no-other-script} [input-file]...",
  summary:
    "Stream editor for filtering and transforming text. Lines are bytes in the C locale: regex '.' and brackets match single bytes, case folding is ASCII only. Commands: s y a i c d D p P n N g G h H x b t T : { } = l q Q r R w W z F.",
  options: [
    { key: "n", short: "n", long: "quiet", help: "suppress automatic printing of pattern space" },
    { key: "n", long: "silent", help: "same as --quiet" },
    {
      key: "e",
      short: "e",
      long: "expression",
      arg: "required",
      value: "script",
      help: "add the script to the commands to be executed"
    },
    {
      key: "f",
      short: "f",
      long: "file",
      arg: "required",
      value: "script-file",
      help: "add the contents of script-file to the commands to be executed"
    },
    {
      key: "i",
      short: "i",
      long: "in-place",
      arg: "optional",
      value: "SUFFIX",
      help: "edit files in place (makes backup if SUFFIX supplied)"
    },
    {
      key: "l",
      short: "l",
      long: "line-length",
      arg: "required",
      value: "N",
      help: "specify the desired line-wrap length for the `l' command"
    },
    { key: "E", short: "E", long: "regexp-extended", help: "use extended regular expressions in the script" },
    { key: "E", short: "r", help: "same as -E" },
    {
      key: "s",
      short: "s",
      long: "separate",
      help: "consider files as separate rather than as a single continuous long stream"
    },
    { key: "sandbox", long: "sandbox", help: "operate in sandbox mode (disable r/R/w/W commands)" },
    { key: "u", short: "u", long: "unbuffered", help: "flush the output buffers more often" },
    { key: "z", short: "z", long: "null-data", help: "separate lines by NUL characters" }
  ],
  main(run) {
    const { options, sys } = run;
    const operands = [...run.operands];
    const sources: Source[] = [];
    let start = 0;
    let expressions = 0;
    const add = (text: string, where: Source["where"]) => {
      sources.push({ start, text, where });
      start += text.length + 1;
    };
    for (const [key, value = ""] of options.given) {
      if (key === "e") add(value, { kind: "expression", index: (expressions += 1) });
      else if (key === "f") {
        try {
          const fd = openInput(sys, value);
          const text = bin(readAll(sys, fd));
          closeInput(sys, fd);
          add(text.endsWith("\n") ? text.slice(0, -1) : text, { kind: "file", name: value });
        } catch (error) {
          return run.fail(`couldn't open file ${value}: ${strerror(error)}`, 4);
        }
      }
    }
    if (sources.length === 0) {
      const script = operands.shift();
      if (script === undefined) return run.usage();
      add(script, { kind: "expression", index: 1 });
    }
    const quiet = options.has("n") || /^#n(\n|$)/.test(sources[0]?.text ?? "");
    const inPlace = options.has("i");
    const suffix = options.value("i") ?? "";
    const separate = inPlace || options.has("s");
    const eol = options.has("z") ? "\0" : "\n";
    const lineLength = options.has("l") ? Number(options.value("l")) : 70;
    if (!Number.isInteger(lineLength) || lineLength < 0)
      return run.fail(`invalid line length: ${options.value("l") ?? ""}`, 1);
    const stdout = new Sink(run.out);
    if (options.has("u")) run.out.line = true;

    const writers = new Map<string, Writer>();
    const openWriter = (path: string): Writer => {
      if (path === "/dev/stdout") return { path, sink: stdout };
      if (path === "/dev/stderr") return { path, sink: new Sink(new Output(sys, 2)) };
      let fd: number;
      try {
        fd = sys.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o666);
      } catch (error) {
        throw new ScriptError(`couldn't open file ${path}: ${strerror(error)}`, 4);
      }
      return { path, sink: new Sink(new Output(sys, fd)) };
    };
    let commands: Command[];
    try {
      commands = new Parser(sources, options.has("E"), options.has("sandbox"), writers, openWriter).parse();
    } catch (error) {
      if (error instanceof ScriptError) return run.fail(error.message, error.status);
      throw error;
    }

    if (inPlace && operands.length === 0) return run.fail("no input files", 1);
    const input = new Input(run, operands.length === 0 ? ["-"] : operands, eol, separate);
    let sink = stdout;
    let pendingInPlace:
      | { readonly file: string; readonly temp: string; readonly out: Output; readonly fd: number }
      | undefined;
    const finishInPlace = () => {
      if (pendingInPlace === undefined) return;
      const { file, temp, out, fd } = pendingInPlace;
      out.flush();
      sys.close(fd);
      if (suffix !== "") {
        const slash = file.lastIndexOf("/");
        const dir = file.slice(0, slash + 1);
        const base = file.slice(slash + 1);
        const backup = suffix.includes("*") ? suffix.replaceAll("*", base) : `${base}${suffix}`;
        sys.renameat2(AT.AT_FDCWD, file, AT.AT_FDCWD, backup.includes("/") ? backup : `${dir}${backup}`, 0);
      }
      sys.renameat2(AT.AT_FDCWD, temp, AT.AT_FDCWD, file, 0);
      pendingInPlace = undefined;
      sink = stdout;
    };
    if (inPlace) {
      input.onFile = (file) => {
        finishInPlace();
        if (file === "-") return;
        const slash = file.lastIndexOf("/");
        const temp = `${file.slice(0, slash + 1)}sed${sys.getpid()}${Math.random().toString(36).slice(2, 8)}`;
        const mode = sys.newfstatat(AT.AT_FDCWD, file, 0).st_mode & 0o7777;
        let fd: number;
        try {
          fd = sys.openat(AT.AT_FDCWD, temp, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_CLOEXEC, mode);
        } catch (error) {
          return run.fail(`couldn't open temporary file ${temp}: ${strerror(error)}`, 4);
        }
        const out = new Output(sys, fd);
        pendingInPlace = { file, temp, out, fd };
        sink = new Sink(out);
      };
    }

    let pattern = "";
    let hold = "";
    let newline = true;
    let lineNumber = 0;
    let lastMatcher: Matcher | undefined;
    let replaced = false;
    let exitStatus: number | undefined;
    const readers = new Map<string, Generator<string> | null>();
    let append: (
      | { readonly kind: "text"; readonly text: string }
      | { readonly kind: "file"; readonly file: string }
      | { readonly kind: "line"; readonly line: string }
    )[] = [];

    const matcherOf = (found: Pattern): Matcher => {
      const matcher = found.matcher ?? lastMatcher;
      if (matcher === undefined) return run.fail("-e expression #1, char 0: no previous regular expression", 1);
      lastMatcher = matcher;
      return matcher;
    };
    const matchAddress = (address: Address, last: () => boolean): boolean => {
      switch (address.kind) {
        case "line":
          return lineNumber === address.line;
        case "last":
          return last();
        case "zero":
          return false;
        case "step":
          return address.step <= 0
            ? lineNumber === address.first
            : lineNumber >= address.first && (lineNumber - address.first) % address.step === 0;
        case "regex":
          return matcherOf(address).test(pattern);
      }
    };
    /** Whether `command` applies to this line, opening and closing its range as GNU does. */
    const selects = (command: Command, last: () => boolean): boolean => {
      const { first, last: end } = command;
      if (first === undefined) return true;
      if (end === undefined) return matchAddress(first, last);
      if (command.active) {
        if (end.kind === "line") command.active = lineNumber < end.line;
        else if (end.kind === "plus") command.active = lineNumber < command.endLine;
        else if (end.kind === "multiple") command.active = lineNumber % end.of !== 0;
        else if (matchAddress(end, last)) command.active = false;
        return true;
      }
      if (first.kind === "zero" ? lineNumber !== 1 : !matchAddress(first, last)) return false;
      if (end.kind === "line") command.active = end.line > lineNumber;
      else if (end.kind === "plus") {
        command.endLine = lineNumber + end.count;
        command.active = end.count > 0;
      } else if (end.kind === "multiple") command.active = end.of > 0;
      else if (end.kind === "last") command.active = !last();
      else command.active = first.kind !== "zero" || !matchAddress(end, last);
      return true;
    };

    const flushAppends = () => {
      for (const item of append) {
        if (item.kind === "text") sink.write(item.text);
        else if (item.kind === "line")
          sink.line(item.line.endsWith(eol) ? item.line.slice(0, -1) : item.line, item.line.endsWith(eol), eol);
        else {
          try {
            const fd = openInput(sys, item.file);
            const data = bin(readAll(sys, fd));
            closeInput(sys, fd);
            sink.write(data);
          } catch (error) {
            if (errnoOf(error) === undefined) throw error;
          }
        }
      }
      append = [];
    };
    const endCycle = (print: boolean) => {
      if (print && !quiet) sink.line(pattern, newline, eol);
      flushAppends();
    };
    let fileIndex = -1;
    const readLine = (): boolean => {
      const line = input.next();
      if (line === undefined) return false;
      if (separate && input.fileIndex !== fileIndex) lineNumber = 0;
      fileIndex = input.fileIndex;
      pattern = line.text;
      newline = line.newline;
      lineNumber += 1;
      return true;
    };
    /** Set by `D` when a newline remained: the next cycle starts on what is left, reading nothing. */
    let carry = false;
    for (;;) {
      if (!carry) {
        if (!readLine()) break;
        replaced = false;
      }
      carry = false;
      let pc = 0;
      let autoprint = true;
      const last = () => input.isLast();
      cycle: while (pc < commands.length) {
        const command = commands[pc] as Command;
        pc += 1;
        if (selects(command, last) === command.negate) {
          if (command.name === "{") pc = command.end + 1;
          continue;
        }
        switch (command.name) {
          case "{":
          case "}":
          case ":":
            break;
          case "=":
            sink.write(`${lineNumber}\n`);
            break;
          case "a":
            append.push({ kind: "text", text: command.text });
            break;
          case "i":
            sink.write(command.text);
            break;
          case "c":
            if (command.last === undefined || !command.active || command.negate) sink.write(command.text);
            autoprint = false;
            break cycle;
          case "b":
            pc = command.target;
            break;
          case "t":
            if (replaced) {
              replaced = false;
              pc = command.target;
            }
            break;
          case "T":
            if (!replaced) pc = command.target;
            else replaced = false;
            break;
          case "d":
            autoprint = false;
            break cycle;
          case "D": {
            const at = pattern.indexOf("\n");
            if (at === -1) {
              autoprint = false;
              break cycle;
            }
            pattern = pattern.slice(at + 1);
            carry = true;
            autoprint = false;
            break cycle;
          }
          case "g":
            pattern = hold;
            break;
          case "G":
            pattern += `\n${hold}`;
            break;
          case "h":
            hold = pattern;
            break;
          case "H":
            hold += `\n${pattern}`;
            break;
          case "x":
            [pattern, hold] = [hold, pattern];
            break;
          case "l":
            sink.write(escapeForL(pattern, command.width ?? lineLength));
            break;
          case "n":
            if (input.isLast() && !(separate && input.hasMoreFiles())) {
              exitStatus ??= 0;
              break cycle;
            }
            if (!quiet) sink.line(pattern, newline, eol);
            flushAppends();
            readLine();
            break;
          case "N": {
            if (input.isLast()) {
              if (!(separate && input.hasMoreFiles())) exitStatus ??= 0;
              break cycle;
            }
            const before = pattern;
            flushAppends();
            readLine();
            pattern = `${before}\n${pattern}`;
            break;
          }
          case "p":
            sink.line(pattern, newline, eol);
            break;
          case "P": {
            const at = pattern.indexOf("\n");
            sink.line(at === -1 ? pattern : pattern.slice(0, at), true, eol);
            break;
          }
          case "q":
            exitStatus = command.status;
            break cycle;
          case "Q":
            exitStatus = command.status;
            autoprint = false;
            append = [];
            break cycle;
          case "r":
            append.push({ kind: "file", file: command.file });
            break;
          case "R": {
            let reader = readers.get(command.file);
            if (reader === undefined) {
              try {
                reader = lines(sys, openInput(sys, command.file), "\n");
              } catch {
                reader = null;
              }
              readers.set(command.file, reader);
            }
            const next = reader?.next();
            if (next !== undefined && next.done !== true) append.push({ kind: "line", line: next.value });
            break;
          }
          case "w":
            command.writer?.sink.line(pattern, newline, eol);
            break;
          case "W": {
            const at = pattern.indexOf("\n");
            command.writer?.sink.line(at === -1 ? pattern : pattern.slice(0, at), true, eol);
            break;
          }
          case "y": {
            let out = "";
            for (const char of pattern) out += command.map.get(char) ?? char;
            pattern = out;
            break;
          }
          case "z":
            pattern = "";
            break;
          case "F":
            sink.write(`${input.name}\n`);
            break;
          case "s": {
            const matcher = matcherOf(command);
            let out = "";
            let at = 0;
            let count = 0;
            let previousEnd = -1;
            let did = false;
            while (at <= pattern.length) {
              const found = matcher.exec(pattern, at);
              if (found === undefined) break;
              if (found.start === found.end && found.start === previousEnd) {
                if (found.start >= pattern.length) break;
                out += pattern.slice(at, found.start + 1);
                at = found.start + 1;
                continue;
              }
              count += 1;
              if (count >= command.nth) {
                out +=
                  pattern.slice(at, found.start) +
                  replace(command.replacement, pattern.slice(found.start, found.end), found.groups);
                did = true;
              } else out += pattern.slice(at, found.end);
              previousEnd = found.end;
              if (found.end === found.start) {
                if (found.start < pattern.length) out += pattern[found.start];
                at = found.start + 1;
              } else at = found.end;
              if (did && !command.global) break;
            }
            if (!did) break;
            out += pattern.slice(at);
            pattern = out;
            replaced = true;
            if (command.print) sink.line(pattern, newline, eol);
            command.write?.sink.line(pattern, newline, eol);
            break;
          }
        }
      }
      endCycle(autoprint);
      if (exitStatus !== undefined) break;
    }
    finishInPlace();
    for (const writer of writers.values()) writer.sink.out.flush();
    if (exitStatus !== undefined) return exitStatus;
    return input.failed ? 2 : 0;
  }
});
