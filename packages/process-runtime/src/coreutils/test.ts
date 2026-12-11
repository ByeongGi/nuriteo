import { helpText } from "./lib/args.ts";
import { reporter } from "./lib/diagnostics.ts";
import { evaluateTest } from "./lib/test.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const USAGE = "EXPRESSION\n  or:  [ EXPRESSION ]\n  or:  [ OPTION";
const SUMMARY = [
  "Exit with the status determined by EXPRESSION: 0 true, 1 false, 2 on a syntax error.",
  "An omitted EXPRESSION is false. EXPRESSION is one of:",
  "  ( EXPR )  ! EXPR  EXPR1 -a EXPR2  EXPR1 -o EXPR2",
  "  STRING  -n STRING  -z STRING  STRING1 = STRING2  STRING1 == STRING2  STRING1 != STRING2",
  "  INTEGER1 -eq|-ne|-lt|-le|-gt|-ge INTEGER2 (an INTEGER may be -l STRING, its length)",
  "  FILE1 -ef|-nt|-ot FILE2",
  "  -b|-c|-d|-e|-f|-g|-G|-h|-k|-L|-N|-O|-p|-r|-s|-S|-u|-w|-x FILE  -t FD",
  "Arguments are counted as POSIX says. Only [ honors --help and --version, as its sole option."
].join("\n");

function evaluate(run: Run, args: readonly string[]): number {
  return evaluateTest(args, run.sys, "gnu", reporter(run));
}

export default utility({
  name: "test",
  usage: USAGE,
  summary: SUMMARY,
  options: [],
  parse: false,
  main: (run) => evaluate(run, run.operands)
});

export const bracket = utility({
  name: "[",
  usage: USAGE,
  summary: SUMMARY,
  options: [],
  parse: false,
  main(run) {
    const args = run.operands;
    if (args.length === 1 && args[0] === "--help") {
      run.out.text(helpText("test", USAGE, SUMMARY, []));
      return 0;
    }
    if (args.length === 1 && args[0] === "--version") {
      run.out.text("[ (nuriteo coreutils) 0.1\n");
      return 0;
    }
    if (args[args.length - 1] !== "]") {
      reporter(run)("missing ']'");
      return 2;
    }
    return evaluate(run, args.slice(0, -1));
  }
});
