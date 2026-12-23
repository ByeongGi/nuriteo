import { binText, utf8Bin } from "./bytes.ts";
import { BINARY128, BINARY64, formatMagnitude, parseFloat, parseInteger } from "./float.ts";
import type { BinaryFormat, Float, FloatSpec } from "./float.ts";
import { localeQuote } from "./quote.ts";

/**
 * The printf engine behind GNU `/usr/bin/printf` and dash's builtin. The two read the same C
 * formats but differ in escapes (GNU adds `\x`, `\u`, `\U`, `\"` and a stopping `\c`), in what a
 * conversion may carry (GNU adds `%q` and length modifiers and checks flags per conversion), in
 * floating precision (binary128 `long double` against binary64 `double`), and in diagnostics.
 */
export type Dialect = "gnu" | "dash";

type Rules = {
  readonly float: BinaryFormat;
  readonly flags: string;
  /** What each conversion accepts beyond `-` and a width; dash hands every flag to libc unchecked. */
  readonly accepts: (conversion: string, flags: string, precision: boolean) => boolean;
  /** Fatal errors: GNU ends with 1, a dash builtin with 2. */
  readonly fatal: number;
  readonly quote: (text: string) => string;
  readonly messages: { readonly notNumeric: string; readonly partial: string };
};

const GNU_FLAGS: Readonly<Record<string, string>> = {
  d: "-+ 0'I",
  i: "-+ 0'I",
  u: "-+ 0'I",
  o: "-+ #0",
  x: "-+ #0",
  X: "-+ #0",
  f: "-+ #0'I",
  F: "-+ #0'I",
  g: "-+ #0'I",
  G: "-+ #0'I",
  e: "-+ #0",
  E: "-+ #0",
  a: "-+ #0",
  A: "-+ #0",
  c: "-+ ",
  s: "-+ ",
  b: "",
  q: ""
};

const RULES: Readonly<Record<Dialect, Rules>> = {
  gnu: {
    float: BINARY128,
    flags: "-+ #0'I",
    accepts: (conversion, flags, precision) => {
      const allowed = GNU_FLAGS[conversion];
      if (allowed === undefined) return false;
      if ((conversion === "c" || conversion === "b" || conversion === "q") && precision) return false;
      return [...flags].every((flag) => allowed.includes(flag));
    },
    fatal: 1,
    quote: localeQuote,
    messages: { notNumeric: "expected a numeric value", partial: "value not completely converted" }
  },
  dash: {
    float: BINARY64,
    flags: "#-+ 0",
    accepts: (conversion) => "bcsdiouxXaAeEfFgG".includes(conversion),
    fatal: 2,
    quote: (text) => text,
    messages: { notNumeric: "expected numeric value", partial: "not completely converted" }
  }
};

/** `\c`: no further output, from the format or from a `%b` argument. */
class Stop {}

/** An error that ends printf; `partial` is what a `%b` argument printed before it. */
class Fatal {
  readonly message: string;
  readonly partial: string;

  constructor(message: string, partial = "") {
    this.message = message;
    this.partial = partial;
  }
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v"
};
const OCTAL = /^[0-7]{1,3}/;
const HEX = /^[0-9a-fA-F]{1,2}/;

type Escape = { readonly bytes: string; readonly next: number };

/**
 * The escape at `text[at] === "\\"`. `%b` (`argument`) differs from the format only in octal:
 * `\0` may lead up to three more digits.
 */
function escape(text: string, at: number, dialect: Dialect, argument: boolean): Escape {
  const char = text[at + 1];
  if (char === undefined) return { bytes: "\\", next: at + 1 };
  if (char === "c" && (dialect === "gnu" || argument)) throw new Stop();
  const simple = SIMPLE_ESCAPES[char];
  if (simple !== undefined) return { bytes: simple, next: at + 2 };
  if (/[0-7]/.test(char)) {
    const start = argument && char === "0" && /[0-7]/.test(text[at + 2] ?? "") ? at + 2 : at + 1;
    const digits = (OCTAL.exec(text.slice(start)) as RegExpExecArray)[0];
    return { bytes: String.fromCharCode(parseInt(digits, 8) & 0xff), next: start + digits.length };
  }
  if (dialect === "dash") return { bytes: "\\", next: at + 1 };
  if (char === '"') return { bytes: '"', next: at + 2 };
  if (char === "x") {
    const digits = HEX.exec(text.slice(at + 2));
    if (digits === null) throw new Fatal("missing hexadecimal number in escape");
    return { bytes: String.fromCharCode(parseInt(digits[0], 16)), next: at + 2 + digits[0].length };
  }
  if (char === "u" || char === "U") return universal(text, at, char === "u" ? 4 : 8);
  return { bytes: `\\${char}`, next: at + 2 };
}

/** `\uHHHH` and `\UHHHHHHHH`. The C locale cannot encode anything past ASCII, so those print as escapes again. */
function universal(text: string, at: number, length: number): Escape {
  const digits = text.slice(at + 2, at + 2 + length);
  if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(digits)) throw new Fatal("missing hexadecimal number in escape");
  const code = parseInt(digits, 16);
  if ((code < 0xa0 && code !== 0x24 && code !== 0x40 && code !== 0x60) || (code >= 0xd800 && code <= 0xdfff)) {
    throw new Fatal(`invalid universal character name ${text.slice(at, at + 2 + length)}`);
  }
  const bytes =
    code < 0xa0
      ? String.fromCharCode(code)
      : code <= 0xffff
        ? `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`
        : `\\U${code.toString(16).toUpperCase().padStart(8, "0")}`;
  return { bytes, next: at + 2 + length };
}

/** `%b`'s argument with its escapes expanded; `stopped` when it held `\c`. */
function expandArgument(text: string, dialect: Dialect): { readonly bytes: string; readonly stopped: boolean } {
  let bytes = "";
  for (let at = 0; at < text.length;) {
    if (text[at] !== "\\") {
      bytes += text[at];
      at += 1;
      continue;
    }
    try {
      const found = escape(text, at, dialect, true);
      bytes += found.bytes;
      at = found.next;
    } catch (error) {
      if (error instanceof Stop) return { bytes, stopped: true };
      if (error instanceof Fatal) throw new Fatal(error.message, bytes);
      throw error;
    }
  }
  return { bytes, stopped: false };
}

/** A parsed directive: `%-08.3f` is flags `-0`, width 8, precision 3, conversion `f`. */
type Directive = {
  readonly text: string;
  readonly flags: string;
  readonly width: number | "*" | undefined;
  readonly precision: number | "*" | undefined;
  readonly conversion: string;
  readonly next: number;
};

/** Reads the directive at `format[at] === "%"` (not `%%`). */
function directive(format: string, at: number, dialect: Dialect): Directive {
  const rules = RULES[dialect];
  let index = at + 1;
  let flags = "";
  while (index < format.length && rules.flags.includes(format[index] as string)) flags += format[index++];
  const number = (): number | "*" | undefined => {
    if (format[index] === "*") {
      index += 1;
      return "*";
    }
    const digits = /^\d*/.exec(format.slice(index))?.[0] ?? "";
    index += digits.length;
    return digits === "" ? undefined : Number(digits);
  };
  const width = number();
  let precision: number | "*" | undefined;
  if (format[index] === ".") {
    index += 1;
    precision = number() ?? 0;
  }
  if (dialect === "gnu") while (index < format.length && "hlLjzt".includes(format[index] as string)) index += 1;
  const conversion = format[index];
  const text = format.slice(at, index + 1);
  if (conversion === undefined)
    throw new Fatal(dialect === "gnu" ? `${text}: invalid conversion specification` : "missing format character");
  const bare = width === undefined && precision === undefined && flags === "";
  const accepted =
    rules.accepts(conversion, flags, precision !== undefined) &&
    (dialect === "dash" || !"bq".includes(conversion) || bare);
  if (!accepted)
    throw new Fatal(dialect === "gnu" ? `${text}: invalid conversion specification` : `${text}: invalid directive`);
  return { text, flags, width, precision, conversion, next: index + 1 };
}

/** The arguments as conversions consume them, and the diagnostics their conversion raises. */
class Arguments {
  readonly #args: readonly string[];
  readonly #dialect: Dialect;
  readonly #report: (message: string) => void;
  next = 0;
  failed = false;

  constructor(args: readonly string[], dialect: Dialect, report: (message: string) => void) {
    this.#args = args;
    this.#dialect = dialect;
    this.#report = report;
  }

  get remaining(): boolean {
    return this.next < this.#args.length;
  }

  get first(): string | undefined {
    return this.#args[0];
  }

  take(): string | undefined {
    const arg = this.#args[this.next];
    if (arg !== undefined) this.next += 1;
    return arg;
  }

  complain(message: string): void {
    this.failed = true;
    this.#report(binText(message));
  }

  /** A leading `'` or `"` makes the next byte's code the value. */
  #character(arg: string): number | undefined {
    if (arg[0] !== "'" && arg[0] !== '"') return undefined;
    if (this.#dialect === "dash") return arg.charCodeAt(1) || 0;
    if (arg.length === 1) {
      this.complain(`${localeQuote(arg)}: ${RULES.gnu.messages.notNumeric}`);
      return 0;
    }
    if (arg.length > 2)
      this.#report(binText(`warning: ${arg.slice(2)}: character(s) following character constant have been ignored`));
    return arg.charCodeAt(1);
  }

  /** Reports what `strto*` left unconverted, as both tools do, keeping the value it got. */
  #check(arg: string, end: number, range: boolean): void {
    const { quote, messages } = RULES[this.#dialect];
    if (end === 0) this.complain(`${quote(arg)}: ${messages.notNumeric}`);
    else if (end < arg.length) this.complain(`${quote(arg)}: ${messages.partial}`);
    else if (range) this.complain(`${quote(arg)}: Numerical result out of range`);
  }

  integer(signed: boolean): bigint {
    const arg = this.take();
    if (arg === undefined || arg === "") return 0n;
    const char = this.#character(arg);
    if (char !== undefined) return BigInt(char);
    const { value, end, range } = parseInteger(arg, signed);
    this.#check(arg, end, range);
    return value;
  }

  float(): Float {
    const arg = this.take();
    if (arg === undefined || arg === "") return { kind: "finite", negative: false, mant: 0n, exp: 0 };
    const char = this.#character(arg);
    if (char !== undefined) return parseFloat(String(char), RULES[this.#dialect].float).value;
    const { value, end, range } = parseFloat(arg, RULES[this.#dialect].float);
    this.#check(arg, end, range);
    return end === 0 ? { kind: "finite", negative: false, mant: 0n, exp: 0 } : value;
  }
}

const INT_MAX = 2n ** 31n - 1n;

function pad(body: string, width: number, left: boolean): string {
  return left ? body.padEnd(width) : body.padStart(width);
}

/** Sign or prefix, then zeros up to the width when `0` asks and nothing forbids it. */
function numeric(prefix: string, digits: string, width: number, flags: string, zeroAllowed: boolean): string {
  if (flags.includes("-")) return (prefix + digits).padEnd(width);
  if (flags.includes("0") && zeroAllowed) return prefix + digits.padStart(width - prefix.length, "0");
  return (prefix + digits).padStart(width);
}

function formatInteger(
  value: bigint,
  conversion: string,
  flags: string,
  width: number,
  precision: number | undefined
): string {
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const radix = conversion === "o" ? 8 : conversion === "x" || conversion === "X" ? 16 : 10;
  let digits = magnitude.toString(radix);
  if (conversion === "X") digits = digits.toUpperCase();
  if (precision !== undefined) digits = precision === 0 && magnitude === 0n ? "" : digits.padStart(precision, "0");
  let prefix = "";
  if (conversion === "d" || conversion === "i")
    prefix = negative ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
  else if (flags.includes("#")) {
    if (conversion === "o" && !digits.startsWith("0")) digits = `0${digits}`;
    if ((conversion === "x" || conversion === "X") && magnitude !== 0n) prefix = conversion === "x" ? "0x" : "0X";
  }
  return numeric(prefix, digits, width, flags, precision === undefined);
}

export function formatFloat(
  value: Float,
  conversion: string,
  flags: string,
  width: number,
  precision: number | undefined,
  float: BinaryFormat
): string {
  const spec: FloatSpec = {
    conversion: conversion as FloatSpec["conversion"],
    precision,
    alternate: flags.includes("#")
  };
  const sign = value.negative ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
  const body = formatMagnitude(value, spec, float);
  if (/^0[xX]/.test(body)) return numeric(sign + body.slice(0, 2), body.slice(2), width, flags, true);
  return numeric(sign, body, width, flags, value.kind === "finite");
}

const SHELL_SAFE = /^[A-Za-z0-9%+,\-./:@\]_{}~#]$/;
const SHELL_ESCAPES: Readonly<Record<string, string>> = {
  "\x07": "\\a",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v"
};

/** `%q`: GNU's shell-escape quoting, with `$'...'` for unprintable bytes. */
export function shellQuote(text: string): string {
  if (text === "") return "''";
  const printable = (char: string) => char >= " " && char <= "~";
  const plain = [...text].every(
    (char, index) => SHELL_SAFE.test(char) && !((char === "~" || char === "#") && index === 0)
  );
  if (plain) return text;
  const unprintable = [...text].some((char) => !printable(char));
  if (!unprintable && text.includes("'") && !/[$`"\\!]/.test(text)) return `"${text}"`;
  let body = "'";
  for (let at = 0; at < text.length;) {
    const char = text[at] as string;
    if (char === "'") {
      body += "'\\''";
      at += 1;
    } else if (printable(char)) {
      body += char;
      at += 1;
    } else {
      let run = "";
      while (at < text.length && !printable(text[at] as string)) {
        const byte = text[at] as string;
        run += SHELL_ESCAPES[byte] ?? `\\${byte.charCodeAt(0).toString(8).padStart(3, "0")}`;
        at += 1;
      }
      body += `'$'${run}'`;
      if (at === text.length) return body;
      body += "'";
    }
  }
  return `${body}'`;
}

/** One `*`: a signed integer argument, which must fit an `int`. */
function star(args: Arguments, dialect: Dialect, what: "field width" | "precision"): number {
  const arg = args.take();
  if (arg === undefined) return 0;
  args.next -= 1;
  const value = args.integer(true);
  if (dialect === "gnu" && (value > INT_MAX || value < -INT_MAX - 1n) && !(what === "precision" && value < 0n))
    throw new Fatal(`invalid ${what}: ${localeQuote(arg)}`);
  return Number(BigInt.asIntN(32, value));
}

/** One pass over the format, appending to `out`. */
function pass(format: string, args: Arguments, dialect: Dialect, out: (bytes: string) => void): void {
  const rules = RULES[dialect];
  for (let at = 0; at < format.length;) {
    const char = format[at] as string;
    if (char === "\\") {
      const found = escape(format, at, dialect, false);
      out(found.bytes);
      at = found.next;
      continue;
    }
    if (char !== "%") {
      const end = format.slice(at).search(/[\\%]/);
      const stop = end === -1 ? format.length : at + end;
      out(format.slice(at, stop));
      at = stop;
      continue;
    }
    if (format[at + 1] === "%") {
      out("%");
      at += 2;
      continue;
    }
    const spec = directive(format, at, dialect);
    at = spec.next;
    let flags = spec.flags;
    let width = spec.width === "*" ? star(args, dialect, "field width") : (spec.width ?? 0);
    if (width < 0) {
      flags += "-";
      width = -width;
    }
    let precision = spec.precision === "*" ? star(args, dialect, "precision") : spec.precision;
    if (precision !== undefined && precision < 0) precision = undefined;
    const left = flags.includes("-");
    switch (spec.conversion) {
      case "d":
      case "i":
        out(formatInteger(args.integer(true), spec.conversion, flags, width, precision));
        break;
      case "o":
      case "u":
      case "x":
      case "X":
        out(formatInteger(args.integer(false), spec.conversion, flags, width, precision));
        break;
      case "c":
        out(pad((args.take() ?? "")[0] ?? "\0", width, left));
        break;
      case "s": {
        const text = args.take() ?? "";
        out(pad(precision === undefined ? text : text.slice(0, precision), width, left));
        break;
      }
      case "b": {
        const { bytes, stopped } = expandArgument(args.take() ?? "", dialect);
        out(pad(precision === undefined ? bytes : bytes.slice(0, precision), width, left));
        if (stopped) throw new Stop();
        break;
      }
      case "q":
        out(shellQuote(args.take() ?? ""));
        break;
      default:
        out(formatFloat(args.float(), spec.conversion, flags, width, precision, rules.float));
    }
  }
}

/**
 * Formats `args` by `format`, reusing the format while arguments remain, handing each piece of
 * output (a byte string) to `write` as it is produced so diagnostics interleave as they do in C.
 * Returns the status: 0, 1 after a bad number or a GNU fatal error, 2 after a dash fatal error.
 */
export function printfTo(
  format: string,
  args: readonly string[],
  dialect: Dialect,
  write: (bytes: string) => void,
  report: (message: string) => void
): number {
  const bytes = utf8Bin(format);
  const values = new Arguments(args.map(utf8Bin), dialect, report);
  try {
    for (;;) {
      const before = values.next;
      pass(bytes, values, dialect, write);
      if (values.next === before || !values.remaining) break;
    }
    const first = values.first;
    if (dialect === "gnu" && values.next === 0 && first !== undefined)
      report(binText(`warning: ignoring excess arguments, starting with ${localeQuote(first)}`));
  } catch (error) {
    if (error instanceof Stop) return values.failed ? 1 : 0;
    if (!(error instanceof Fatal)) throw error;
    write(error.partial);
    report(binText(error.message));
    return RULES[dialect].fatal;
  }
  return values.failed ? 1 : 0;
}

/** `printfTo` collected: `output` is a byte string; `report` gets each diagnostic without the program-name prefix. */
export function formatPrintf(
  format: string,
  args: readonly string[],
  dialect: Dialect,
  report: (message: string) => void
): { readonly output: string; readonly status: number } {
  let output = "";
  const status = printfTo(format, args, dialect, (bytes) => (output += bytes), report);
  return { output, status };
}
