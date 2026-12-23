/**
 * C's numeric conversions without the host's `double`: `strtold`/`strtod`, `strtoimax`/`strtoumax`,
 * and printf's `%f %e %g %a`, exact over BigInt. GNU tools on the reference (aarch64) use IEEE
 * binary128 `long double`; dash's builtins use binary64. Rounding is to nearest, ties to even, as
 * glibc rounds both when parsing and when printing.
 */
export type BinaryFormat = { readonly bits: number; readonly emin: number; readonly emax: number };

export const BINARY128: BinaryFormat = { bits: 113, emin: -16382, emax: 16383 };
export const BINARY64: BinaryFormat = { bits: 53, emin: -1022, emax: 1023 };

/** `mant * 2 ** exp`; a normal value's `mant` has exactly `bits` bits, a subnormal's fewer. */
export type Float =
  | { readonly kind: "finite"; readonly negative: boolean; readonly mant: bigint; readonly exp: number }
  | { readonly kind: "inf"; readonly negative: boolean }
  | { readonly kind: "nan"; readonly negative: boolean };

/** What a `strto*` call left: the value, how many chars it used (0 when none), and ERANGE. */
export type Parsed<T> = { readonly value: T; readonly end: number; readonly range: boolean };

const SPACE = /[ \t\n\v\f\r]/;

function bitLength(n: bigint): number {
  return n === 0n ? 0 : n.toString(2).length;
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

/** `num / den` rounded to nearest, ties to even. */
function roundDiv(num: bigint, den: bigint): bigint {
  const q = num / den;
  const twice = (num % den) * 2n;
  return twice > den || (twice === den && (q & 1n) === 1n) ? q + 1n : q;
}

/** The nearest value of `format` to `num / den * 2 ** shift`, and whether it over- or underflowed. */
function nearest(
  negative: boolean,
  num: bigint,
  den: bigint,
  shift: number,
  format: BinaryFormat
): { value: Float; range: boolean } {
  if (num === 0n) return { value: { kind: "finite", negative, mant: 0n, exp: 0 }, range: false };
  const lowest = format.emin - (format.bits - 1);
  let exp = Math.max(bitLength(num) - bitLength(den) + shift - format.bits, lowest);
  const at = (e: number) =>
    (shift - e >= 0 ? [num << BigInt(shift - e), den] : [num, den << BigInt(e - shift)]) as [bigint, bigint];
  let [n, d] = at(exp);
  if (n / d >= 1n << BigInt(format.bits)) [n, d] = at((exp += 1));
  else if (exp > lowest && n / d < 1n << BigInt(format.bits - 1)) [n, d] = at((exp -= 1));
  let mant = roundDiv(n, d);
  if (mant === 1n << BigInt(format.bits)) {
    mant >>= 1n;
    exp += 1;
  }
  if (exp + format.bits - 1 > format.emax) return { value: { kind: "inf", negative }, range: true };
  const subnormal = mant < 1n << BigInt(format.bits - 1);
  return { value: { kind: "finite", negative, mant, exp }, range: subnormal };
}

/** `strtold` (binary128) or `strtod` (binary64) over a byte string. */
export function parseFloat(text: string, format: BinaryFormat): Parsed<Float> {
  let at = 0;
  while (at < text.length && SPACE.test(text[at] as string)) at += 1;
  let negative = false;
  if (text[at] === "+" || text[at] === "-") negative = text[at++] === "-";
  const rest = text.slice(at).toLowerCase();
  if (rest.startsWith("inf"))
    return { value: { kind: "inf", negative }, end: at + (rest.startsWith("infinity") ? 8 : 3), range: false };
  if (rest.startsWith("nan")) {
    const paren = /^nan\([0-9a-z_]*\)/.exec(rest);
    return { value: { kind: "nan", negative }, end: at + (paren === null ? 3 : paren[0].length), range: false };
  }
  const hex = /^0x(?:([0-9a-f]+)\.?([0-9a-f]*)|\.([0-9a-f]+))(?:p([+-]?\d+))?/.exec(rest);
  if (hex !== null) {
    const whole = hex[1] ?? "";
    const fraction = hex[2] ?? hex[3] ?? "";
    const exponent = clampExponent(hex[4] ?? "0");
    const mant = BigInt(`0x${whole}${fraction}` === "0x" ? "0" : `0x${whole}${fraction}`);
    const shift = exponent - 4 * fraction.length;
    const { value, range } = nearest(negative, mant, 1n, shift, format);
    return { value, end: at + hex[0].length, range };
  }
  const dec = /^(?:(\d+)\.?(\d*)|\.(\d+))(?:e([+-]?\d+))?/.exec(rest);
  if (dec === null) return { value: { kind: "finite", negative: false, mant: 0n, exp: 0 }, end: 0, range: false };
  const whole = dec[1] ?? "";
  const fraction = dec[2] ?? dec[3] ?? "";
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  if (digits === "")
    return { value: { kind: "finite", negative, mant: 0n, exp: 0 }, end: at + dec[0].length, range: false };
  const exponent = clampExponent(dec[4] ?? "0") - fraction.length;
  const magnitude = exponent + digits.length;
  const decimalMax = Math.ceil(format.emax * Math.LOG10E * Math.LN2) + 2;
  const decimalMin = Math.floor((format.emin - format.bits) * Math.LOG10E * Math.LN2) - 2;
  if (magnitude > decimalMax) return { value: { kind: "inf", negative }, end: at + dec[0].length, range: true };
  if (magnitude < decimalMin)
    return { value: { kind: "finite", negative, mant: 0n, exp: 0 }, end: at + dec[0].length, range: true };
  const mant = BigInt(digits);
  const { value, range } =
    exponent >= 0
      ? nearest(negative, mant * pow10(exponent), 1n, 0, format)
      : nearest(negative, mant, pow10(-exponent), 0, format);
  return { value, end: at + dec[0].length, range };
}

/** An exponent's digits, held to a size past which every value has already over- or underflowed. */
function clampExponent(digits: string): number {
  const value = Number(digits);
  return Math.max(-1e6, Math.min(1e6, value));
}

const INTMAX = (1n << 63n) - 1n;
const INTMIN = -(1n << 63n);
const UINTMAX = (1n << 64n) - 1n;

/** `strtoimax` (signed) or `strtoumax` with base 0 (`0x` hex, leading `0` octal). */
export function parseInteger(text: string, signed: boolean, base: 0 | 10 = 0): Parsed<bigint> {
  let at = 0;
  while (at < text.length && SPACE.test(text[at] as string)) at += 1;
  let negative = false;
  if (text[at] === "+" || text[at] === "-") negative = text[at++] === "-";
  let radix = 10;
  let digits = /^\d+/;
  if (base === 0 && /^0x[0-9a-f]/i.test(text.slice(at))) {
    radix = 16;
    digits = /^[0-9a-f]+/i;
    at += 2;
  } else if (base === 0 && text[at] === "0") {
    radix = 8;
    digits = /^[0-7]+/;
  }
  const match = digits.exec(text.slice(at));
  if (match === null) return { value: 0n, end: 0, range: false };
  let magnitude = 0n;
  for (const char of match[0]) magnitude = magnitude * BigInt(radix) + BigInt(parseInt(char, radix));
  const end = at + match[0].length;
  if (signed) {
    const value = negative ? -magnitude : magnitude;
    if (value > INTMAX) return { value: INTMAX, end, range: true };
    if (value < INTMIN) return { value: INTMIN, end, range: true };
    return { value, end, range: false };
  }
  if (magnitude > UINTMAX) return { value: UINTMAX, end, range: true };
  return { value: negative && magnitude !== 0n ? UINTMAX + 1n - magnitude : magnitude, end, range: false };
}

/** The decimal exponent of a positive finite value: `10 ** x <= value < 10 ** (x + 1)`. */
function decimalExponent(mant: bigint, exp: number): number {
  let x = Math.floor((bitLength(mant) - 1 + exp) * Math.LOG10E * Math.LN2);
  const atLeast = (power: number) => compare(mant, exp, power) >= 0;
  while (!atLeast(x)) x -= 1;
  while (atLeast(x + 1)) x += 1;
  return x;
}

/** The sign of `mant * 2 ** exp - 10 ** power`. */
function compare(mant: bigint, exp: number, power: number): number {
  let left = mant;
  let right = 1n;
  if (exp >= 0) left <<= BigInt(exp);
  else right <<= BigInt(-exp);
  if (power >= 0) right *= pow10(power);
  else left *= pow10(-power);
  return left === right ? 0 : left > right ? 1 : -1;
}

/** `round(mant * 2 ** exp * 10 ** scale)`. */
function scaled(mant: bigint, exp: number, scale: number): bigint {
  let num = mant;
  let den = 1n;
  if (exp >= 0) num <<= BigInt(exp);
  else den <<= BigInt(-exp);
  if (scale >= 0) num *= pow10(scale);
  else den *= pow10(-scale);
  return roundDiv(num, den);
}

/** `%f`'s digits of a finite magnitude: the integer part and `precision` fraction digits. */
export function fixedDigits(
  mant: bigint,
  exp: number,
  precision: number
): { readonly whole: string; readonly fraction: string } {
  const digits = scaled(mant, exp, precision)
    .toString()
    .padStart(precision + 1, "0");
  return { whole: digits.slice(0, digits.length - precision), fraction: digits.slice(digits.length - precision) };
}

/** `%e`'s digits of a finite magnitude: `precision + 1` significant digits and the decimal exponent. */
export function exponentDigits(
  mant: bigint,
  exp: number,
  precision: number
): { readonly digits: string; readonly exponent: number } {
  if (mant === 0n) return { digits: "0".repeat(precision + 1), exponent: 0 };
  let exponent = decimalExponent(mant, exp);
  let digits = scaled(mant, exp, precision - exponent).toString();
  if (digits.length > precision + 1) {
    digits = digits.slice(0, precision + 1);
    exponent += 1;
  }
  return { digits, exponent };
}

/** One printf floating conversion's options. */
export type FloatSpec = {
  readonly conversion: "f" | "F" | "e" | "E" | "g" | "G" | "a" | "A";
  readonly precision: number | undefined;
  readonly alternate: boolean;
};

/** The body of a floating conversion, without sign, padding or case: `123.5`, `1.2e+03`, `0x1.8p+1`, `inf`. */
export function formatMagnitude(value: Float, spec: FloatSpec, format: BinaryFormat): string {
  const upper = spec.conversion === spec.conversion.toUpperCase();
  const body = magnitude(value, spec, format);
  return upper ? body.toUpperCase() : body;
}

function magnitude(value: Float, spec: FloatSpec, format: BinaryFormat): string {
  if (value.kind !== "finite") return value.kind;
  const { mant, exp } = value;
  const point = (fraction: string) => (fraction !== "" || spec.alternate ? `.${fraction}` : "");
  const exponentText = (exponent: number, digits = 2) =>
    `${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(digits, "0")}`;
  switch (spec.conversion.toLowerCase()) {
    case "f": {
      const { whole, fraction } = fixedDigits(mant, exp, spec.precision ?? 6);
      return `${whole}${point(fraction)}`;
    }
    case "e": {
      const { digits, exponent } = exponentDigits(mant, exp, spec.precision ?? 6);
      return `${digits[0] ?? "0"}${point(digits.slice(1))}e${exponentText(exponent)}`;
    }
    case "g": {
      const precision = spec.precision === undefined ? 6 : Math.max(spec.precision, 1);
      const { exponent } = exponentDigits(mant, exp, precision - 1);
      let text: string;
      if (exponent < precision && exponent >= -4) {
        const { whole, fraction } = fixedDigits(mant, exp, precision - 1 - exponent);
        text = `${whole}${point(spec.alternate ? fraction : fraction.replace(/0+$/, ""))}`;
      } else {
        const { digits } = exponentDigits(mant, exp, precision - 1);
        const fraction = spec.alternate ? digits.slice(1) : digits.slice(1).replace(/0+$/, "");
        text = `${digits[0] ?? "0"}${point(fraction)}e${exponentText(exponent)}`;
      }
      return text;
    }
    default:
      return hexFloat(mant, exp, spec, format);
  }
}

/** `%a`: a leading `1` (or `0` when subnormal) and the remaining bits as hex digits, as glibc prints. */
function hexFloat(mant: bigint, exp: number, spec: FloatSpec, format: BinaryFormat): string {
  const point = (fraction: string) => (fraction !== "" || spec.alternate ? `.${fraction}` : "");
  if (mant === 0n) return `0x0${point("0".repeat(spec.precision ?? 0))}p+0`;
  const fractionBits = format.bits - 1;
  const width = Math.ceil(fractionBits / 4);
  const normal = bitLength(mant) === format.bits;
  const exponent = normal ? exp + fractionBits : format.emin;
  let lead = normal ? 1n : 0n;
  let fraction = (mant & ((1n << BigInt(fractionBits)) - 1n)) << BigInt(width * 4 - fractionBits);
  let digits = width;
  if (spec.precision !== undefined && spec.precision < width) {
    const rounded = roundDiv((lead << BigInt(4 * width)) | fraction, 1n << BigInt(4 * (width - spec.precision)));
    digits = spec.precision;
    lead = rounded >> BigInt(4 * digits);
    fraction = rounded & ((1n << BigInt(4 * digits)) - 1n);
  }
  let text = digits === 0 ? "" : fraction.toString(16).padStart(digits, "0");
  if (spec.precision === undefined) text = text.replace(/0+$/, "");
  else text = text.padEnd(spec.precision, "0");
  return `0x${lead.toString(16)}${point(text)}p${exponent < 0 ? "-" : "+"}${Math.abs(exponent)}`;
}

type Finite = Extract<Float, { kind: "finite" }>;

/** The exact signed value of a finite float as `num * 2 ** exp`. */
function exact(value: Finite): { num: bigint; exp: number } {
  return { num: value.negative ? -value.mant : value.mant, exp: value.exp };
}

function rounded(num: bigint, exp: number, negativeZero: boolean, format: BinaryFormat): Float {
  if (num === 0n) return { kind: "finite", negative: negativeZero, mant: 0n, exp: 0 };
  return nearest(num < 0n, num < 0n ? -num : num, 1n, exp, format).value;
}

/** `a + b` rounded to `format`, as one floating addition. */
export function add(a: Float, b: Float, format: BinaryFormat): Float {
  if (a.kind === "nan" || b.kind === "nan") return { kind: "nan", negative: false };
  if (a.kind === "inf" && b.kind === "inf" && a.negative !== b.negative) return { kind: "nan", negative: true };
  if (a.kind === "inf") return a;
  if (b.kind === "inf") return b;
  const x = exact(a);
  const y = exact(b);
  const exp = Math.min(x.exp, y.exp);
  const num = (x.num << BigInt(x.exp - exp)) + (y.num << BigInt(y.exp - exp));
  return rounded(num, exp, a.negative && b.negative, format);
}

/** `value * factor` rounded to `format`, for a non-negative integer `factor`. */
export function multiply(value: Float, factor: bigint, format: BinaryFormat): Float {
  if (value.kind !== "finite") return factor === 0n && value.kind === "inf" ? { kind: "nan", negative: true } : value;
  const { num, exp } = exact(value);
  return rounded(num * factor, exp, value.negative, format);
}

/** The sign of `a - b` for non-NaN values. */
export function compareFloats(a: Float, b: Float): number {
  const rank = (value: Float) => (value.kind === "inf" ? (value.negative ? -1 : 1) : 0);
  if (rank(a) !== rank(b) || rank(a) !== 0) return Math.sign(rank(a) - rank(b));
  const x = exact(a as Finite);
  const y = exact(b as Finite);
  const exp = Math.min(x.exp, y.exp);
  const diff = (x.num << BigInt(x.exp - exp)) - (y.num << BigInt(y.exp - exp));
  return diff === 0n ? 0 : diff > 0n ? 1 : -1;
}
