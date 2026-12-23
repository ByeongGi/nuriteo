import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { bin, utf8Bin } from "./lib/bytes.ts";
import { quotef, strerror } from "./lib/errors.ts";
import { BINARY128, compareFloats, parseFloat } from "./lib/float.ts";
import type { Float } from "./lib/float.ts";
import { closeInput, chunks, openInput, Output } from "./lib/io.ts";
import { localeQuote } from "./lib/quote.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

/** How a key compares, one per ordering option; `text` is bytewise after -d, -i and -f. */
type Ordering = "text" | "n" | "g" | "h" | "M" | "V";

/** Field positions are 1-based as written; `endChar` 0 means the end of `endField`. */
type Key = {
  readonly startField: number;
  readonly startChar: number;
  readonly endField: number | undefined;
  readonly endChar: number;
  readonly skipStartBlanks: boolean;
  readonly skipEndBlanks: boolean;
  readonly ordering: Ordering;
  readonly reverse: boolean;
  readonly fold: boolean;
  readonly dictionary: boolean;
  readonly printable: boolean;
};

type Flags = Pick<
  Key,
  "skipStartBlanks" | "skipEndBlanks" | "ordering" | "reverse" | "fold" | "dictionary" | "printable"
>;

const ORDERINGS: Readonly<Record<string, Ordering>> = { n: "n", g: "g", h: "h", M: "M", V: "V" };

/** The flags a string of option letters (`bfnr`) sets; `side` says which end `b` applies to in a key. */
function flagsOf(letters: string, side: "start" | "end" | "both"): Flags {
  const orderings = [...letters].filter((letter) => letter in ORDERINGS);
  return {
    skipStartBlanks: letters.includes("b") && side !== "end",
    skipEndBlanks: letters.includes("b") && side !== "start",
    ordering: ORDERINGS[orderings[0] ?? ""] ?? "text",
    reverse: letters.includes("r"),
    fold: letters.includes("f"),
    dictionary: letters.includes("d"),
    printable: letters.includes("i")
  };
}

/** Rejects two orderings at once, as GNU does with "options '-gn' are incompatible". */
function checkCompatible(run: Run, letters: string): void {
  const kinds = "dgiMhnV".split("").filter((letter) => letters.includes(letter));
  const numeric = kinds.filter((letter) => "gMhnV".includes(letter));
  if (numeric.length > 1 || (numeric.length === 1 && kinds.some((letter) => letter === "d" || letter === "i"))) {
    run.fail(`options '-${kinds.join("")}' are incompatible`, 2);
  }
}

function parseKey(run: Run, spec: string, global: Flags): Key {
  const fail = (message: string): never =>
    run.fail(`${message}: invalid field specification ${localeQuote(utf8Bin(spec))}`, 2);
  const count = (text: string, where: string): [number, string] => {
    const match = /^\d+/.exec(text);
    if (match === null)
      return run.fail(`invalid number ${where}: invalid count at start of ${localeQuote(utf8Bin(text))}`, 2);
    return [Math.min(Number(match[0]), Number.MAX_SAFE_INTEGER), text.slice(match[0].length)];
  };
  let [startField, rest] = count(spec, "at field start");
  if (startField === 0) fail("field number is zero");
  let startChar = 1;
  if (rest.startsWith(".")) {
    [startChar, rest] = count(rest.slice(1), "after '.'");
    if (startChar === 0) fail("character offset is zero");
  }
  const startLetters = /^[bdfgiMhnRrV]*/.exec(rest)?.[0] ?? "";
  rest = rest.slice(startLetters.length);
  let endField: number | undefined;
  let endChar = 0;
  let endLetters = "";
  if (rest.startsWith(",")) {
    [endField, rest] = count(rest.slice(1), "after ','");
    if (endField === 0) fail("field number is zero");
    if (rest.startsWith(".")) [endChar, rest] = count(rest.slice(1), "after '.'");
    endLetters = /^[bdfgiMhnRrV]*/.exec(rest)?.[0] ?? "";
    rest = rest.slice(endLetters.length);
  }
  if (rest !== "") fail("stray character in field spec");
  const own = startLetters + endLetters;
  if (own === "") return { startField, startChar, endField, endChar, ...global };
  checkCompatible(run, own);
  const start = flagsOf(startLetters, "start");
  const end = flagsOf(endLetters, "end");
  const merged = flagsOf(own.replaceAll("b", ""), "both");
  return {
    startField,
    startChar,
    endField,
    endChar,
    ...merged,
    skipStartBlanks: start.skipStartBlanks,
    skipEndBlanks: end.skipEndBlanks
  };
}

const isBlank = (char: string | undefined) => char === " " || char === "\t" || char === "\n";

/** The offset where field `field` (1-based) begins: after its separator, or at its leading blanks. */
function fieldStart(line: string, field: number, tab: string | undefined): number {
  let at = 0;
  for (let skip = field - 1; skip > 0 && at < line.length; skip -= 1) {
    if (tab !== undefined) {
      while (at < line.length && line[at] !== tab) at += 1;
      if (at < line.length) at += 1;
    } else {
      while (at < line.length && isBlank(line[at])) at += 1;
      while (at < line.length && !isBlank(line[at])) at += 1;
    }
  }
  return at;
}

function keySpan(line: string, key: Key, tab: string | undefined): string {
  let start = fieldStart(line, key.startField, tab);
  if (key.skipStartBlanks) while (start < line.length && isBlank(line[start])) start += 1;
  start = Math.min(line.length, start + key.startChar - 1);
  let end = line.length;
  if (key.endField !== undefined) {
    end = fieldStart(line, key.endField, tab);
    if (key.endChar === 0) {
      if (tab !== undefined) while (end < line.length && line[end] !== tab) end += 1;
      else {
        while (end < line.length && isBlank(line[end])) end += 1;
        while (end < line.length && !isBlank(line[end])) end += 1;
      }
    } else {
      if (key.skipEndBlanks) while (end < line.length && isBlank(line[end])) end += 1;
      end = Math.min(line.length, end + key.endChar);
    }
  }
  return end <= start ? "" : line.slice(start, end);
}

/** A decimal number as `-n` reads it: sign, integer digits without leading zeros, fraction without trailing zeros. */
type Decimal = { readonly negative: boolean; readonly whole: string; readonly fraction: string };

function decimal(text: string): { value: Decimal; rest: string } {
  const match = /^[ \t\n]*(-?)(\d*)(?:\.(\d*))?/.exec(text) as RegExpExecArray;
  const whole = (match[2] as string).replace(/^0+/, "");
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  const digits = (match[2] as string) !== "" || (match[3] ?? "") !== "";
  const zero = whole === "" && fraction === "";
  return {
    value: { negative: match[1] === "-" && !zero, whole, fraction },
    rest: digits ? text.slice(match[0].length) : text
  };
}

function compareDecimal(a: Decimal, b: Decimal): number {
  if (a.negative !== b.negative) return a.negative ? -1 : 1;
  let diff = a.whole.length - b.whole.length;
  if (diff === 0) diff = a.whole < b.whole ? -1 : a.whole > b.whole ? 1 : 0;
  if (diff === 0) diff = a.fraction < b.fraction ? -1 : a.fraction > b.fraction ? 1 : 0;
  return a.negative ? -Math.sign(diff) : Math.sign(diff);
}

const UNITS = "KMGTPEZYRQ";
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** A key's text prepared once per line for its ordering. */
type Prepared = string | number | Decimal | { readonly unit: number; readonly value: Decimal } | Float | undefined;

function prepare(text: string, key: Key): Prepared {
  switch (key.ordering) {
    case "n":
      return decimal(text).value;
    case "h": {
      const { value, rest } = decimal(text);
      const suffix = rest === text ? undefined : rest[0];
      const unit = suffix === undefined ? 0 : suffix === "k" ? 1 : UNITS.indexOf(suffix) + 1;
      return { unit: value.negative ? -unit : unit, value };
    }
    case "g": {
      const parsed = parseFloat(text, BINARY128);
      return parsed.end === 0 ? undefined : parsed.value;
    }
    case "M":
      return (
        MONTHS.indexOf(
          text
            .replace(/^[ \t\n]*/, "")
            .slice(0, 3)
            .toUpperCase()
        ) + 1
      );
    case "V":
      return text;
    default: {
      let result = text;
      if (key.dictionary) result = result.replace(/[^ \t\nA-Za-z0-9]/g, "");
      if (key.printable) result = result.replace(/[^\x20-\x7e]/g, "");
      if (key.fold) result = result.toUpperCase();
      return result;
    }
  }
}

function order(char: string | undefined): number {
  if (char === undefined || (char >= "0" && char <= "9")) return 0;
  if (/[A-Za-z]/.test(char)) return char.charCodeAt(0);
  if (char === "~") return -1;
  return char.charCodeAt(0) + 256;
}

const isDigit = (char: string | undefined) => char !== undefined && char >= "0" && char <= "9";

/** The Debian version comparison: non-digit runs by `order`, digit runs numerically. */
function versionCompare(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    while ((i < a.length && !isDigit(a[i])) || (j < b.length && !isDigit(b[j]))) {
      const diff = order(a[i]) - order(b[j]);
      if (diff !== 0) return diff;
      i += 1;
      j += 1;
    }
    while (a[i] === "0") i += 1;
    while (b[j] === "0") j += 1;
    let first = 0;
    while (isDigit(a[i]) && isDigit(b[j])) {
      if (first === 0) first = a.charCodeAt(i) - b.charCodeAt(j);
      i += 1;
      j += 1;
    }
    if (isDigit(a[i])) return 1;
    if (isDigit(b[j])) return -1;
    if (first !== 0) return first;
  }
  return 0;
}

/** `-V`: file names by version, with `.`/`..`/hidden names first and suffixes like `.tar.gz` compared last. */
function fileVersionCompare(a: string, b: string): number {
  if (a === b) return 0;
  for (const special of ["", ".", ".."]) {
    if (a === special) return -1;
    if (b === special) return 1;
  }
  const hiddenA = a.startsWith(".");
  const hiddenB = b.startsWith(".");
  if (hiddenA !== hiddenB) return hiddenA ? -1 : 1;
  const strip = (text: string) => text.replace(/(?:\.[A-Za-z~][A-Za-z0-9~]*)*$/, "");
  const [x, y] = hiddenA ? [a.slice(1), b.slice(1)] : [a, b];
  const result = versionCompare(strip(x), strip(y)) || versionCompare(x, y);
  return result !== 0 ? result : a < b ? -1 : 1;
}

function comparePrepared(ordering: Ordering, a: Prepared, b: Prepared): number {
  switch (ordering) {
    case "n":
      return compareDecimal(a as Decimal, b as Decimal);
    case "h": {
      const x = a as { unit: number; value: Decimal };
      const y = b as { unit: number; value: Decimal };
      return Math.sign(x.unit - y.unit) || compareDecimal(x.value, y.value);
    }
    case "g": {
      const x = a as Float | undefined;
      const y = b as Float | undefined;
      if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? -1 : 1;
      if (x.kind === "nan" || y.kind === "nan") return x.kind === y.kind ? 0 : x.kind === "nan" ? -1 : 1;
      return compareFloats(x, y);
    }
    case "M":
      return Math.sign((a as number) - (b as number));
    case "V":
      return Math.sign(fileVersionCompare(a as string, b as string));
    default:
      return a === b ? 0 : (a as string) < (b as string) ? -1 : 1;
  }
}

/** A line and its keys, prepared once. */
type Item = { readonly line: string; readonly keys: readonly Prepared[] };

type Settings = {
  readonly keys: readonly Key[];
  readonly tab: string | undefined;
  readonly lastResort: boolean;
  readonly reverse: boolean;
};

function item(line: string, settings: Settings): Item {
  return { line, keys: settings.keys.map((key) => prepare(keySpan(line, key, settings.tab), key)) };
}

function comparator(settings: Settings): (a: Item, b: Item) => number {
  return (a, b) => {
    for (const [index, key] of settings.keys.entries()) {
      const diff = comparePrepared(key.ordering, a.keys[index], b.keys[index]);
      if (diff !== 0) return key.reverse ? -diff : diff;
    }
    if (!settings.lastResort) return 0;
    const diff = a.line === b.line ? 0 : a.line < b.line ? -1 : 1;
    return settings.reverse ? -diff : diff;
  };
}

export default utility({
  name: "sort",
  usage: "[OPTION]... [FILE]...",
  summary:
    "Write the sorted concatenation of all FILE(s) to standard output. With no FILE, or when FILE is -, read standard input.\nComparison is bytewise (C locale); lines equal by every key are ordered bytewise unless -s or -u.\nKEYDEF is F[.C][OPTS][,F[.C][OPTS]] for start and stop position, where F is a field number and C a character\nposition in the field, both counted from 1; OPTS are one or more of bdfgiMhnrV, which override global ordering options for that key.",
  usageStatus: 2,
  options: [
    { key: "b", short: "b", long: "ignore-leading-blanks", help: "ignore leading blanks" },
    { key: "d", short: "d", long: "dictionary-order", help: "consider only blanks and alphanumeric characters" },
    { key: "f", short: "f", long: "ignore-case", help: "fold lower case to upper case characters" },
    { key: "g", short: "g", long: "general-numeric-sort", help: "compare according to general numerical value" },
    { key: "i", short: "i", long: "ignore-nonprinting", help: "consider only printable characters" },
    { key: "M", short: "M", long: "month-sort", help: "compare (unknown) < 'JAN' < ... < 'DEC'" },
    { key: "h", short: "h", long: "human-numeric-sort", help: "compare human readable numbers (e.g., 2K 1G)" },
    { key: "n", short: "n", long: "numeric-sort", help: "compare according to string numerical value" },
    { key: "r", short: "r", long: "reverse", help: "reverse the result of comparisons" },
    { key: "V", short: "V", long: "version-sort", help: "natural sort of (version) numbers within text" },
    {
      key: "c",
      short: "c",
      long: "check",
      arg: "optional",
      value: "diagnose-first",
      help: "check for sorted input; do not sort"
    },
    { key: "C", short: "C", help: "like -c, but do not report first bad line" },
    {
      key: "k",
      short: "k",
      long: "key",
      arg: "required",
      value: "KEYDEF",
      help: "sort via a key; KEYDEF gives location and type"
    },
    { key: "m", short: "m", long: "merge", help: "merge already sorted files; do not sort" },
    {
      key: "o",
      short: "o",
      long: "output",
      arg: "required",
      value: "FILE",
      help: "write result to FILE instead of standard output"
    },
    { key: "s", short: "s", long: "stable", help: "stabilize sort by disabling last-resort comparison" },
    {
      key: "t",
      short: "t",
      long: "field-separator",
      arg: "required",
      value: "SEP",
      help: "use SEP instead of non-blank to blank transition"
    },
    {
      key: "u",
      short: "u",
      long: "unique",
      help: "with -c, check for strict ordering; without -c, output only the first of an equal run"
    },
    { key: "z", short: "z", long: "zero-terminated", help: "line delimiter is NUL, not newline" }
  ],
  main(run) {
    const { options } = run;
    const globalLetters = "bdfgiMhnrV"
      .split("")
      .filter((letter) => options.has(letter))
      .join("");
    checkCompatible(run, globalLetters);
    const global = flagsOf(globalLetters, "both");
    const tabText = options.value("t");
    let tab: string | undefined;
    if (tabText !== undefined) {
      const bytes = utf8Bin(tabText);
      if (bytes === "\\0") tab = "\0";
      else if (bytes.length !== 1) run.fail(`multi-character tab ${localeQuote(bytes)}`, 2);
      else tab = bytes;
    }
    let keys = options.values("k").map((spec) => parseKey(run, spec, global));
    if (keys.length === 0) keys = [{ startField: 1, startChar: 1, endField: undefined, endChar: 0, ...global }];
    const unique = options.has("u");
    const settings: Settings = { keys, tab, lastResort: !(options.has("s") || unique), reverse: global.reverse };
    const compare = comparator(settings);
    const terminator = options.has("z") ? "\0" : "\n";
    const operands = run.operands.length === 0 ? ["-"] : run.operands;
    const check = options.has("c") || options.has("C");
    if (check && operands.length > 1)
      run.fail(`extra operand ${localeQuote(utf8Bin(operands[1] as string))} not allowed with -c`, 2);
    const files: Item[][] = [];
    for (const operand of operands) {
      let fd: number;
      try {
        fd = openInput(run.sys, operand);
      } catch (error) {
        return run.fail(`cannot read: ${quotef(operand)}: ${strerror(error)}`, 2);
      }
      let text = "";
      try {
        for (const chunk of chunks(run.sys, fd)) text += bin(chunk);
      } catch (error) {
        return run.fail(`read failed: ${quotef(operand)}: ${strerror(error)}`, 2);
      } finally {
        closeInput(run.sys, fd);
      }
      const lines = text.split(terminator);
      if (lines[lines.length - 1] === "") lines.pop();
      files.push(lines.map((line) => item(line, settings)));
    }
    if (check) {
      const lines = files[0] as Item[];
      for (let at = 1; at < lines.length; at += 1) {
        const diff = compare(lines[at - 1] as Item, lines[at] as Item);
        if (diff > 0 || (unique && diff === 0)) {
          if (!options.has("C") && options.value("c") !== "quiet" && options.value("c") !== "silent") {
            run.out.flush();
            run.error(`${operands[0] as string}:${at + 1}: disorder: ${(lines[at] as Item).line}`, 1);
          }
          return 1;
        }
      }
      return 0;
    }
    let sorted: Item[];
    if (options.has("m")) {
      sorted = [];
      const heads = files.map(() => 0);
      for (;;) {
        let best = -1;
        files.forEach((lines, index) => {
          const head = lines[heads[index] as number];
          if (head === undefined) return;
          if (best === -1 || compare(head, (files[best] as Item[])[heads[best] as number] as Item) < 0) best = index;
        });
        if (best === -1) break;
        sorted.push((files[best] as Item[])[heads[best] as number] as Item);
        heads[best] = (heads[best] as number) + 1;
      }
    } else sorted = files.flat().sort(compare);
    let out = run.out;
    const output = options.value("o");
    if (output !== undefined) {
      try {
        out = new Output(
          run.sys,
          run.sys.openat(AT.AT_FDCWD, output, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o666)
        );
      } catch (error) {
        return run.fail(`open failed: ${quotef(output)}: ${strerror(error)}`, 2);
      }
    }
    let previous: Item | undefined;
    for (const entry of sorted) {
      if (unique && previous !== undefined && compare(previous, entry) === 0) continue;
      out.bin(`${entry.line}${terminator}`);
      previous = entry;
    }
    if (out !== run.out) {
      out.flush();
      run.sys.close(out.fd);
    }
    return 0;
  }
});
