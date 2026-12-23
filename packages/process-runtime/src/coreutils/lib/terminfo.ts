import { TERMINALS } from "./terminfo-data.ts";

/** A compiled terminfo entry: `names` is the `|`-separated header, the last part the long name. */
export type TermEntry = {
  readonly names: string;
  readonly booleans: readonly string[];
  readonly numbers: Readonly<Record<string, number>>;
  readonly strings: Readonly<Record<string, string>>;
};

/** The built-in entry for `name` (xterm-256color, xterm, dumb, or one of their aliases). */
export function terminal(name: string): TermEntry | undefined {
  return TERMINALS.find((entry) => entry.names.split("|").slice(0, -1).includes(name));
}

export function longName(entry: TermEntry): string {
  return entry.names.split("|").at(-1) ?? "";
}

type Value = number | string;

/** The `%d`/`%s`-style conversions with printf flags, width and precision. */
function printf(spec: string, conv: string, value: Value): string {
  const match = /^([-+# ]*)(\d*)(?:\.(\d+))?$/.exec(spec) ?? [];
  const [, flags = "", width = "", precision] = match;
  let body: string;
  if (conv === "s") body = precision === undefined ? String(value) : String(value).slice(0, Number(precision));
  else {
    const number = typeof value === "number" ? value : Number(value) || 0;
    const radix = conv === "o" ? 8 : conv === "x" || conv === "X" ? 16 : 10;
    let digits = Math.abs(Math.trunc(number)).toString(radix);
    if (conv === "X") digits = digits.toUpperCase();
    if (precision !== undefined) digits = digits.padStart(Number(precision), "0");
    if (flags.includes("#") && number !== 0)
      digits = (conv === "o" ? "0" : conv === "x" ? "0x" : conv === "X" ? "0X" : "") + digits;
    const sign = number < 0 ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
    body = sign + digits;
  }
  const size = Number(width || 0);
  return flags.includes("-") ? body.padEnd(size) : body.padStart(size);
}

/**
 * terminfo(5)'s parameter language: a stack machine of `%p1` pushes, arithmetic, `%?..%t..%e..%;`
 * conditionals and printf-style output, which expands parameterized strings like `setaf` and `cup`.
 */
export function tparm(cap: string, args: readonly Value[]): string {
  const params: Value[] = Array.from({ length: 9 }, (_, index) => args[index] ?? 0);
  const stack: Value[] = [];
  const dynamic = new Map<string, Value>();
  const pop = (): Value => stack.pop() ?? 0;
  const num = (): number => {
    const value = pop();
    return typeof value === "number" ? value : Number(value) || 0;
  };
  /** Skips past the `%e` or `%;` that ends this branch at the current nesting level. */
  const skip = (from: number, stopAtElse: boolean): number => {
    let depth = 0;
    for (let at = from; at < cap.length; at += 1) {
      if (cap[at] !== "%") continue;
      const next = cap[(at += 1)];
      if (next === "?") depth += 1;
      else if (next === ";") {
        if (depth === 0) return at + 1;
        depth -= 1;
      } else if (next === "e" && depth === 0 && stopAtElse) return at + 1;
    }
    return cap.length;
  };
  let out = "";
  for (let at = 0; at < cap.length;) {
    const char = cap[at] as string;
    if (char !== "%") {
      out += char;
      at += 1;
      continue;
    }
    const format = /^%(:?[-+# ]*\d*(?:\.\d+)?)([doxXs])/.exec(cap.slice(at));
    if (format !== null && format[1] !== "") {
      out += printf((format[1] as string).replace(/^:/, ""), format[2] as string, pop());
      at += format[0].length;
      continue;
    }
    const op = cap[at + 1] ?? "";
    at += 2;
    switch (op) {
      case "%":
        out += "%";
        break;
      case "c":
        out += String.fromCharCode(num());
        break;
      case "d":
      case "o":
      case "x":
      case "X":
      case "s":
        out += printf("", op, pop());
        break;
      case "p":
        stack.push(params[Number(cap[at]) - 1] ?? 0);
        at += 1;
        break;
      case "P":
        dynamic.set(cap[at] as string, pop());
        at += 1;
        break;
      case "g":
        stack.push(dynamic.get(cap[at] as string) ?? 0);
        at += 1;
        break;
      case "'":
        stack.push((cap[at] as string).charCodeAt(0));
        at += 2;
        break;
      case "{": {
        const close = cap.indexOf("}", at);
        stack.push(Number(cap.slice(at, close)));
        at = close + 1;
        break;
      }
      case "l":
        stack.push(String(pop()).length);
        break;
      case "i":
        params[0] = Number(params[0]) + 1;
        params[1] = Number(params[1]) + 1;
        break;
      case "!":
        stack.push(num() === 0 ? 1 : 0);
        break;
      case "~":
        stack.push(~num());
        break;
      case "?":
      case ";":
        break;
      case "t":
        if (num() === 0) at = skip(at, true);
        break;
      case "e":
        at = skip(at, false);
        break;
      default: {
        const b = num();
        const a = num();
        const result: Record<string, number> = {
          "+": a + b,
          "-": a - b,
          "*": a * b,
          "/": b === 0 ? 0 : Math.trunc(a / b),
          m: b === 0 ? 0 : a % b,
          "&": a & b,
          "|": a | b,
          "^": a ^ b,
          "=": a === b ? 1 : 0,
          ">": a > b ? 1 : 0,
          "<": a < b ? 1 : 0,
          A: a !== 0 && b !== 0 ? 1 : 0,
          O: a !== 0 || b !== 0 ? 1 : 0
        };
        stack.push(result[op] ?? 0);
      }
    }
  }
  return out;
}
