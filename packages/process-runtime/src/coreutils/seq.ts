import type { Program } from "../runner.ts";
import { utf8Bin } from "./lib/bytes.ts";
import { add, BINARY128, compareFloats, multiply, parseFloat } from "./lib/float.ts";
import type { Float } from "./lib/float.ts";
import { formatFloat } from "./lib/printf.ts";
import { localeQuote } from "./lib/quote.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

/** An operand as a binary128 value, and the fraction digits its spelling shows (undefined for hex or inf). */
type Operand = { readonly text: string; readonly value: Float; readonly precision: number | undefined };

function operand(run: Run, text: string): Operand {
  const { value, end } = parseFloat(utf8Bin(text), BINARY128);
  if (end === 0 || end !== utf8Bin(text).length)
    run.usage(`invalid floating point argument: ${localeQuote(utf8Bin(text))}`);
  if (value.kind === "nan") run.usage(`invalid 'not-a-number' argument: ${localeQuote(utf8Bin(text))}`);
  const decimal = /^\s*[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  const precision =
    value.kind !== "finite" || decimal === null
      ? undefined
      : Math.max(0, (decimal[2] ?? "").length - Number(decimal[3] ?? "0"));
  return { text, value, precision };
}

/** A `-f` FORMAT split around its one floating directive. */
type Layout = {
  readonly before: string;
  readonly after: string;
  readonly flags: string;
  readonly width: number;
  readonly precision: number | undefined;
  readonly conversion: string;
};

function layout(run: Run, format: string): Layout {
  const pieces: string[] = [];
  let literal = "";
  let found: Omit<Layout, "before" | "after"> | undefined;
  for (let at = 0; at < format.length; at += 1) {
    if (format[at] !== "%") {
      literal += format[at];
      continue;
    }
    if (format[at + 1] === "%") {
      literal += "%";
      at += 1;
      continue;
    }
    const spec = /^%([-+ #0']*)(\d*)(?:\.(\d*))?L?(.?)/.exec(format.slice(at)) as RegExpExecArray;
    const conversion = spec[4] as string;
    if (conversion === "") run.fail(`format ${localeQuote(format)} ends in %`);
    if (!"aAeEfFgG".includes(conversion))
      run.fail(`format ${localeQuote(format)} has unknown %${conversion} directive`);
    if (found !== undefined) run.fail(`format ${localeQuote(format)} has too many % directives`);
    found = {
      flags: (spec[1] as string).replaceAll("'", ""),
      width: Number(spec[2] || "0"),
      precision: spec[3] === undefined ? undefined : Number(spec[3] || "0"),
      conversion
    };
    pieces.push(literal);
    literal = "";
    at += spec[0].length - 1;
  }
  if (found === undefined) return run.fail(`format ${localeQuote(format)} has no % directive`);
  return { before: pieces[0] ?? "", after: literal, ...found };
}

/** Exact integers of any size: GNU's fast path for plain decimal FIRST, INCREMENT and LAST. */
function integers(run: Run, first: bigint, step: bigint, last: bigint, separator: string): void {
  let started = false;
  for (let value = first; value <= last; value += step) {
    run.out.bin(started ? `${separator}${value}` : String(value));
    started = true;
  }
  if (started) run.out.bin("\n");
}

const seq = utility({
  name: "seq",
  usage: "[OPTION]... LAST\n  or:  seq [OPTION]... FIRST LAST\n  or:  seq [OPTION]... FIRST INCREMENT LAST",
  summary:
    "Print numbers from FIRST to LAST, in steps of INCREMENT (FIRST and INCREMENT default to 1).\nNumbers are IEEE binary128, as long double on the reference; plain decimal integers are exact at any size.\nWithout -f, the output shows as many fraction digits as FIRST or INCREMENT do.",
  stopAtOperand: true,
  options: [
    {
      key: "f",
      short: "f",
      long: "format",
      arg: "required",
      value: "FORMAT",
      help: "use printf style floating-point FORMAT"
    },
    {
      key: "s",
      short: "s",
      long: "separator",
      arg: "required",
      value: "STRING",
      help: "use STRING to separate numbers (default: \\n)"
    },
    { key: "w", short: "w", long: "equal-width", help: "equalize width by padding with leading zeroes" }
  ],
  main(run) {
    const args = run.operands;
    if (args.length === 0) run.usage("missing operand");
    if (args.length > 3) run.usage(`extra operand ${localeQuote(utf8Bin(args[3] as string))}`);
    const separator = utf8Bin(run.options.value("s") ?? "\n");
    const format = run.options.value("f");
    const equal = run.options.has("w");
    if (format !== undefined && equal)
      run.usage("format string may not be specified when printing equal width strings");
    const [firstText, stepText, lastText] =
      args.length === 1
        ? ["1", "1", args[0] as string]
        : args.length === 2
          ? [args[0] as string, "1", args[1] as string]
          : (args as [string, string, string]);
    const first = operand(run, firstText);
    const step = operand(run, stepText);
    const last = operand(run, lastText);
    if (step.value.kind === "finite" && step.value.mant === 0n)
      run.usage(`invalid Zero increment value: ${localeQuote(utf8Bin(stepText))}`);
    if (format === undefined && !equal && [firstText, stepText, lastText].every((text) => /^\d+$/.test(text))) {
      integers(run, BigInt(firstText), BigInt(stepText), BigInt(lastText), separator);
      return 0;
    }
    let render: (value: Float) => string;
    if (format !== undefined) {
      const spec = layout(run, utf8Bin(format));
      render = (value) =>
        `${spec.before}${formatFloat(value, spec.conversion, spec.flags, spec.width, spec.precision, BINARY128)}${spec.after}`;
    } else if (first.precision === undefined || step.precision === undefined || last.precision === undefined) {
      render = (value) => formatFloat(value, "g", "", 0, undefined, BINARY128);
    } else {
      const precision = Math.max(first.precision, step.precision);
      const plain = (value: Float) => formatFloat(value, "f", "", 0, precision, BINARY128);
      const width = equal ? Math.max(plain(first.value).length, plain(last.value).length) : 0;
      render = (value) => formatFloat(value, "f", "0", width, precision, BINARY128);
    }
    const rising = !step.value.negative;
    let started = false;
    for (let index = 0n; ; index += 1n) {
      const value = index === 0n ? first.value : add(first.value, multiply(step.value, index, BINARY128), BINARY128);
      const past = rising ? compareFloats(value, last.value) > 0 : compareFloats(value, last.value) < 0;
      const text = render(value);
      if (past && text !== render(last.value)) break;
      run.out.bin(started ? `${separator}${text}` : text);
      started = true;
      if (past) break;
    }
    if (started) run.out.bin("\n");
    return 0;
  }
});

/** A leading `-` followed by a digit or `.` is a negative number, not an option, as GNU seq reads it. */
function negatives(argv: readonly string[]): readonly string[] {
  const args = argv.slice(1);
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] as string;
    if (arg === "--") break;
    if (/^-[\d.]/.test(arg)) return [argv[0] as string, ...args.slice(0, at), "--", ...args.slice(at)];
    if (!arg.startsWith("-") || arg === "-") break;
    if (["-f", "-s", "--format", "--separator"].includes(arg)) at += 1;
  }
  return argv;
}

const program: Program = (context) => seq({ ...context, argv: negatives(context.argv) });
export default program;
