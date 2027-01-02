import type { CallResult } from "../kernel-channel/client-slot.ts";
import { sliceShared } from "../kernel-channel/frame.ts";
import type { FrameArg } from "../kernel-channel/frame.ts";

/** A path argument: a string is sent as UTF-8; either form gets a terminating NUL. */
export type Path = string | Uint8Array;

export type StructDecoder<T> = {
  readonly size: number;
  decode(bytes: Uint8Array): T;
};

export type StructCodec<T> = StructDecoder<T> & {
  encode(value: T): Uint8Array;
};

/**
 * How a write continues past one frame: `index` is the frame argument carrying the data, and
 * `rest` gives the arguments for the bytes after the first `n`, or undefined when none are left.
 */
export type Split<Args> = {
  readonly index: number;
  rest(args: Args, n: number): Args | undefined;
};

/** One syscall: how to lay out its frame within `room` data bytes and how to read its result. */
export type CallSpec = {
  readonly nr: number;
  // Method syntax keeps the parameters bivariant, so a spec with typed arguments fits here.
  encode(room: number, args: readonly unknown[]): readonly FrameArg[];
  decode(result: CallResult): unknown;
  readonly split?: Split<readonly unknown[]>;
};

export function spec<F extends (...args: never[]) => unknown>(
  nr: number,
  encode: (room: number, args: Parameters<F>) => readonly FrameArg[],
  decode: (result: CallResult) => ReturnType<F>,
  split?: Split<Parameters<F>>
): CallSpec {
  // A Split over the typed parameters is used only with the arguments its own call was given.
  return {
    nr,
    encode,
    decode,
    ...(split === undefined ? {} : { split: split as unknown as Split<readonly unknown[]> })
  };
}

/** Data bytes a write's frame argument carries. */
export function carried(arg: FrameArg | undefined): number {
  if (typeof arg !== "object") return 0;
  switch (arg.kind) {
    case "in":
      return arg.bytes.byteLength;
    case "iovecIn":
    case "msghdrIn":
      return (arg.kind === "iovecIn" ? arg.buffers : arg.iov).reduce((sum, buffer) => sum + buffer.byteLength, 0);
    default:
      return 0;
  }
}

/** The bytes after the first `sent`, or undefined when none are left. */
export function advanceBytes(bytes: Uint8Array, sent: number): Uint8Array | undefined {
  return sent >= bytes.byteLength ? undefined : bytes.subarray(sent);
}

const utf8 = new TextEncoder();
const text = new TextDecoder();
const I64_BYTES = 8;

/** Copies an ASCII string byte by byte: a quarter of `TextEncoder.encode` for short paths (measured). */
function asciiCstring(path: string): Uint8Array | undefined {
  const terminated = new Uint8Array(path.length + 1);
  for (let at = 0; at < path.length; at += 1) {
    const code = path.charCodeAt(at);
    if (code > 0x7f) return undefined;
    terminated[at] = code;
  }
  return terminated;
}

export function cstring(path: Path): Uint8Array {
  const ascii = typeof path === "string" ? asciiCstring(path) : undefined;
  if (ascii !== undefined) return ascii;
  const bytes = typeof path === "string" ? utf8.encode(path) : path;
  const terminated = new Uint8Array(bytes.byteLength + 1);
  terminated.set(bytes);
  return terminated;
}

/** The first of the surrogates that stand for the bytes 0x80 to 0xff, for 0. */
const ESCAPE = 0xdc00;
const strict = new TextDecoder("utf-8", { fatal: true });

/**
 * The bytes as a string that {@link unescaped} makes the same bytes of again. Linux has no
 * encoding for the arguments of a program or its environment: a byte that is part of no character
 * of UTF-8 becomes a surrogate alone, which no text has (the `surrogateescape` of Python).
 */
export function escaped(bytes: Uint8Array): string {
  try {
    return strict.decode(bytes);
  } catch {
    let found = "";
    for (let at = 0; at < bytes.byteLength;) {
      const length = [1, 2, 3, 4].find((size) => isCharacter(bytes.subarray(at, at + size), size));
      found +=
        length === undefined
          ? String.fromCharCode(ESCAPE + (bytes[at] ?? 0))
          : strict.decode(bytes.subarray(at, at + length));
      at += length ?? 1;
    }
    return found;
  }
}

function isCharacter(bytes: Uint8Array, size: number): boolean {
  if (bytes.byteLength < size) return false;
  try {
    strict.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** The bytes {@link escaped} was given. */
export function unescaped(text: string): Uint8Array {
  if (!/[\udc80-\udcff]/u.test(text)) return utf8.encode(text);
  const parts = Array.from(text, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code >= ESCAPE + 0x80 && code <= ESCAPE + 0xff ? Uint8Array.of(code - ESCAPE) : utf8.encode(character);
  });
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return bytes;
}

/** Decodes UTF-8 up to the first NUL, or the whole slice when it has none. */
export function cstr(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  // `slice` copies: replies are decoded in the shared slot, and browsers refuse to decode a shared view.
  return text.decode(end < 0 ? bytes.slice() : bytes.slice(0, end));
}

/** The bytes up to the first NUL, or the whole slice when it has none, as a view of `bytes`. */
export function cbytes(bytes: Uint8Array): Uint8Array {
  const end = bytes.indexOf(0);
  return end < 0 ? bytes : bytes.subarray(0, end);
}

export function fields(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function u64(view: DataView, at: number): bigint {
  return view.getBigUint64(at, true);
}

/** Reads the two halves as numbers: a BigInt per field made Stat decoding cost more than its syscall. */
export function i64(view: DataView, at: number): number {
  const value = view.getInt32(at + 4, true) * 2 ** 32 + view.getUint32(at, true);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`i64 field at ${at} holds ${view.getBigInt64(at, true)}, outside the safe integer range`);
  }
  return value;
}

export function setU64(view: DataView, at: number, value: bigint): void {
  view.setBigUint64(at, value, true);
}

export function setI64(view: DataView, at: number, value: number): void {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${value} is not a safe integer`);
  view.setBigInt64(at, BigInt(value), true);
}

export function u64Bytes(value: bigint): Uint8Array {
  const bytes = new Uint8Array(I64_BYTES);
  setU64(fields(bytes), 0, value);
  return bytes;
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.byteLength;
  }
  return joined;
}

export function encodeArray<T>(values: readonly T[], codec: StructCodec<T>): Uint8Array {
  return concat(values.map((value) => codec.encode(value)));
}

/** Clamps a requested count to `room`; a negative request passes through for the kernel to reject. */
export function fit(requested: number, room: number): number {
  return Math.min(requested, Math.max(Math.floor(room), 0));
}

export function fitBytes(bytes: Uint8Array, room: number): Uint8Array {
  return bytes.subarray(0, fit(bytes.byteLength, room));
}

/** Truncates buffers in order so their total fits `room`, keeping one entry per buffer. */
export function fitBuffers(buffers: readonly Uint8Array[], room: number): Uint8Array[] {
  let left = Math.max(room, 0);
  return buffers.map((buffer) => {
    const kept = fitBytes(buffer, left);
    left -= kept.byteLength;
    return kept;
  });
}

export function fitLengths(lengths: readonly number[], room: number): number[] {
  let left = Math.max(room, 0);
  return lengths.map((length) => {
    const kept = fit(length, left);
    left -= Math.max(kept, 0);
    return kept;
  });
}

export function outputAt(result: CallResult, index: number): Uint8Array {
  const bytes = result.outputs[index];
  if (bytes === undefined) throw new Error(`syscall result has no output ${index}`);
  return bytes;
}

/** A copy of the first `ret` bytes of an output the kernel fills up to its return value. */
export function written(result: CallResult, index: number): Uint8Array {
  return sliceShared(outputAt(result, index), 0, result.value);
}

export function structs<T>(bytes: Uint8Array, count: number, codec: StructDecoder<T>): T[] {
  return Array.from({ length: count }, (_value, index) =>
    codec.decode(bytes.subarray(index * codec.size, (index + 1) * codec.size))
  );
}

/** Variable-length records such as `linux_dirent64`, each carrying its own length at `lengthAt`. */
export function records<T>(bytes: Uint8Array, codec: StructDecoder<T>, lengthAt: number): T[] {
  const view = fields(bytes);
  const found: T[] = [];
  for (let at = 0; at < bytes.byteLength;) {
    const length = at + lengthAt + 2 <= bytes.byteLength ? view.getUint16(at + lengthAt, true) : 0;
    if (length < codec.size || at + length > bytes.byteLength) {
      throw new RangeError(`record at ${at} has length ${length}, outside the ${bytes.byteLength}-byte buffer`);
    }
    found.push(codec.decode(bytes.subarray(at, at + length)));
    at += length;
  }
  return found;
}

/** Copies out the `count` bytes the kernel scattered over `buffers` in order, as `readv` fills them. */
export function spread(buffers: readonly Uint8Array[], count: number): Uint8Array[] {
  let left = count;
  return buffers.map((buffer) => {
    const kept = sliceShared(buffer, 0, Math.min(buffer.byteLength, left));
    left -= kept.byteLength;
    return kept;
  });
}
