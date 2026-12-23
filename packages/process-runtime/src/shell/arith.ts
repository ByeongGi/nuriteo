/**
 * Shell arithmetic (XCU 2.6.4): signed 64-bit integers, C precedence, assignment operators, and
 * variables by name. `++`/`--` and `,` are accepted only in bash mode, as dash rejects them.
 */
export class ArithError extends Error {}

export type ArithVars = {
  get(name: string): string | undefined;
  set(name: string, value: string): void;
};

const wrap = (value: bigint): bigint => BigInt.asIntN(64, value);

type Tok =
  | { readonly kind: "num"; readonly value: bigint }
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "op"; readonly op: string };

const OPS = [
  "<<=",
  ">>=",
  "**",
  "++",
  "--",
  "<<",
  ">>",
  "<=",
  ">=",
  "==",
  "!=",
  "&&",
  "||",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "^=",
  "|=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "<",
  ">",
  "&",
  "^",
  "|",
  "!",
  "~",
  "?",
  ":",
  "=",
  "(",
  ")",
  ","
];

/** Parses an integer constant as C does: `0x` hex, leading `0` octal, else decimal. */
export function parseInteger(text: string): bigint | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return 0n;
  const match = /^([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)$/.exec(trimmed);
  if (match === null) return undefined;
  const [, sign, digits = "0"] = match;
  const value = /^0[xX]/.test(digits)
    ? BigInt(digits)
    : digits.length > 1 && digits.startsWith("0")
      ? BigInt(`0o${digits.slice(1)}`)
      : BigInt(digits);
  return wrap(sign === "-" ? -value : value);
}

function tokenize(source: string): Tok[] {
  const tokens: Tok[] = [];
  let at = 0;
  while (at < source.length) {
    const char = source[at] as string;
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    const number = /^(0[xX][0-9a-fA-F]+|[0-9]+)/.exec(source.slice(at));
    if (number !== null) {
      const text = number[0];
      if (/^[A-Za-z_]/.test(source.slice(at + text.length))) throw new ArithError(`expecting EOF: "${source}"`);
      const value = parseInteger(text);
      if (value === undefined) throw new ArithError(`expecting EOF: "${source}"`);
      tokens.push({ kind: "num", value });
      at += text.length;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(at));
    if (name !== null) {
      tokens.push({ kind: "name", name: name[0] });
      at += name[0].length;
      continue;
    }
    const op = OPS.find((candidate) => source.startsWith(candidate, at));
    if (op === undefined) throw new ArithError(`expecting EOF: "${source}"`);
    tokens.push({ kind: "op", op });
    at += op.length;
  }
  return tokens;
}

/** Evaluates `source`; `bash` enables `++`, `--`, `**` and `,`. */
export function evaluateArith(source: string, vars: ArithVars, bash = false): bigint {
  const tokens = tokenize(source);
  let at = 0;
  const syntax = (): never => {
    throw new ArithError(`syntax error: "${source}"`);
  };
  const peekOp = (): string | undefined => {
    const token = tokens[at];
    return token?.kind === "op" ? token.op : undefined;
  };
  const value = (name: string): bigint => {
    const text = vars.get(name);
    if (text === undefined || text === "") return 0n;
    const parsed = parseInteger(text);
    if (parsed !== undefined) return parsed;
    if (bash && /^[A-Za-z_][A-Za-z0-9_]*$/.test(text.trim())) return value(text.trim());
    throw new ArithError(`Illegal number: ${text}`);
  };
  // `live` is false in the branch a short-circuit or `?:` skips: it is parsed but has no effects.
  const assign = (live: boolean): bigint => {
    const token = tokens[at];
    const next = tokens[at + 1];
    if (
      token?.kind === "name" &&
      next?.kind === "op" &&
      ["=", "+=", "-=", "*=", "/=", "%=", "<<=", ">>=", "&=", "^=", "|="].includes(next.op)
    ) {
      at += 2;
      const right = assign(live);
      if (!live) return 0n;
      const result = next.op === "=" ? right : binary(next.op.slice(0, -1), value(token.name), right);
      vars.set(token.name, String(result));
      return result;
    }
    return ternary(live);
  };
  const ternary = (live: boolean): bigint => {
    const test = logical(0, live);
    if (peekOp() !== "?") return test;
    at += 1;
    const yes = assign(live && test !== 0n);
    if (peekOp() !== ":") syntax();
    at += 1;
    const no = assign(live && test === 0n);
    return test !== 0n ? yes : no;
  };
  const LEVELS: readonly (readonly string[])[] = [
    ["||"],
    ["&&"],
    ["|"],
    ["^"],
    ["&"],
    ["==", "!="],
    ["<", "<=", ">", ">="],
    ["<<", ">>"],
    ["+", "-"],
    ["*", "/", "%"]
  ];
  const logical = (level: number, live: boolean): bigint => {
    if (level === LEVELS.length) return power(live);
    let left = logical(level + 1, live);
    for (let op = peekOp(); op !== undefined && (LEVELS[level] as readonly string[]).includes(op); op = peekOp()) {
      at += 1;
      if (op === "||") {
        const right = logical(level + 1, live && left === 0n);
        left = left !== 0n || right !== 0n ? 1n : 0n;
      } else if (op === "&&") {
        const right = logical(level + 1, live && left !== 0n);
        left = left !== 0n && right !== 0n ? 1n : 0n;
      } else {
        const right = logical(level + 1, live);
        left = live ? binary(op, left, right) : 0n;
      }
    }
    return left;
  };
  const power = (live: boolean): bigint => {
    const base = unary(live);
    if (!bash || peekOp() !== "**") return base;
    at += 1;
    const exponent = power(live);
    if (exponent < 0n) throw new ArithError("exponent less than 0");
    return live ? wrap(base ** exponent) : 0n;
  };
  const unary = (live: boolean): bigint => {
    const op = peekOp();
    if (op === "+" || op === "-" || op === "!" || op === "~") {
      at += 1;
      const operand = unary(live);
      if (op === "-") return wrap(-operand);
      if (op === "!") return operand === 0n ? 1n : 0n;
      if (op === "~") return wrap(~operand);
      return operand;
    }
    if (bash && (op === "++" || op === "--")) {
      at += 1;
      const token = tokens[at];
      if (token?.kind !== "name") return syntax();
      at += 1;
      const result = wrap(value(token.name) + (op === "++" ? 1n : -1n));
      if (live) vars.set(token.name, String(result));
      return result;
    }
    return postfix(live);
  };
  const postfix = (live: boolean): bigint => {
    const token = tokens[at];
    if (token === undefined) return syntax();
    at += 1;
    if (token.kind === "num") return token.value;
    if (token.kind === "name") {
      const op = peekOp();
      if (bash && (op === "++" || op === "--")) {
        at += 1;
        const old = value(token.name);
        if (live) vars.set(token.name, String(wrap(old + (op === "++" ? 1n : -1n))));
        return old;
      }
      return value(token.name);
    }
    if (token.op === "(") {
      const inner = comma(live);
      if (peekOp() !== ")") syntax();
      at += 1;
      return inner;
    }
    return syntax();
  };
  const comma = (live: boolean): bigint => {
    let result = assign(live);
    while (bash && peekOp() === ",") {
      at += 1;
      result = assign(live);
    }
    return result;
  };
  if (tokens.length === 0) return 0n;
  const result = comma(true);
  if (at !== tokens.length) syntax();
  return result;
}

function binary(op: string, left: bigint, right: bigint): bigint {
  switch (op) {
    case "+":
      return wrap(left + right);
    case "-":
      return wrap(left - right);
    case "*":
      return wrap(left * right);
    case "/":
    case "%":
      if (right === 0n) throw new ArithError("division by zero");
      return wrap(op === "/" ? left / right : left % right);
    case "<<":
      return wrap(left << (right & 63n));
    case ">>":
      return left >> (right & 63n);
    case "<":
      return left < right ? 1n : 0n;
    case "<=":
      return left <= right ? 1n : 0n;
    case ">":
      return left > right ? 1n : 0n;
    case ">=":
      return left >= right ? 1n : 0n;
    case "==":
      return left === right ? 1n : 0n;
    case "!=":
      return left !== right ? 1n : 0n;
    case "&":
      return left & right;
    case "^":
      return left ^ right;
    case "|":
      return left | right;
    default:
      throw new ArithError(`syntax error: "${op}"`);
  }
}
