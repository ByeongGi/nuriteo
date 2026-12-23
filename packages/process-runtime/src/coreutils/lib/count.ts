import { utf8Bin } from "./bytes.ts";
import { localeQuote } from "./quote.ts";

const POWERS = "KMGTPEZYRQ";
const UINTMAX = (1n << 64n) - 1n;

/** A count's multiplier suffix, as GNU's `xstrtoumax` reads them: `b` 512, `K` 1024, `KB` 1000, `KiB` 1024, ... */
function multiplier(suffix: string): bigint | undefined {
  if (suffix === "") return 1n;
  if (suffix === "b") return 512n;
  const match = /^([kKMGTPEZYRQ])(B|iB)?$/.exec(suffix);
  if (match === null) return undefined;
  const power = BigInt(POWERS.indexOf((match[1] as string).toUpperCase()) + 1);
  return (match[2] === "B" ? 1000n : 1024n) ** power;
}

/** A sign (`+` or `-`, or none) and a magnitude, as head and tail read `-n` and `-c`. */
export type SignedCount = { readonly sign: "+" | "-" | ""; readonly value: number };

/**
 * Parses `[+-]DIGITS[SUFFIX]`; throws the message GNU gives, such as
 * `invalid number of lines: 'x'`. Values past `uintmax_t` fail as GNU's do; the rest are held
 * as the nearest safe integer, which no input reaches.
 */
export function parseCount(text: string, what: "lines" | "bytes"): SignedCount {
  const match = /^([+-]?)(\d+)(.*)$/.exec(text);
  const factor = match === null ? undefined : multiplier(match[3] as string);
  if (match === null || factor === undefined)
    throw new Error(`invalid number of ${what}: ${localeQuote(utf8Bin(text))}`);
  const value = BigInt(match[2] as string) * factor;
  if (value > UINTMAX)
    throw new Error(`invalid number of ${what}: ${localeQuote(utf8Bin(text))}: Value too large for defined data type`);
  return {
    sign: match[1] as SignedCount["sign"],
    value: Number(value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : value)
  };
}
