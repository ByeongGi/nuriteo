import { utf8Bin } from "./lib/bytes.ts";
import { quotef, strerror } from "./lib/errors.ts";
import { closeInput, lines, openInput } from "./lib/io.ts";
import { localeQuote } from "./lib/quote.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

/** Selected positions as sorted, merged, 1-based inclusive ranges; `high` is Infinity for `N-`. */
type Range = { readonly low: number; readonly high: number };

const MAX = 2 ** 53 - 1;

function parseList(run: Run, list: string, fields: boolean): Range[] {
  const noun = fields ? "field" : "byte/character";
  const ranges: Range[] = [];
  for (const part of list.split(/[,\s]/)) {
    const match = /^(\d*)(-?)(\d*)$/.exec(part);
    if (match === null || part === "" || part === "-") {
      if (part === "-") run.usage("invalid range with no endpoint: -");
      run.usage(`invalid ${fields ? "field value" : "byte/character position"} ${localeQuote(utf8Bin(part))}`);
    }
    const [, from = "", dash = "", to = ""] = match;
    for (const digits of [from, to]) {
      if (digits !== "" && Number(digits) > MAX)
        run.usage(`${fields ? "field number" : "byte/character offset"} ${localeQuote(digits)} is too large`);
    }
    const low = from === "" ? 1 : Number(from);
    const high = dash === "" ? low : to === "" ? Infinity : Number(to);
    if (low === 0 || high === 0)
      run.usage(`${noun === "field" ? "fields" : "byte/character positions"} are numbered from 1`);
    if (high < low) run.usage("invalid decreasing range");
    ranges.push({ low, high });
  }
  ranges.sort((a, b) => a.low - b.low);
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.low <= last.high + 1)
      merged[merged.length - 1] = { low: last.low, high: Math.max(last.high, range.high) };
    else merged.push(range);
  }
  return merged;
}

/** The selection with `--complement` applied, as ranges again. */
function complement(ranges: readonly Range[]): Range[] {
  const result: Range[] = [];
  let next = 1;
  for (const range of ranges) {
    if (range.low > next) result.push({ low: next, high: range.low - 1 });
    next = range.high + 1;
  }
  if (next !== Infinity) result.push({ low: next, high: Infinity });
  return result;
}

export default utility({
  name: "cut",
  usage: "OPTION... [FILE]...",
  summary:
    "Print selected parts of lines from each FILE to standard output. With no FILE, or when FILE is -, read standard input.\nLIST is one or more ranges separated by commas: N, N-M, N- or -M, counted from 1. Characters are bytes (C locale).",
  options: [
    { key: "b", short: "b", long: "bytes", arg: "required", value: "LIST", help: "select only these bytes" },
    { key: "c", short: "c", long: "characters", arg: "required", value: "LIST", help: "select only these characters" },
    {
      key: "d",
      short: "d",
      long: "delimiter",
      arg: "required",
      value: "DELIM",
      help: "use DELIM instead of TAB for field delimiter"
    },
    {
      key: "f",
      short: "f",
      long: "fields",
      arg: "required",
      value: "LIST",
      help: "select only these fields; also print any line that contains no delimiter character, unless -s is given"
    },
    { key: "n", short: "n", help: "(ignored)" },
    { key: "complement", long: "complement", help: "complement the set of selected bytes, characters or fields" },
    { key: "s", short: "s", long: "only-delimited", help: "do not print lines not containing delimiters" },
    {
      key: "output-delimiter",
      long: "output-delimiter",
      arg: "required",
      value: "STRING",
      help: "use STRING as the output delimiter; the default is the input delimiter"
    },
    { key: "z", short: "z", long: "zero-terminated", help: "line delimiter is NUL, not newline" }
  ],
  main(run) {
    const { options } = run;
    const kinds = (["b", "c", "f"] as const).filter((key) => options.has(key));
    if (kinds.length > 1 || options.count("b") + options.count("c") + options.count("f") > 1)
      run.usage("only one list may be specified");
    const kind = kinds[0] ?? run.usage("you must specify a list of bytes, characters, or fields");
    const fields = kind === "f";
    if (!fields && options.has("d")) run.usage("an input delimiter may be specified only when operating on fields");
    if (!fields && options.has("s"))
      run.usage("suppressing non-delimited lines makes sense\n\tonly when operating on fields");
    const delimiterText = utf8Bin(options.value("d") ?? "\t");
    if (delimiterText.length > 1) run.usage("the delimiter must be a single character");
    const delimiter = delimiterText === "" ? "\0" : delimiterText;
    let ranges = parseList(run, utf8Bin(options.value(kind) as string), fields);
    if (options.has("complement")) ranges = complement(ranges);
    const given = options.value("output-delimiter");
    const outputDelimiter = given === undefined ? (fields ? delimiter : undefined) : utf8Bin(given);
    const terminator = options.has("z") ? "\0" : "\n";
    const onlyDelimited = options.has("s");
    const cutLine = (line: string): string | undefined => {
      if (!fields) {
        const parts = ranges
          .filter((range) => range.low <= line.length)
          .map((range) => line.slice(range.low - 1, Math.min(range.high, line.length)));
        return parts.join(outputDelimiter ?? "");
      }
      if (!line.includes(delimiter)) return onlyDelimited ? undefined : line;
      const parts = line.split(delimiter);
      const chosen: string[] = [];
      for (const range of ranges) {
        if (range.low > parts.length) break;
        chosen.push(...parts.slice(range.low - 1, Math.min(range.high, parts.length)));
      }
      return chosen.join(outputDelimiter ?? delimiter);
    };
    for (const operand of run.operands.length === 0 ? ["-"] : run.operands) {
      let fd: number;
      try {
        fd = openInput(run.sys, operand);
      } catch (error) {
        run.error(`${quotef(operand)}: ${strerror(error)}`);
        continue;
      }
      try {
        for (const line of lines(run.sys, fd, terminator)) {
          const body = line.endsWith(terminator) ? line.slice(0, -1) : line;
          const cut = cutLine(body);
          if (cut !== undefined) run.out.bin(`${cut}${terminator}`);
        }
      } catch (error) {
        run.error(`${quotef(operand)}: ${strerror(error)}`);
      } finally {
        closeInput(run.sys, fd);
      }
    }
    return 0;
  }
});
