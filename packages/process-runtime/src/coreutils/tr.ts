import { utf8Bin } from "./lib/bytes.ts";
import { strerror } from "./lib/errors.ts";
import { chunks } from "./lib/io.ts";
import { localeQuote } from "./lib/quote.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
const ALPHA_UPPER = range(65, 90);
const ALPHA_LOWER = range(97, 122);
const DIGITS = range(48, 57);
const GRAPH = range(33, 126);

/** The C locale's classes, each in ascending byte order. */
const CLASSES: Readonly<Record<string, readonly number[]>> = {
  alnum: [...DIGITS, ...ALPHA_UPPER, ...ALPHA_LOWER],
  alpha: [...ALPHA_UPPER, ...ALPHA_LOWER],
  blank: [9, 32],
  cntrl: [...range(0, 31), 127],
  digit: DIGITS,
  graph: GRAPH,
  lower: ALPHA_LOWER,
  print: range(32, 126),
  punct: GRAPH.filter(
    (byte) => !(byte >= 48 && byte <= 57) && !(byte >= 65 && byte <= 90) && !(byte >= 97 && byte <= 122)
  ),
  space: [9, 10, 11, 12, 13, 32],
  upper: ALPHA_UPPER,
  xdigit: [...DIGITS, ...range(65, 70), ...range(97, 102)]
};

/** One element of a SET as written: bytes, a case class (which translation must align), or `[c*n]`. */
type Element =
  | { readonly kind: "bytes"; readonly bytes: readonly number[] }
  | { readonly kind: "case"; readonly name: "upper" | "lower" }
  | { readonly kind: "repeat"; readonly byte: number; readonly count: number | undefined };

const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 };

class SetError extends Error {}

/** The byte at `text[at]`, resolving a backslash escape; `next` is where reading continues. */
function byteAt(run: Run, text: string, at: number): { byte: number; next: number } {
  if (text[at] !== "\\") return { byte: text.charCodeAt(at), next: at + 1 };
  const char = text[at + 1];
  if (char === undefined) {
    run.error("warning: an unescaped backslash at end of string is not portable", run.status);
    return { byte: 92, next: at + 1 };
  }
  const octal = /^[0-7]{1,3}/.exec(text.slice(at + 1));
  if (octal !== null) {
    let digits = octal[0];
    if (parseInt(digits, 8) > 255) {
      run.error(
        `warning: the ambiguous octal escape \\${digits} is being\n\tinterpreted as the 2-byte sequence \\0${digits.slice(0, 2)}, ${digits[2] as string}`,
        run.status
      );
      digits = digits.slice(0, 2);
    }
    return { byte: parseInt(digits, 8), next: at + 1 + digits.length };
  }
  return { byte: ESCAPES[char] ?? char.charCodeAt(0), next: at + 2 };
}

/** Parses a SET into elements; `second` allows `[c*n]` and is where case classes must align. */
function parseSet(run: Run, text: string, second: boolean): Element[] {
  const elements: Element[] = [];
  for (let at = 0; at < text.length;) {
    const bracket = text[at] === "[" ? /^\[(?::([a-z]+):|=(\\?.)=)\]/.exec(text.slice(at)) : null;
    if (bracket !== null) {
      const name = bracket[1];
      if (name !== undefined) {
        const bytes = CLASSES[name];
        if (bytes === undefined) throw new SetError(`invalid character class ${localeQuote(name)}`);
        elements.push(name === "upper" || name === "lower" ? { kind: "case", name } : { kind: "bytes", bytes });
      } else elements.push({ kind: "bytes", bytes: [byteAt(run, bracket[2] as string, 0).byte] });
      at += bracket[0].length;
      continue;
    }
    if (text[at] === "[") {
      const start = byteAt(run, text, at + 1);
      const repeat = /^\*(\d*)\]/.exec(text.slice(start.next));
      if (at + 1 < text.length && repeat !== null) {
        if (!second) throw new SetError("the [c*] repeat construct may not appear in string1");
        const digits = repeat[1] as string;
        const count = digits === "" ? 0 : digits.startsWith("0") ? parseInt(digits, 8) : Number(digits);
        if (Number.isNaN(count)) throw new SetError(`invalid repeat count ${localeQuote(digits)} in [c*n] construct`);
        elements.push({ kind: "repeat", byte: start.byte, count: count === 0 ? undefined : count });
        at = start.next + repeat[0].length;
        continue;
      }
    }
    const low = byteAt(run, text, at);
    if (text[low.next] === "-" && low.next + 1 < text.length) {
      const high = byteAt(run, text, low.next + 1);
      if (high.byte < low.byte) {
        const spelled = `${String.fromCharCode(low.byte)}-${String.fromCharCode(high.byte)}`;
        throw new SetError(`range-endpoints of ${localeQuote(spelled)} are in reverse collating sequence order`);
      }
      elements.push({ kind: "bytes", bytes: range(low.byte, high.byte) });
      at = high.next;
      continue;
    }
    elements.push({ kind: "bytes", bytes: [low.byte] });
    at = low.next;
  }
  return elements;
}

function expand(elements: readonly Element[], fill = 0): number[] {
  const bytes: number[] = [];
  for (const element of elements) {
    if (element.kind === "bytes") bytes.push(...element.bytes);
    else if (element.kind === "case") bytes.push(...(CLASSES[element.name] as number[]));
    else bytes.push(...new Array<number>(element.count ?? fill).fill(element.byte));
  }
  return bytes;
}

/** SET2 as translation reads it: case classes aligned with SET1's, `[c*]` filling, the last byte repeated. */
function translation(
  set1: readonly Element[],
  set1Bytes: readonly number[],
  set2: readonly Element[],
  truncate: boolean,
  complement: boolean
): number[] {
  const starts = (elements: readonly Element[]) => {
    let at = 0;
    return elements.map((element) => {
      const start = at;
      at += expand([element], 0).length;
      return start;
    });
  };
  const set1Starts = starts(set1);
  const set2Starts = starts(set2);
  set2.forEach((element, index) => {
    if (element.kind !== "case") return;
    const opposite = element.name === "upper" ? "lower" : "upper";
    const aligned =
      !complement &&
      set1.some(
        (other, at) =>
          other.kind === "case" &&
          (other.name === opposite || other.name === element.name) &&
          set1Starts[at] === set2Starts[index]
      );
    if (!aligned) throw new SetError("misaligned [:upper:] and/or [:lower:] construct");
  });
  const fixed = expand(set2, 0).length;
  let bytes = expand(set2, Math.max(0, set1Bytes.length - fixed));
  if (bytes.length === 0) throw new SetError("when not truncating set1, string2 must be non-empty");
  if (!truncate) while (bytes.length < set1Bytes.length) bytes.push(bytes[bytes.length - 1] as number);
  else bytes = bytes.slice(0, set1Bytes.length);
  return bytes;
}

export default utility({
  name: "tr",
  usage: "[OPTION]... STRING1 [STRING2]",
  summary:
    "Translate, squeeze, and/or delete bytes from standard input, writing to standard output.\nSTRINGs are sets of bytes: CHAR, \\NNN (octal), \\\\ \\a \\b \\f \\n \\r \\t \\v, CHAR1-CHAR2, [CHAR*] and [CHAR*REPEAT] (STRING2 only),\n[:alnum:] [:alpha:] [:blank:] [:cntrl:] [:digit:] [:graph:] [:lower:] [:print:] [:punct:] [:space:] [:upper:] [:xdigit:], [=CHAR=].\nClasses are the C locale's; input is bytes.",
  options: [
    { key: "c", short: "c", long: "complement", help: "use the complement of STRING1" },
    { key: "c", short: "C", help: "same as -c" },
    { key: "d", short: "d", long: "delete", help: "delete bytes in STRING1, do not translate" },
    {
      key: "s",
      short: "s",
      long: "squeeze-repeats",
      help: "replace each sequence of a repeated byte that is listed in the last specified STRING with a single occurrence of that byte"
    },
    { key: "t", short: "t", long: "truncate-set1", help: "first truncate STRING1 to length of STRING2" }
  ],
  main(run) {
    const { options, operands } = run;
    const del = options.has("d");
    const squeeze = options.has("s");
    const complement = options.has("c");
    const translating = !del && operands.length === 2;
    if (operands.length === 0) run.usage("missing operand");
    if (!del && !squeeze && operands.length === 1)
      run.usage(
        `missing operand after ${localeQuote(utf8Bin(operands[0] as string))}\nTwo strings must be given when translating.`
      );
    if (del && squeeze && operands.length === 1)
      run.usage(
        `missing operand after ${localeQuote(utf8Bin(operands[0] as string))}\nTwo strings must be given when both deleting and squeezing repeats.`
      );
    if (del && !squeeze && operands.length > 1)
      run.usage(
        `extra operand ${localeQuote(utf8Bin(operands[1] as string))}\nOnly one string may be given when deleting without squeezing repeats.`
      );
    if (operands.length > 2) run.usage(`extra operand ${localeQuote(utf8Bin(operands[2] as string))}`);
    const map = Uint8Array.from({ length: 256 }, (_, byte) => byte);
    const deleted = new Uint8Array(256);
    const squeezed = new Uint8Array(256);
    try {
      const set1 = parseSet(run, utf8Bin(operands[0] as string), false);
      let set1Bytes = expand(set1);
      if (complement) {
        const listed = new Set(set1Bytes);
        set1Bytes = range(0, 255).filter((byte) => !listed.has(byte));
      }
      const set2 = operands.length === 2 ? parseSet(run, utf8Bin(operands[1] as string), true) : undefined;
      if (set2 !== undefined && !translating) {
        if (set2.some((element) => element.kind === "case"))
          throw new SetError("misaligned [:upper:] and/or [:lower:] construct");
      }
      if (set2 !== undefined && translating) {
        const raw = utf8Bin(operands[1] as string);
        const classes = [...raw.matchAll(/\[:([a-z]+):\]/g)].map((match) => match[1] as string);
        if (classes.some((name) => name !== "upper" && name !== "lower"))
          throw new SetError(
            "when translating, the only character classes that may appear in\nstring2 are 'upper' and 'lower'"
          );
        const set2Bytes = translation(set1, set1Bytes, set2, options.has("t"), complement);
        const pairs = options.has("t") ? Math.min(set1Bytes.length, set2Bytes.length) : set1Bytes.length;
        for (let at = 0; at < pairs; at += 1) map[set1Bytes[at] as number] = set2Bytes[at] as number;
        if (squeeze) for (const byte of set2Bytes) squeezed[byte] = 1;
      } else {
        if (del) for (const byte of set1Bytes) deleted[byte] = 1;
        const squeezeSet = del ? (set2 === undefined ? [] : expand(set2)) : set1Bytes;
        if (squeeze) for (const byte of squeezeSet) squeezed[byte] = 1;
      }
    } catch (error) {
      if (!(error instanceof SetError)) throw error;
      run.fail(error.message);
    }
    let last = -1;
    const output = new Uint8Array(65_536);
    try {
      for (const chunk of chunks(run.sys, 0)) {
        let used = 0;
        for (let at = 0; at < chunk.byteLength; at += 1) {
          const byte = chunk[at] as number;
          if (deleted[byte] === 1) continue;
          const mapped = map[byte] as number;
          if (squeezed[mapped] === 1 && mapped === last) continue;
          last = mapped;
          output[used++] = mapped;
          if (used === output.byteLength) {
            run.out.bytes(output);
            used = 0;
          }
        }
        run.out.bytes(output.subarray(0, used));
      }
    } catch (error) {
      run.fail(`read error: ${strerror(error)}`);
    }
    return 0;
  }
});
