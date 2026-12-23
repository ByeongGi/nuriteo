import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Program } from "../runner.ts";
import { bin } from "./lib/bytes.ts";
import { parseCount } from "./lib/count.ts";
import { errnoOf, quote, strerror } from "./lib/errors.ts";
import { chunks, closeInput, openInput } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { seek: SEEK } = SYSCALL_FLAGS;

/** What to print: the first `count` units, or all but the last `count` (`-n -N`). */
type Mode = { readonly unit: "lines" | "bytes"; readonly count: number; readonly allBut: boolean };

/** Puts back what was read past the end of the output, so a seekable input is left where head stopped. */
function unread(run: Run, fd: number, extra: number): void {
  if (extra === 0) return;
  try {
    run.sys.lseek(fd, -extra, SEEK.SEEK_CUR);
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
  }
}

function first(run: Run, fd: number, mode: Mode, delimiter: number): void {
  let left = mode.count;
  if (left === 0) return;
  for (const chunk of chunks(run.sys, fd)) {
    let end = chunk.byteLength;
    if (mode.unit === "bytes") end = Math.min(end, left);
    else {
      for (let at = 0; at < chunk.byteLength; at += 1) {
        if (chunk[at] === delimiter && --left === 0) {
          end = at + 1;
          break;
        }
      }
    }
    run.out.bytes(chunk.subarray(0, end));
    if (mode.unit === "bytes") left -= end;
    if (left === 0) {
      unread(run, fd, chunk.byteLength - end);
      return;
    }
  }
}

/** Everything except the last `count` units, holding back only what might belong to them. */
function allBut(run: Run, fd: number, mode: Mode, delimiter: string): void {
  let pending = "";
  let ends: number[] = [];
  for (const chunk of chunks(run.sys, fd)) {
    const text = bin(chunk);
    if (mode.unit === "bytes") {
      pending += text;
      if (pending.length > mode.count) {
        run.out.bin(pending.slice(0, pending.length - mode.count));
        pending = pending.slice(pending.length - mode.count);
      }
      continue;
    }
    const base = pending.length;
    pending += text;
    for (let at = text.indexOf(delimiter); at !== -1; at = text.indexOf(delimiter, at + 1)) ends.push(base + at + 1);
    if (ends.length > mode.count) {
      const cut = ends[ends.length - mode.count - 1] as number;
      run.out.bin(pending.slice(0, cut));
      pending = pending.slice(cut);
      ends = ends.slice(ends.length - mode.count).map((end) => end - cut);
    }
  }
  if (mode.unit === "bytes") return;
  const partial = pending.length > (ends[ends.length - 1] ?? 0) ? 1 : 0;
  const extra = ends.length + partial - mode.count;
  if (extra > 0) run.out.bin(pending.slice(0, ends[extra - 1]));
}

const head = utility({
  name: "head",
  usage: "[OPTION]... [FILE]...",
  summary:
    "Print the first 10 lines of each FILE to standard output; with more than one FILE, precede each with a header.\nWith no FILE, or when FILE is -, read standard input. NUM may have a multiplier suffix: b 512, kB 1000, K 1024, MB 1000*1000, M 1024*1024, and so on for G T P E Z Y R Q; -NUM is -n NUM.",
  digits: "n",
  options: [
    {
      key: "c",
      short: "c",
      long: "bytes",
      arg: "required",
      value: "[-]NUM",
      help: "print the first NUM bytes of each file; with the leading '-', print all but the last NUM bytes"
    },
    {
      key: "n",
      short: "n",
      long: "lines",
      arg: "required",
      value: "[-]NUM",
      help: "print the first NUM lines instead of the first 10; with the leading '-', print all but the last NUM lines"
    },
    { key: "q", short: "q", long: "quiet", help: "never print headers giving file names" },
    { key: "q", long: "silent", help: "same as --quiet" },
    { key: "v", short: "v", long: "verbose", help: "always print headers giving file names" },
    { key: "z", short: "z", long: "zero-terminated", help: "line delimiter is NUL, not newline" }
  ],
  main(run) {
    const { options } = run;
    const unit = options.last("c", "n") === "c" ? "bytes" : "lines";
    let mode: Mode = { unit, count: 10, allBut: false };
    const given = options.value(unit === "bytes" ? "c" : "n");
    if (given !== undefined) {
      try {
        const { sign, value } = parseCount(given, unit);
        mode = { unit, count: value, allBut: sign === "-" };
      } catch (error) {
        run.fail((error as Error).message);
      }
    }
    const operands = run.operands.length === 0 ? ["-"] : run.operands;
    const headers = options.last("q", "v") === "v" || (options.last("q", "v") === undefined && operands.length > 1);
    const delimiter = options.has("z") ? "\0" : "\n";
    let shown = false;
    for (const operand of operands) {
      let fd: number;
      try {
        fd = openInput(run.sys, operand);
      } catch (error) {
        run.error(`cannot open ${quote(operand)} for reading: ${strerror(error)}`);
        continue;
      }
      if (headers) run.out.text(`${shown ? "\n" : ""}==> ${operand === "-" ? "standard input" : operand} <==\n`);
      shown = true;
      try {
        if (mode.allBut) allBut(run, fd, mode, delimiter);
        else first(run, fd, mode, delimiter.charCodeAt(0));
      } catch (error) {
        run.error(`error reading ${quote(operand)}: ${strerror(error)}`);
      } finally {
        closeInput(run.sys, fd);
      }
    }
    return 0;
  }
});

/** GNU's obsolete first argument `-NUM[bkm][cl]`, such as `head -5c`, rewritten as `-c NUM...`. */
function obsolete(argv: readonly string[]): readonly string[] {
  const match = /^-(\d+)([bkm]?)([cl]?)$/.exec(argv[1] ?? "");
  if (match === null || (match[2] === "" && match[3] === "")) return argv;
  const suffix = match[2] === "k" ? "K" : match[2] === "m" ? "M" : (match[2] as string);
  return [argv[0] as string, match[3] === "c" ? "-c" : "-n", `${match[1] as string}${suffix}`, ...argv.slice(2)];
}

const program: Program = (context) => head({ ...context, argv: obsolete(context.argv) });
export default program;
