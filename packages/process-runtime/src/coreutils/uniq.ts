import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { utf8Bin } from "./lib/bytes.ts";
import { quote, quotef, strerror } from "./lib/errors.ts";
import { closeInput, lines, openInput, Output } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

/** How groups are separated: `-D`'s methods and `--group`'s. */
const ALL_REPEATED = ["none", "prepend", "separate"] as const;
const GROUP = ["separate", "prepend", "append", "both"] as const;

function choice<T extends string>(
  run: Run,
  option: string,
  value: string | undefined,
  allowed: readonly T[],
  fallback: T
): T {
  if (value === undefined) return fallback;
  const matches = allowed.filter((name) => name.startsWith(value));
  const exact = allowed.find((name) => name === value);
  if (exact !== undefined) return exact;
  if (matches.length === 1) return matches[0] as T;
  const list = allowed.map((name) => `  - ${quote(name)}`).join("\n");
  return run.usage(
    `${matches.length === 0 ? "invalid" : "ambiguous"} argument ${quote(value)} for ${quote(`--${option}`)}\nValid arguments are:\n${list}`
  );
}

function count(run: Run, value: string | undefined, what: string): number {
  if (value === undefined) return 0;
  if (!/^\d+$/.test(value)) run.fail(`${utf8Bin(value)}: invalid number of ${what}`);
  return Math.min(Number(value), Number.MAX_SAFE_INTEGER);
}

const BLANK = /[ \t]/;

/** The part of a line uniq compares: fields then bytes skipped, at most `width` bytes, folded with -i. */
function key(line: string, fields: number, chars: number, width: number | undefined, fold: boolean): string {
  let at = 0;
  for (let field = 0; field < fields && at < line.length; field += 1) {
    while (at < line.length && BLANK.test(line[at] as string)) at += 1;
    while (at < line.length && !BLANK.test(line[at] as string)) at += 1;
  }
  let text = line.slice(Math.min(at + chars, line.length));
  if (width !== undefined) text = text.slice(0, width);
  return fold ? text.toLowerCase() : text;
}

export default utility({
  name: "uniq",
  usage: "[OPTION]... [INPUT [OUTPUT]]",
  summary:
    "Filter adjacent matching lines from INPUT (or standard input), writing to OUTPUT (or standard output).\nWith no options, matching lines are merged to the first occurrence. A field is a run of blanks, then non-blanks; fields are skipped before characters.\nComparison is bytewise; -i folds ASCII case only (C locale).",
  options: [
    { key: "c", short: "c", long: "count", help: "prefix lines by the number of occurrences" },
    { key: "d", short: "d", long: "repeated", help: "only print duplicate lines, one for each group" },
    { key: "D", short: "D", help: "print all duplicate lines" },
    {
      key: "D",
      long: "all-repeated",
      arg: "optional",
      value: "METHOD",
      help: "like -D, but allow separating groups with an empty line; METHOD={none(default),prepend,separate}"
    },
    {
      key: "f",
      short: "f",
      long: "skip-fields",
      arg: "required",
      value: "N",
      help: "avoid comparing the first N fields"
    },
    {
      key: "group",
      long: "group",
      arg: "optional",
      value: "METHOD",
      help: "show all items, separating groups with an empty line; METHOD={separate(default),prepend,append,both}"
    },
    { key: "i", short: "i", long: "ignore-case", help: "ignore differences in case when comparing" },
    {
      key: "s",
      short: "s",
      long: "skip-chars",
      arg: "required",
      value: "N",
      help: "avoid comparing the first N characters"
    },
    { key: "u", short: "u", long: "unique", help: "only print unique lines" },
    { key: "z", short: "z", long: "zero-terminated", help: "line delimiter is NUL, not newline" },
    {
      key: "w",
      short: "w",
      long: "check-chars",
      arg: "required",
      value: "N",
      help: "compare no more than N characters in lines"
    }
  ],
  main(run) {
    const { options, operands } = run;
    if (operands.length > 2) run.usage(`extra operand ${quote(operands[2] as string)}`);
    const fields = count(run, options.value("f"), "fields to skip");
    const chars = count(run, options.value("s"), "bytes to skip");
    const width = options.has("w") ? count(run, options.value("w"), "bytes to compare") : undefined;
    const fold = options.has("i");
    const counts = options.has("c");
    const allRepeated = options.has("D")
      ? choice(run, "all-repeated", options.value("D"), ALL_REPEATED, "none")
      : undefined;
    const group = options.has("group") ? choice(run, "group", options.value("group"), GROUP, "separate") : undefined;
    if (counts && allRepeated !== undefined)
      run.usage("printing all duplicated lines and repeat counts is meaningless");
    if (group !== undefined && (counts || allRepeated !== undefined || options.has("d") || options.has("u")))
      run.usage("--group is mutually exclusive with -c/-d/-D/-u");
    const repeatedOnly = options.has("d") || allRepeated !== undefined;
    const uniqueOnly = options.has("u");
    const terminator = options.has("z") ? "\0" : "\n";
    const input = operands[0] ?? "-";
    let fd: number;
    try {
      fd = openInput(run.sys, input);
    } catch (error) {
      return run.fail(`${quotef(input)}: ${strerror(error)}`);
    }
    let out = run.out;
    const output = operands[1];
    if (output !== undefined && output !== "-") {
      try {
        out = new Output(
          run.sys,
          run.sys.openat(AT.AT_FDCWD, output, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o666)
        );
      } catch (error) {
        return run.fail(`${quotef(output)}: ${strerror(error)}`);
      }
    }
    let groupLines: string[] = [];
    let groupKey: string | undefined;
    let groups = 0;
    const terminated = (line: string) => (line.endsWith(terminator) ? line : `${line}${terminator}`);
    const flush = () => {
      if (groupLines.length === 0) return;
      const repeated = groupLines.length > 1;
      if (group !== undefined) {
        if (groups > 0 || group === "prepend" || group === "both") out.bin(terminator);
        for (const line of groupLines) out.bin(terminated(line));
      } else if (allRepeated !== undefined) {
        if (repeated) {
          if ((allRepeated === "separate" && groups > 0) || allRepeated === "prepend") out.bin(terminator);
          for (const line of groupLines) out.bin(terminated(line));
          groups += 1;
        }
        groupLines = [];
        return;
      } else if (!(repeatedOnly && !repeated) && !(uniqueOnly && repeated)) {
        out.bin(`${counts ? `${String(groupLines.length).padStart(7)} ` : ""}${terminated(groupLines[0] as string)}`);
      }
      groups += 1;
      groupLines = [];
    };
    try {
      for (const line of lines(run.sys, fd, terminator)) {
        const body = line.endsWith(terminator) ? line.slice(0, -1) : line;
        const lineKey = key(body, fields, chars, width, fold);
        if (lineKey !== groupKey) flush();
        groupKey = lineKey;
        groupLines.push(line);
      }
      flush();
      if (group !== undefined && groups > 0 && (group === "append" || group === "both")) out.bin(terminator);
    } catch (error) {
      run.error(`${quotef(input)}: ${strerror(error)}`);
    } finally {
      closeInput(run.sys, fd);
    }
    if (out !== run.out) {
      out.flush();
      run.sys.close(out.fd);
    }
    return 0;
  }
});
