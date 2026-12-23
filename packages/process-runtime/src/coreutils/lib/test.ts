import { SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";
import type { Stat, Sys } from "../../../../protocol/src/sys/index.ts";
import { utf8Bin } from "./bytes.ts";
import { errnoOf } from "./errors.ts";
import { isatty } from "./io.ts";
import { localeQuote } from "./quote.ts";
import type { Dialect } from "./printf.ts";

/**
 * The expression evaluator behind GNU `/usr/bin/test` and `[` and dash's builtin. `args` are the
 * operands only: no program name, and for `[` no closing `]` (the caller checks and drops it).
 * GNU applies POSIX's rules by argument count, then a grammar with `-l STRING`, `==` and an
 * existence-aware `-nt`/`-ot`; dash scans one grammar with a token lookahead (ported from its
 * public-domain test.c) and adds `<` and `>` but not `==`, `-N` or `-l`.
 */
const { at: AT, access: ACCESS, mode: MODE } = SYSCALL_FLAGS;

class Syntax {
  readonly message: string;

  constructor(message: string) {
    this.message = message;
  }
}

/** File questions both dialects ask, answered from one stat. */
type FileTest = (sys: Sys, path: string) => boolean;

function stat(sys: Sys, path: string, follow: boolean): Stat | undefined {
  if (path === "") return undefined;
  try {
    return sys.newfstatat(AT.AT_FDCWD, path, follow ? 0 : AT.AT_SYMLINK_NOFOLLOW);
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return undefined;
  }
}

function access(sys: Sys, path: string, mode: number): boolean {
  if (path === "") return false;
  try {
    sys.faccessat2(AT.AT_FDCWD, path, mode, AT.AT_EACCESS);
    return true;
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return false;
  }
}

const kind =
  (type: number, follow = true): FileTest =>
  (sys, path) => {
    const found = stat(sys, path, follow);
    return found !== undefined && (found.st_mode & MODE.S_IFMT) === type;
  };
const bit =
  (mask: number): FileTest =>
  (sys, path) =>
    ((stat(sys, path, true)?.st_mode ?? 0) & mask) !== 0;

const FILE_TESTS: Readonly<Record<string, FileTest>> = {
  "-b": kind(MODE.S_IFBLK),
  "-c": kind(MODE.S_IFCHR),
  "-d": kind(MODE.S_IFDIR),
  "-e": (sys, path) => stat(sys, path, true) !== undefined,
  "-f": kind(MODE.S_IFREG),
  "-g": bit(MODE.S_ISGID),
  "-G": (sys, path) => stat(sys, path, true)?.st_gid === sys.getegid(),
  "-h": kind(MODE.S_IFLNK, false),
  "-k": bit(MODE.S_ISVTX),
  "-L": kind(MODE.S_IFLNK, false),
  "-N": (sys, path) => {
    const found = stat(sys, path, true);
    return (
      found !== undefined &&
      (found.st_mtime > found.st_atime ||
        (found.st_mtime === found.st_atime && found.st_mtime_nsec > found.st_atime_nsec))
    );
  },
  "-O": (sys, path) => stat(sys, path, true)?.st_uid === sys.geteuid(),
  "-p": kind(MODE.S_IFIFO),
  "-r": (sys, path) => access(sys, path, ACCESS.R_OK),
  "-s": (sys, path) => (stat(sys, path, true)?.st_size ?? 0) > 0,
  "-S": kind(MODE.S_IFSOCK),
  "-u": bit(MODE.S_ISUID),
  "-w": (sys, path) => access(sys, path, ACCESS.W_OK),
  "-x": (sys, path) => access(sys, path, ACCESS.X_OK)
};

/** `a` is newer than `b`, by seconds then nanoseconds. */
function newer(a: Stat, b: Stat): boolean {
  return a.st_mtime > b.st_mtime || (a.st_mtime === b.st_mtime && a.st_mtime_nsec > b.st_mtime_nsec);
}

function sameFile(sys: Sys, left: string, right: string): boolean {
  const a = stat(sys, left, true);
  const b = stat(sys, right, true);
  return a !== undefined && b !== undefined && a.st_dev === b.st_dev && a.st_ino === b.st_ino;
}

function terminal(sys: Sys, fd: bigint): boolean {
  return fd >= 0n && fd <= 2147483647n && isatty(sys, Number(fd));
}

const STRING_COMPARE: Readonly<Record<string, (left: string, right: string) => boolean>> = {
  "=": (left, right) => left === right,
  "!=": (left, right) => left !== right,
  "<": (left, right) => utf8Bin(left) < utf8Bin(right),
  ">": (left, right) => utf8Bin(left) > utf8Bin(right)
};

const INTEGER_COMPARE: Readonly<Record<string, (left: bigint, right: bigint) => boolean>> = {
  "-eq": (left, right) => left === right,
  "-ne": (left, right) => left !== right,
  "-lt": (left, right) => left < right,
  "-le": (left, right) => left <= right,
  "-gt": (left, right) => left > right,
  "-ge": (left, right) => left >= right
};

/** GNU's grammar, applied by the POSIX argument-count rules first. */
class Gnu {
  readonly #args: readonly string[];
  readonly #sys: Sys;
  #pos = 0;

  constructor(args: readonly string[], sys: Sys) {
    this.#args = args;
    this.#sys = sys;
  }

  evaluate(): boolean {
    const value = this.#posix(this.#args.length);
    if (this.#pos !== this.#args.length) throw new Syntax(`extra argument ${quote(this.#args[this.#pos] as string)}`);
    return value;
  }

  #at(offset = 0): string | undefined {
    return this.#args[this.#pos + offset];
  }

  #beyond(): never {
    throw new Syntax(`missing argument after ${quote(this.#args[this.#args.length - 1] ?? "")}`);
  }

  #advance(require: boolean): void {
    this.#pos += 1;
    if (require && this.#pos >= this.#args.length) this.#beyond();
  }

  static binop(op: string | undefined): boolean {
    return (
      op !== undefined &&
      (op === "==" ||
        op === "-nt" ||
        op === "-ot" ||
        op === "-ef" ||
        (op in STRING_COMPARE && op !== "<" && op !== ">") ||
        op in INTEGER_COMPARE)
    );
  }

  #posix(count: number): boolean {
    switch (count) {
      case 1:
        return this.#one();
      case 2:
        return this.#two();
      case 3:
        return this.#three();
      case 4:
        if (this.#at() === "!") {
          this.#advance(true);
          return !this.#three();
        }
        if (this.#at() === "(" && this.#at(3) === ")") {
          this.#advance(false);
          const value = this.#two();
          this.#advance(false);
          return value;
        }
        return this.#expr();
      default:
        return this.#expr();
    }
  }

  #one(): boolean {
    const value = (this.#at() ?? "") !== "";
    this.#advance(false);
    return value;
  }

  #two(): boolean {
    const first = this.#at() ?? "";
    if (first === "!") {
      this.#advance(false);
      return !this.#one();
    }
    if (first.length === 2 && first[0] === "-") return this.#unary();
    return this.#beyond();
  }

  #three(): boolean {
    if (Gnu.binop(this.#at(1))) return this.#binary(false);
    if (this.#at() === "!") {
      this.#advance(true);
      return !this.#two();
    }
    if (this.#at() === "(" && this.#at(2) === ")") {
      this.#advance(false);
      const value = this.#one();
      this.#advance(false);
      return value;
    }
    if (this.#at(1) === "-a" || this.#at(1) === "-o") return this.#expr();
    throw new Syntax(`${quote(this.#at(1) ?? "")}: binary operator expected`);
  }

  #expr(): boolean {
    if (this.#pos >= this.#args.length) this.#beyond();
    let value = this.#and();
    while (this.#at() === "-o") {
      this.#advance(true);
      value = this.#and() || value;
    }
    return value;
  }

  #and(): boolean {
    let value = this.#term();
    while (this.#at() === "-a") {
      this.#advance(true);
      value = this.#term() && value;
    }
    return value;
  }

  #term(): boolean {
    let negated = false;
    while (this.#at() === "!") {
      this.#advance(true);
      negated = !negated;
    }
    if (this.#pos >= this.#args.length) this.#beyond();
    const first = this.#at() as string;
    let value: boolean;
    if (first === "(") {
      this.#advance(true);
      let count = 1;
      for (; this.#pos + count < this.#args.length && this.#at(count) !== ")"; count += 1) {
        if (count === 4) {
          count = this.#args.length - this.#pos;
          break;
        }
      }
      value = this.#posix(count);
      const close = this.#at();
      if (close === undefined) throw new Syntax(`${quote(")")} expected`);
      if (close !== ")") throw new Syntax(`${quote(")")} expected, found ${quote(close)}`);
      this.#advance(false);
    } else if (this.#pos + 4 <= this.#args.length && first === "-l" && Gnu.binop(this.#at(2)))
      value = this.#binary(true);
    else if (this.#pos + 3 <= this.#args.length && Gnu.binop(this.#at(1))) value = this.#binary(false);
    else if (first.length === 2 && first[0] === "-") value = this.#unary();
    else {
      value = first !== "";
      this.#advance(false);
    }
    return value !== negated;
  }

  #unary(): boolean {
    const op = this.#at() as string;
    const test = FILE_TESTS[op];
    if (test === undefined && op !== "-n" && op !== "-z" && op !== "-t")
      throw new Syntax(`${quote(op)}: unary operator expected`);
    if (this.#pos + 1 >= this.#args.length) this.#beyond();
    const operand = this.#at(1) as string;
    this.#pos += 2;
    if (op === "-n") return operand !== "";
    if (op === "-z") return operand === "";
    if (op === "-t") return terminal(this.#sys, gnuInteger(operand));
    return (test as FileTest)(this.#sys, operand);
  }

  #binary(leftIsLength: boolean): boolean {
    if (leftIsLength) this.#pos += 1;
    const left = this.#at() as string;
    const op = this.#at(1) as string;
    let right = this.#at(2) as string;
    this.#pos += 3;
    let rightIsLength = false;
    if (op in INTEGER_COMPARE && right === "-l" && this.#pos < this.#args.length) {
      rightIsLength = true;
      right = this.#at() as string;
      this.#pos += 1;
    }
    const integers = INTEGER_COMPARE[op];
    if (integers !== undefined) {
      const value = (text: string, length: boolean) => (length ? BigInt(utf8Bin(text).length) : gnuInteger(text));
      return integers(value(left, leftIsLength), value(right, rightIsLength));
    }
    if (leftIsLength) throw new Syntax(`-l: ${quote(op)} is not an integer comparison`);
    if (op === "==") return left === right;
    if (op === "-ef") return sameFile(this.#sys, left, right);
    if (op === "-nt" || op === "-ot") {
      const [newerPath, olderPath] = op === "-nt" ? [left, right] : [right, left];
      const a = stat(this.#sys, newerPath, true);
      const b = stat(this.#sys, olderPath, true);
      return a !== undefined && (b === undefined || newer(a, b));
    }
    return (STRING_COMPARE[op] as (left: string, right: string) => boolean)(left, right);
  }
}

function quote(text: string): string {
  return localeQuote(utf8Bin(text));
}

/** An integer as GNU test reads one: blanks, a sign, digits, blanks; any size. */
function gnuInteger(text: string): bigint {
  const match = /^[ \t]*([-+]?\d+)[ \t]*$/.exec(text);
  if (match === null) throw new Syntax(`invalid integer ${quote(text)}`);
  return BigInt(match[1] as string);
}

type Token = "EOI" | "UNOP" | "BINOP" | "!" | "-a" | "-o" | "(" | ")" | "OPERAND";

const DASH_UNARY = new Set([
  "-r",
  "-w",
  "-x",
  "-e",
  "-f",
  "-d",
  "-c",
  "-b",
  "-p",
  "-u",
  "-g",
  "-k",
  "-s",
  "-t",
  "-z",
  "-n",
  "-h",
  "-O",
  "-G",
  "-L",
  "-S"
]);
const DASH_BINARY = new Set(["=", "!=", "<", ">", "-eq", "-ne", "-ge", "-gt", "-le", "-lt", "-nt", "-ot", "-ef"]);

function dashOperator(text: string | undefined): Token | undefined {
  if (text === undefined) return undefined;
  if (DASH_UNARY.has(text)) return "UNOP";
  if (DASH_BINARY.has(text)) return "BINOP";
  if (text === "!" || text === "-a" || text === "-o" || text === "(" || text === ")") return text;
  return undefined;
}

/** dash's `atomax10`: strtoimax in base 10, surrounding whitespace allowed, nothing else. */
function dashInteger(text: string): bigint {
  const match = /^[ \t\n\v\f\r]*([-+]?\d+)[ \t\n\v\f\r]*$/.exec(text);
  const value = match === null ? undefined : BigInt(match[1] as string);
  if (value === undefined || value > 2n ** 63n - 1n || value < -(2n ** 63n))
    throw new Syntax(`Illegal number: ${text}`);
  return value;
}

/** dash's test: one grammar over a cursor, with its lookahead quirks kept. */
class Dash {
  readonly #args: readonly string[];
  readonly #sys: Sys;
  #wp = 0;
  /** The operator `lex` last recognized, as dash's `t_wp_op`. */
  #op: Token | undefined;

  constructor(args: readonly string[], sys: Sys) {
    this.#args = args;
    this.#sys = sys;
  }

  /** Returns the exit status. */
  run(): number {
    let args = this.#args;
    let res = 1;
    for (;;) {
      if (args.length < 1) return res;
      if (args.length === 3 && dashOperator(args[1]) === "BINOP") return this.#finish(args, res, "OPERAND");
      if (args.length === 3 || args.length === 4) {
        if (args[0] === "(" && args[args.length - 1] === ")") {
          args = args.slice(1, -1);
          break;
        }
        if (args[0] === "!") {
          res = 0;
          args = args.slice(1);
          continue;
        }
      }
      break;
    }
    return this.#finish(args, res, undefined);
  }

  #finish(args: readonly string[], res: number, token: Token | undefined): number {
    const parser = new Dash(args, this.#sys);
    const first = token ?? parser.#lex(0);
    const value = parser.#or(first);
    if (parser.#args[parser.#wp] !== undefined && parser.#args[parser.#wp + 1] !== undefined)
      throw new Syntax(`${parser.#args[parser.#wp]}: unexpected operator`);
    return res ^ (value ? 1 : 0);
  }

  #lex(at: number): Token {
    const text = this.#args[at];
    if (text === undefined) {
      this.#op = undefined;
      return "EOI";
    }
    const op = dashOperator(text);
    if (
      op !== undefined &&
      !(op === "UNOP" && this.#isOperand(at)) &&
      !(op === "(" && this.#args[at + 1] === undefined)
    ) {
      this.#op = op;
      return op;
    }
    this.#op = undefined;
    return "OPERAND";
  }

  #isOperand(at: number): boolean {
    const next = this.#args[at + 1];
    if (next === undefined) return true;
    if (this.#args[at + 2] === undefined) return false;
    return dashOperator(next) === "BINOP";
  }

  #or(token: Token): boolean {
    let value = false;
    for (;;) {
      value = this.#and(token) || value;
      if (this.#lex(this.#wp + 1) !== "-o") return value;
      this.#wp += 2;
      token = this.#lex(this.#wp);
    }
  }

  #and(token: Token): boolean {
    let value = true;
    for (;;) {
      if (!this.#not(token)) value = false;
      if (this.#lex(this.#wp + 1) !== "-a") return value;
      this.#wp += 2;
      token = this.#lex(this.#wp);
    }
  }

  #not(token: Token): boolean {
    if (token !== "!") return this.#primary(token);
    const next = this.#lex(this.#wp + 1);
    if (next !== "EOI") this.#wp += 1;
    return !this.#not(next);
  }

  #primary(token: Token): boolean {
    if (token === "EOI") return false;
    if (token === "(") {
      this.#wp += 1;
      const inner = this.#lex(this.#wp);
      if (inner === ")") return false;
      const value = this.#or(inner);
      this.#wp += 1;
      if (this.#lex(this.#wp) !== ")") throw new Syntax("closing paren expected");
      return value;
    }
    if (this.#op === "UNOP") {
      const op = this.#args[this.#wp] as string;
      this.#wp += 1;
      const operand = this.#args[this.#wp];
      if (operand === undefined) throw new Syntax(`${op}: argument expected`);
      if (op === "-z") return operand === "";
      if (op === "-n") return operand !== "";
      if (op === "-t") return terminal(this.#sys, dashInteger(operand));
      return (FILE_TESTS[op] as FileTest)(this.#sys, operand);
    }
    this.#lex(this.#wp + 1);
    if (this.#op === "BINOP") return this.#binary();
    return (this.#args[this.#wp] as string) !== "";
  }

  #binary(): boolean {
    const left = this.#args[this.#wp] as string;
    this.#wp += 1;
    const op = this.#args[this.#wp] as string;
    this.#wp += 1;
    const right = this.#args[this.#wp];
    if (right === undefined) throw new Syntax(`${op}: argument expected`);
    const integers = INTEGER_COMPARE[op];
    if (integers !== undefined) return integers(dashInteger(left), dashInteger(right));
    if (op === "-ef") return sameFile(this.#sys, left, right);
    if (op === "-nt" || op === "-ot") {
      const a = stat(this.#sys, left, true);
      const b = stat(this.#sys, right, true);
      return a !== undefined && b !== undefined && (op === "-nt" ? newer(a, b) : newer(b, a));
    }
    return (STRING_COMPARE[op] as (left: string, right: string) => boolean)(left, right);
  }
}

/**
 * Evaluates a test expression: 0 true, 1 false, 2 after a syntax error, which goes to `report`
 * without the program-name prefix.
 */
export function evaluateTest(
  args: readonly string[],
  sys: Sys,
  dialect: Dialect,
  report: (message: string) => void
): number {
  try {
    if (dialect === "dash") return new Dash(args, sys).run();
    if (args.length === 0) return 1;
    return new Gnu(args, sys).evaluate() ? 0 : 1;
  } catch (error) {
    if (!(error instanceof Syntax)) throw error;
    report(error.message);
    return 2;
  }
}
