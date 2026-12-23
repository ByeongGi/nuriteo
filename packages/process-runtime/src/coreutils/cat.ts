import { bin } from "./lib/bytes.ts";
import { strerror } from "./lib/errors.ts";
import { chunks, closeInput, openInput } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

/** `-v`'s notation for a byte: `^X` for controls, `M-` for the high half. */
function visible(byte: number, tabs: boolean): string {
  if (byte >= 128) return `M-${visible(byte - 128, true)}`;
  if (byte === 9 && !tabs) return "\t";
  if (byte < 32) return `^${String.fromCharCode(byte + 64)}`;
  if (byte === 127) return "^?";
  return String.fromCharCode(byte);
}

/** Numbering and blank-line state carries across files, as GNU cat's does. */
type Lines = { number: number; blanks: number; atStart: boolean };

function decorate(run: Run, data: string, state: Lines): string {
  const { options } = run;
  const all = options.has("A");
  const ends = all || options.has("E") || options.has("e");
  const tabs = all || options.has("T") || options.has("t");
  const nonprinting = all || options.has("v") || options.has("e") || options.has("t");
  const nonblank = options.has("b");
  const number = nonblank || options.has("n");
  const squeeze = options.has("s");
  let out = "";
  for (let at = 0; at < data.length; at += 1) {
    const char = data[at] as string;
    if (state.atStart) {
      const blank = char === "\n";
      if (blank) state.blanks += 1;
      else state.blanks = 0;
      if (squeeze && blank && state.blanks > 1) continue;
      if (number && !(nonblank && blank)) {
        state.number += 1;
        out += `${String(state.number).padStart(6)}\t`;
      }
      state.atStart = false;
    }
    if (char === "\n") {
      out += ends ? "$\n" : "\n";
      state.atStart = true;
      continue;
    }
    const byte = char.charCodeAt(0);
    out += nonprinting || (tabs && byte === 9) ? visible(byte, tabs) : char;
  }
  return out;
}

export default utility({
  name: "cat",
  usage: "[OPTION]... [FILE]...",
  summary:
    "Concatenate FILE(s) to standard output. With no FILE, or when FILE is -, read standard input. Bytes pass through unchanged.",
  options: [
    { key: "A", short: "A", long: "show-all", help: "equivalent to -vET" },
    { key: "b", short: "b", long: "number-nonblank", help: "number nonempty output lines, overrides -n" },
    { key: "e", short: "e", help: "equivalent to -vE" },
    { key: "E", short: "E", long: "show-ends", help: "display $ at end of each line" },
    { key: "n", short: "n", long: "number", help: "number all output lines" },
    { key: "s", short: "s", long: "squeeze-blank", help: "suppress repeated empty output lines" },
    { key: "t", short: "t", help: "equivalent to -vT" },
    { key: "T", short: "T", long: "show-tabs", help: "display TAB characters as ^I" },
    { key: "u", short: "u", help: "(ignored)" },
    { key: "v", short: "v", long: "show-nonprinting", help: "use ^ and M- notation, except for LFD and TAB" }
  ],
  main(run) {
    const plain = !run.options.given.some(([key]) => key !== "u");
    const state: Lines = { number: 0, blanks: 0, atStart: true };
    for (const operand of run.operands.length === 0 ? ["-"] : run.operands) {
      let fd: number;
      try {
        fd = openInput(run.sys, operand);
      } catch (error) {
        run.error(`${operand}: ${strerror(error)}`);
        continue;
      }
      try {
        for (const chunk of chunks(run.sys, fd)) {
          if (plain) run.out.bytes(chunk);
          else run.out.bin(decorate(run, bin(chunk), state));
          if (fd === 0) run.out.flush();
        }
      } catch (error) {
        run.error(`${operand}: ${strerror(error)}`);
      } finally {
        closeInput(run.sys, fd);
      }
    }
    return 0;
  }
});
