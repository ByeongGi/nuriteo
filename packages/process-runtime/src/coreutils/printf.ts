import { helpText } from "./lib/args.ts";
import { reporter } from "./lib/diagnostics.ts";
import { printfTo } from "./lib/printf.ts";
import { utility } from "./lib/util.ts";

const USAGE = "FORMAT [ARGUMENT]...";
const SUMMARY = [
  "Print ARGUMENT(s) according to FORMAT, reusing FORMAT while arguments remain.",
  "Escapes: \\\" \\\\ \\a \\b \\c (stop) \\e \\f \\n \\r \\t \\v \\NNN \\xHH \\uHHHH \\UHHHHHHHH.",
  "Conversions: %d %i %o %u %x %X %f %F %e %E %g %G %a %A %c %s, %b (ARGUMENT's escapes, octal as \\0NNN),",
  "%q (ARGUMENT quoted for reuse as shell input) and %%. Numbers may be 'c (the byte's code), 0x hex or 0 octal.",
  "Floating conversions use IEEE binary128, as long double on the reference; bytes are not decoded (C locale).",
  "--help and --version are recognized only as the sole argument."
].join("\n");

export default utility({
  name: "printf",
  usage: USAGE,
  summary: SUMMARY,
  options: [],
  parse: false,
  main(run) {
    let args = run.operands;
    if (args.length === 1 && args[0] === "--help") {
      run.out.text(helpText(run.name, USAGE, SUMMARY, []));
      return 0;
    }
    if (args.length === 1 && args[0] === "--version") {
      run.out.text(`${run.name} (nuriteo coreutils) 0.1\n`);
      return 0;
    }
    if (args[0] === "--") args = args.slice(1);
    const report = reporter(run);
    const [format, ...rest] = args;
    if (format === undefined) {
      report(`missing operand\nTry '${run.context.argv[0] ?? run.name} --help' for more information.`);
      return 1;
    }
    return printfTo(format, rest, "gnu", (bytes) => run.out.bin(bytes), report);
  }
});
