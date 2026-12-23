import { helpText } from "./lib/args.ts";
import { utf8Bin } from "./lib/bytes.ts";
import { utility } from "./lib/util.ts";

const USAGE = "[-neE] [STRING]...";
const SUMMARY = [
  "Echo the STRING(s), separated by spaces, to standard output.",
  "  -n  do not output the trailing newline",
  "  -e  interpret backslash escapes: \\\\ \\a \\b \\c (stop) \\e \\f \\n \\r \\t \\v \\0NNN \\xHH",
  "  -E  do not interpret backslash escapes (default)",
  "Only leading arguments made of n, e and E are options. With POSIXLY_CORRECT set, escapes are",
  "always interpreted and only a first argument of exactly -n is an option.",
  "--help and --version are recognized only as the sole argument."
].join("\n");

const SIMPLE: Readonly<Record<string, string>> = {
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

/** `-e`'s escapes over a byte string; `stopped` when `\c` ended all output. */
function interpret(text: string): { readonly bytes: string; readonly stopped: boolean } {
  let bytes = "";
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] as string;
    const next = text[at + 1];
    if (char !== "\\" || next === undefined) {
      bytes += char;
      continue;
    }
    if (next === "c") return { bytes, stopped: true };
    const simple = SIMPLE[next];
    if (simple !== undefined) {
      bytes += simple;
      at += 1;
      continue;
    }
    const octal = /^0?([0-7]{1,3})/.exec(text.slice(at + 1));
    const hex = /^x([0-9a-fA-F]{1,2})/.exec(text.slice(at + 1));
    if (next === "0" && octal === null) {
      bytes += "\0";
      at += 1;
    } else if (octal !== null) {
      bytes += String.fromCharCode(parseInt(octal[1] as string, 8) & 0xff);
      at += octal[0].length;
    } else if (hex !== null) {
      bytes += String.fromCharCode(parseInt(hex[1] as string, 16));
      at += hex[0].length;
    } else bytes += char;
  }
  return { bytes, stopped: false };
}

export default utility({
  name: "echo",
  usage: USAGE,
  summary: SUMMARY,
  options: [],
  parse: false,
  main(run) {
    const args = run.operands;
    const posix = run.env["POSIXLY_CORRECT"] !== undefined;
    if (!posix && args.length === 1 && args[0] === "--help") {
      run.out.text(helpText(run.name, USAGE, SUMMARY, []));
      return 0;
    }
    if (!posix && args.length === 1 && args[0] === "--version") {
      run.out.text(`${run.name} (nuriteo coreutils) 0.1\n`);
      return 0;
    }
    let newline = true;
    let escapes = posix;
    let first = 0;
    if (posix) {
      if (args[0] === "-n") {
        newline = false;
        first = 1;
      }
    } else {
      for (; first < args.length && /^-[neE]+$/.test(args[first] as string); first += 1) {
        for (const flag of (args[first] as string).slice(1)) {
          if (flag === "n") newline = false;
          else escapes = flag === "e";
        }
      }
    }
    const words = args.slice(first).map(utf8Bin);
    for (const [index, word] of words.entries()) {
      if (index > 0) run.out.bin(" ");
      if (!escapes) {
        run.out.bin(word);
        continue;
      }
      const { bytes, stopped } = interpret(word);
      run.out.bin(bytes);
      if (stopped) return 0;
    }
    if (newline) run.out.bin("\n");
    return 0;
  }
});
