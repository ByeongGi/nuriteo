import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { errnoOf, quotef, strerror } from "./lib/errors.ts";
import { chunks, closeInput, openInput } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { mode: MODE } = SYSCALL_FLAGS;

/** The counters in the order wc prints them. */
const COUNTERS = ["l", "w", "m", "c", "L"] as const;
type Counter = (typeof COUNTERS)[number];
type Counts = Record<Counter, number>;

const SPACE = new Uint8Array(256);
for (const byte of [9, 10, 11, 12, 13, 32]) SPACE[byte] = 1;

/** Running counts over one input, carried across chunk boundaries. */
class Tally {
  lines = 0;
  words = 0;
  bytes = 0;
  longest = 0;
  #column = 0;
  #inWord = false;

  add(chunk: Uint8Array, columns: boolean): void {
    this.bytes += chunk.byteLength;
    let { lines, words } = this;
    let inWord = this.#inWord;
    for (let at = 0; at < chunk.byteLength; at += 1) {
      const byte = chunk[at] as number;
      if (byte === 10) lines += 1;
      if (SPACE[byte] === 1) inWord = false;
      else if (!inWord && byte > 32 && byte < 127) {
        inWord = true;
        words += 1;
      }
    }
    this.lines = lines;
    this.words = words;
    this.#inWord = inWord;
    if (columns) this.#measure(chunk);
  }

  /** `-L`: display columns in the C locale, tabs to the next multiple of 8, unprintable bytes taking none. */
  #measure(chunk: Uint8Array): void {
    let column = this.#column;
    let longest = this.longest;
    for (let at = 0; at < chunk.byteLength; at += 1) {
      const byte = chunk[at] as number;
      if (byte === 10 || byte === 13 || byte === 12) {
        longest = Math.max(longest, column);
        column = 0;
      } else if (byte === 9) column += 8 - (column % 8);
      else if (byte >= 32 && byte < 127) column += 1;
    }
    this.#column = column;
    this.longest = Math.max(longest, column);
  }

  counts(): Counts {
    return { l: this.lines, w: this.words, m: this.bytes, c: this.bytes, L: this.longest };
  }
}

/** GNU's column width: the digits of the regular inputs' total size, at least 7 when any input is not a regular file. */
function width(run: Run, operands: readonly string[], selected: readonly Counter[]): number {
  if (selected.length === 1 && operands.length === 1) return 1;
  let total = 0;
  let irregular = false;
  for (const operand of operands) {
    try {
      const stat = operand === "-" ? run.sys.fstat(0) : run.sys.newfstatat(SYSCALL_FLAGS.at.AT_FDCWD, operand, 0);
      if ((stat.st_mode & MODE.S_IFMT) === MODE.S_IFREG) total += stat.st_size;
      else irregular = true;
    } catch (error) {
      if (errnoOf(error) === undefined) throw error;
    }
  }
  return Math.max(String(total).length, irregular ? 7 : 1);
}

export default utility({
  name: "wc",
  usage: "[OPTION]... [FILE]...",
  summary:
    "Print newline, word, and byte counts for each FILE, and a total line if more than one FILE is given.\nA word starts at a printable byte and ends at space, tab, newline, vertical tab, form feed or carriage return.\nWith no FILE, or when FILE is -, read standard input. Characters are bytes, as in the C locale.",
  options: [
    { key: "c", short: "c", long: "bytes", help: "print the byte counts" },
    { key: "m", short: "m", long: "chars", help: "print the character counts (bytes in the C locale)" },
    { key: "l", short: "l", long: "lines", help: "print the newline counts" },
    { key: "L", short: "L", long: "max-line-length", help: "print the maximum display width" },
    { key: "w", short: "w", long: "words", help: "print the word counts" }
  ],
  main(run) {
    const chosen = COUNTERS.filter((counter) => run.options.has(counter));
    const selected: readonly Counter[] = chosen.length === 0 ? ["l", "w", "c"] : chosen;
    const named = run.operands.length > 0;
    const operands = named ? run.operands : ["-"];
    const columns = width(run, operands, selected);
    const line = (counts: Counts, name: string | undefined) =>
      `${selected.map((counter) => String(counts[counter]).padStart(columns)).join(" ")}${name === undefined ? "" : ` ${name}`}\n`;
    const total: Counts = { l: 0, w: 0, m: 0, c: 0, L: 0 };
    for (const operand of operands) {
      let fd: number;
      try {
        fd = openInput(run.sys, operand);
      } catch (error) {
        run.error(`${quotef(operand)}: ${strerror(error)}`);
        continue;
      }
      const tally = new Tally();
      try {
        for (const chunk of chunks(run.sys, fd)) tally.add(chunk, selected.includes("L"));
      } catch (error) {
        run.error(`${quotef(operand)}: ${strerror(error)}`);
      } finally {
        closeInput(run.sys, fd);
      }
      const counts = tally.counts();
      for (const counter of COUNTERS)
        total[counter] = counter === "L" ? Math.max(total.L, counts.L) : total[counter] + counts[counter];
      run.out.text(line(counts, named ? operand : undefined));
    }
    if (operands.length > 1) run.out.text(line(total, "total"));
    return 0;
  }
});
