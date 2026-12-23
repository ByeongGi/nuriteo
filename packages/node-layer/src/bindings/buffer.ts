// buffer, string_decoder, and encoding_binding: byte and string conversions in plain JS.
import { ENCODINGS } from "../generated/node-data.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";

type Encoding = (typeof ENCODINGS)[number];

const encodingAt = (value: number): Encoding => ENCODINGS[value] ?? "utf8";

const ALIASES: Readonly<Record<string, Encoding>> = {
  "utf-8": "utf8",
  binary: "latin1",
  ucs2: "utf16le",
  "ucs-2": "utf16le",
  "utf-16le": "utf16le"
};

/** An encoding name as Node's stream code passes it, mapped to the binding's enum. */
export function encodingNamed(name: string): Encoding {
  return ENCODINGS.find((encoding) => encoding === name) ?? ALIASES[name.toLowerCase()] ?? "utf8";
}

// Captured at import: Node's bootstrap replaces the globals with its own classes, which call back here.
const HostTextDecoder = TextDecoder;
const utf8Decoder = new HostTextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

/**
 * The bytes of any ArrayBufferView as a plain Uint8Array, without copying. A Buffer is not used
 * directly: Node overrides indexOf, slice, toString, and friends to call back into this binding.
 */
export function bytesOf(view: ArrayBufferView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

/**
 * The bytes of `view`, copied when they live in a SharedArrayBuffer: the engine's TextDecoder
 * refuses shared views, where Node decodes them (wasm memories shared with worker threads are).
 */
function unshared(view: ArrayBufferView): ArrayBufferView {
  return view.buffer instanceof SharedArrayBuffer ? bytesOf(view).slice() : view;
}

/** Whether a view's buffer, or the buffer itself, is a detached ArrayBuffer. */
function isDetached(input: ArrayBufferView | ArrayBuffer | SharedArrayBuffer): boolean {
  const buffer = ArrayBuffer.isView(input) ? input.buffer : input;
  return buffer instanceof ArrayBuffer && buffer.detached;
}

function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 8192) {
    text += String.fromCharCode(...bytes.subarray(at, Math.min(at + 8192, bytes.length)));
  }
  return text;
}

const HEX = Array.from({ length: 256 }, (_value, byte) => byte.toString(16).padStart(2, "0"));

function hex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += HEX[byte];
  return text;
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUE = new Int8Array(256).fill(-1);
for (let i = 0; i < 64; i += 1) BASE64_VALUE[BASE64.charCodeAt(i)] = i;
BASE64_VALUE["-".charCodeAt(0)] = 62;
BASE64_VALUE["_".charCodeAt(0)] = 63;

function base64(bytes: Uint8Array, url: boolean): string {
  const alphabet = url ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" : BASE64;
  let text = "";
  let at = 0;
  for (; at + 2 < bytes.length; at += 3) {
    const n = ((bytes[at] ?? 0) << 16) | ((bytes[at + 1] ?? 0) << 8) | (bytes[at + 2] ?? 0);
    text +=
      alphabet[n >> 18] + (alphabet[(n >> 12) & 63] ?? "") + (alphabet[(n >> 6) & 63] ?? "") + (alphabet[n & 63] ?? "");
  }
  const rest = bytes.length - at;
  if (rest > 0) {
    const n = ((bytes[at] ?? 0) << 16) | (rest === 2 ? (bytes[at + 1] ?? 0) << 8 : 0);
    text += (alphabet[n >> 18] ?? "") + (alphabet[(n >> 12) & 63] ?? "");
    if (rest === 2) text += alphabet[(n >> 6) & 63] ?? "";
    if (!url) text += rest === 1 ? "==" : "=";
  }
  return text;
}

/** Node's lenient decoder: both alphabets, other characters skipped, stops at padding. */
function base64Decode(text: string): Uint8Array {
  const out = new Uint8Array(Math.ceil((text.length * 3) / 4));
  let bits = 0;
  let acc = 0;
  let length = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 61) break;
    const value = code < 256 ? (BASE64_VALUE[code] ?? -1) : -1;
    if (value < 0) continue;
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[length++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, length);
}

function hexDecode(text: string): Uint8Array {
  const out = new Uint8Array(text.length >>> 1);
  let length = 0;
  for (; length < out.length; length += 1) {
    const value = Number.parseInt(text.slice(length * 2, length * 2 + 2), 16);
    if (Number.isNaN(value) || !/^[0-9a-fA-F]{2}$/.test(text.slice(length * 2, length * 2 + 2))) break;
    out[length] = value;
  }
  return out.subarray(0, length);
}

/** Code units as they are: TextDecoder would replace a lone surrogate with U+FFFD; Node keeps it. */
function ucs2Decode(bytes: Uint8Array): string {
  let text = "";
  const units = new Uint16Array(Math.min(8192, bytes.length >> 1));
  for (let at = 0; at + 1 < bytes.length;) {
    let n = 0;
    for (; n < units.length && at + 1 < bytes.length; n += 1, at += 2)
      units[n] = (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
    text += String.fromCharCode(...units.subarray(0, n));
  }
  return text;
}

function ucs2Encode(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = code >>> 8;
  }
  return out;
}

function latin1Encode(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

export function encodeString(text: string, encoding: Encoding): Uint8Array {
  switch (encoding) {
    case "utf8":
    case "buffer":
      return encoder.encode(text);
    case "ascii":
    case "latin1":
      return latin1Encode(text);
    case "utf16le":
      return ucs2Encode(text);
    case "base64":
    case "base64url":
      return base64Decode(text);
    case "hex":
      return hexDecode(text);
  }
}

export function decodeBytes(bytes: Uint8Array, encoding: Encoding): string {
  switch (encoding) {
    case "utf8":
    case "buffer":
      return utf8Decoder.decode(unshared(bytes));
    case "ascii": {
      const masked = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i += 1) masked[i] = (bytes[i] ?? 0) & 0x7f;
      return latin1(masked);
    }
    case "latin1":
      return latin1(bytes);
    case "utf16le":
      return ucs2Decode(bytes);
    case "base64":
      return base64(bytes, false);
    case "base64url":
      return base64(bytes, true);
    case "hex":
      return hex(bytes);
  }
}

function utf8Length(text: string): number {
  let length = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) length += 1;
    else if (code < 0x800) length += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      length += 4;
      i += 1;
    } else length += 3;
  }
  return length;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

/** src/node_buffer.cc IndexOfOffset. */
function indexOfOffset(length: number, offset: number, needle: number, forward: boolean): number {
  if (offset < 0) {
    if (offset + length >= 0) return length + offset;
    return forward || needle === 0 ? 0 : -1;
  }
  if (offset + needle <= length) return offset;
  if (needle === 0) return length;
  return forward ? -1 : length - 1;
}

/** args[n].As<Integer>()->Value(): a Number taken as int64 (fractions dropped; infinities stay past every bound). */
const asInt64 = (value: number): number => (Number.isFinite(value) ? Math.trunc(value) : value);

/**
 * nbytes::SearchString: the first match at or after `start` going forward, or the last one at or
 * before `start` going backward; `haystackLength` when there is none.
 */
function searchUnits(
  haystack: ArrayLike<number>,
  haystackLength: number,
  needle: ArrayLike<number>,
  start: number,
  forward: boolean
): number {
  const needleLength = needle.length;
  if (haystackLength < needleLength) return haystackLength;
  const diff = haystackLength - needleLength;
  const matchesAt = (at: number): boolean => {
    for (let j = 0; j < needleLength; j += 1) if (haystack[at + j] !== needle[j]) return false;
    return true;
  };
  if (forward) {
    for (let at = start; at <= diff; at += 1) if (matchesAt(at)) return at;
    return haystackLength;
  }
  for (let at = Math.min(start, diff); at >= 0; at -= 1) if (matchesAt(at)) return at;
  return haystackLength;
}

/** The UTF-16LE code units of `bytes`' first `length` bytes (length even). */
function units16(bytes: Uint8Array, length: number): Uint16Array {
  const units = new Uint16Array(length / 2);
  for (let i = 0; i < units.length; i += 1) units[i] = (bytes[2 * i] ?? 0) | ((bytes[2 * i + 1] ?? 0) << 8);
  return units;
}

/**
 * Node 26 GetIndexOfSearchRange: the start offset and exclusive end the search covers, or the
 * result known without searching. `end` is new in Node 26 (buf.indexOf(value, offset, end)).
 */
function searchRange(
  haystackLength: number,
  needleLength: number,
  offset: number,
  end: number,
  forward: boolean,
  ucs2: boolean,
  alignUcs2Offset: boolean
): { readonly offset: number; readonly end: number } | { readonly early: number } {
  let searchEnd = Math.min(Math.max(end, 0), haystackLength);
  if (ucs2) searchEnd -= searchEnd % 2;
  const optOffset = indexOfOffset(haystackLength, offset, needleLength, forward);
  if (needleLength === 0) return { early: Math.min(optOffset, searchEnd) };
  if (haystackLength === 0 || optOffset <= -1) return { early: -1 };
  let start = optOffset;
  if (!forward && start >= searchEnd) {
    if (searchEnd === 0) return { early: -1 };
    start = searchEnd - 1;
  } else if (forward && start >= searchEnd) {
    return { early: -1 };
  }
  if (alignUcs2Offset && ucs2 && forward) {
    start += start % 2;
    if (start >= searchEnd) return { early: -1 };
  }
  if ((forward && needleLength + start > searchEnd) || needleLength > searchEnd) return { early: -1 };
  return { offset: start, end: searchEnd };
}

/** IndexOfBuffer: `encoding` UCS2 searches whole code units. */
function indexOfBuffer(
  haystack: Uint8Array,
  needle: Uint8Array,
  offset: number,
  encoding: Encoding,
  forward: boolean,
  end: number
): number {
  const ucs2 = encoding === "utf16le";
  const range = searchRange(haystack.length, needle.length, asInt64(offset), asInt64(end), forward, ucs2, false);
  if ("early" in range) return range.early;
  let result: number;
  if (ucs2) {
    if (range.end < 2 || needle.length < 2) return -1;
    const needleUnits = units16(needle, needle.length - (needle.length % 2));
    result =
      2 * searchUnits(units16(haystack, range.end), range.end / 2, needleUnits, Math.floor(range.offset / 2), forward);
  } else {
    result = searchUnits(haystack, range.end, needle, range.offset, forward);
  }
  return result >= range.end ? -1 : result;
}

/** IndexOfString: the needle in the haystack's encoding; UCS-2 haystacks drop an odd last byte. */
function indexOfString(
  buffer: Uint8Array,
  needle: string,
  offset: number,
  encoding: Encoding,
  forward: boolean,
  end: number
): number {
  const ucs2 = encoding === "utf16le";
  const haystackLength = ucs2 ? buffer.length - (buffer.length % 2) : buffer.length;
  const encoded = ucs2 ? undefined : encodeString(needle, encoding);
  const needleLength = ucs2 ? needle.length * 2 : (encoded?.length ?? 0);
  const range = searchRange(haystackLength, needleLength, asInt64(offset), asInt64(end), forward, ucs2, true);
  if ("early" in range) return range.early;
  let result = range.end;
  if (ucs2) {
    if (range.end < 2 || needle.length < 1) return -1;
    const needleUnits = Array.from({ length: needle.length }, (_, i) => needle.charCodeAt(i));
    result =
      2 * searchUnits(units16(buffer, range.end), range.end / 2, needleUnits, Math.floor(range.offset / 2), forward);
  } else if (encoding === "utf8" || encoding === "ascii" || encoding === "latin1") {
    result = searchUnits(buffer, range.end, encoded ?? new Uint8Array(0), range.offset, forward);
  }
  return result >= range.end ? -1 : result;
}

/** IndexOfNumberImpl: memchr forward from the offset, memrchr backward from it, both within `end`. */
function indexOfNumber(buffer: Uint8Array, value: number, offset: number, forward: boolean, end: number): number {
  const length = buffer.length;
  const start = indexOfOffset(length, asInt64(offset), 1, forward);
  if (start <= -1 || length === 0) return -1;
  const searchEnd = Math.min(Math.max(asInt64(end), 0), length);
  const byte = value & 255;
  if (forward) {
    if (start >= searchEnd) return -1;
    const at = buffer.subarray(0, searchEnd).indexOf(byte, start);
    return at;
  }
  const backwardEnd = Math.min(start + 1, searchEnd);
  if (backwardEnd === 0) return -1;
  return buffer.subarray(0, backwardEnd).lastIndexOf(byte);
}

function writeEncoded(target: ArrayBufferView, source: Uint8Array, offset: number, length: number): number {
  const dest = bytesOf(target);
  const count = Math.max(0, Math.min(source.length, length, dest.length - offset));
  dest.set(source.subarray(0, count), offset);
  return count;
}

const writer =
  (encoding: Encoding) =>
  (target: ArrayBufferView, text: string, offset = 0, length = target.byteLength - offset): number =>
    writeEncoded(target, encodeString(text, encoding), offset, length);

const slicer =
  (encoding: Encoding) =>
  (source: ArrayBufferView, start = 0, end = source.byteLength): string =>
    decodeBytes(bytesOf(source).subarray(start, end), encoding);

function swap(view: ArrayBufferView, size: number): void {
  const bytes = bytesOf(view);
  for (let at = 0; at + size <= bytes.length; at += size) bytes.subarray(at, at + size).reverse();
}

export function bufferBinding(rt: Runtime): BindingObject {
  return {
    kMaxLength: 2 ** 53 - 1,
    kStringMaxLength: 2 ** 29 - 24,
    setBufferPrototype() {},
    createUnsafeArrayBuffer: (size: number) => new ArrayBuffer(size),
    // JavaScript cannot see a backing store's address. Node itself answers 0 where an address means
    // nothing (while building a snapshot); the engine's allocations are at least 8-byte aligned.
    arrayBufferAlignedOffset: (_buffer: ArrayBuffer, _alignment: number) => 0,
    setDetachKey() {},
    byteLengthUtf8: utf8Length,
    // Node's fast path answers -1 when it cannot count without flattening; this one always can.
    byteLengthUtf8Fast: utf8Length,
    copy(
      source: ArrayBufferView,
      target: ArrayBufferView,
      targetStart: number,
      sourceStart: number,
      count: number
    ): number {
      bytesOf(target).set(bytesOf(source).subarray(sourceStart, sourceStart + count), targetStart);
      return count;
    },
    copyArrayBuffer(dest: ArrayBuffer, destOffset: number, source: ArrayBuffer, sourceOffset: number, count: number) {
      new Uint8Array(dest, destOffset, count).set(new Uint8Array(source, sourceOffset, count));
    },
    compare: (a: ArrayBufferView, b: ArrayBufferView) => compareBytes(bytesOf(a), bytesOf(b)),
    compareOffset: (
      source: ArrayBufferView,
      target: ArrayBufferView,
      targetStart: number,
      sourceStart: number,
      targetEnd: number,
      sourceEnd: number
    ) =>
      compareBytes(bytesOf(source).subarray(sourceStart, sourceEnd), bytesOf(target).subarray(targetStart, targetEnd)),
    fill(target: ArrayBufferView, value: unknown, start: number, end: number, encoding?: string): number | undefined {
      const dest = bytesOf(target);
      if (start > end || end > dest.length) return -2;
      const pattern =
        typeof value === "string"
          ? encodeString(value, encodingNamed(encoding ?? "utf8"))
          : ArrayBuffer.isView(value)
            ? bytesOf(value)
            : Uint8Array.of(Number(value) & 255);
      if (pattern.length === 0) return -1;
      for (let at = start; at < end; at += pattern.length)
        dest.set(pattern.subarray(0, Math.min(pattern.length, end - at)), at);
      return undefined;
    },
    // Node 26: each takes the search's exclusive end last (buf.indexOf(value, offset, end, encoding)).
    indexOfBuffer: (
      haystack: ArrayBufferView,
      needle: ArrayBufferView,
      offset: number,
      encoding: number,
      forward: boolean,
      end: number
    ) => indexOfBuffer(bytesOf(haystack), bytesOf(needle), offset, encodingAt(encoding), forward, end),
    indexOfNumber: (haystack: ArrayBufferView, value: number, offset: number, forward: boolean, end: number) =>
      indexOfNumber(bytesOf(haystack), value, offset, forward, end),
    indexOfString: (
      haystack: ArrayBufferView,
      needle: string,
      offset: number,
      encoding: number,
      forward: boolean,
      end: number
    ) => indexOfString(bytesOf(haystack), needle, offset, encodingAt(encoding), forward, end),
    swap16: (view: ArrayBufferView) => swap(view, 2),
    swap32: (view: ArrayBufferView) => swap(view, 4),
    swap64: (view: ArrayBufferView) => swap(view, 8),
    isUtf8(view: ArrayBufferView): boolean {
      // ArrayBufferViewContents of a detached buffer is empty, which validates.
      if (isDetached(view)) return true;
      try {
        new HostTextDecoder("utf-8", { fatal: true }).decode(unshared(view));
        return true;
      } catch {
        return false;
      }
    },
    // ValidateAscii over ArrayBufferViewContents: a view, or a whole (Shared)ArrayBuffer; detached is empty.
    isAscii: (input: ArrayBufferView | ArrayBuffer | SharedArrayBuffer) =>
      isDetached(input) ||
      (ArrayBuffer.isView(input) ? bytesOf(input) : new Uint8Array(input)).every((byte) => byte < 0x80),
    // Every UTF-16 code unit is at most 0xFF (U+0000-U+00FF, not windows-1252).
    isLatin1: (text: string) => !/[^\u0000-\u00ff]/.test(text),
    /** UTF-16 units of the bytes decoded as UTF-8, each invalid sequence one U+FFFD as Node counts it. */
    stringLengthUtf8: (input: ArrayBufferView | ArrayBuffer | SharedArrayBuffer) =>
      utf8Decoder.decode(unshared(ArrayBuffer.isView(input) ? input : new Uint8Array(input))).length,
    /**
     * WebSocket masking (RFC 6455 5.3): destination[offset + i] = source[i] ^ mask byte (i % 4), the
     * mask's bytes little-endian in a uint32. False, writing nothing, when the destination is immutable.
     */
    mask(source: ArrayBufferView, destination: ArrayBufferView, offset: number, length: number, mask: number): boolean {
      const buffer = destination.buffer as ArrayBuffer & { readonly immutable?: boolean };
      if (buffer.immutable === true) return false;
      if (length === 0) return true;
      const input = source === destination ? bytesOf(destination).slice(0, length) : bytesOf(source).slice(0, length);
      const output = bytesOf(destination).subarray(offset, offset + length);
      for (let i = 0; i < length; i += 1) output[i] = (input[i] ?? 0) ^ ((mask >>> (8 * (i & 3))) & 0xff);
      return true;
    },
    btoa(text: string): string | number {
      for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) > 0xff) return -1;
      return rt.host.btoa(text);
    },
    atob(text: string): string | number {
      const stripped = text.replace(/[\t\n\f\r ]/g, "");
      try {
        return rt.host.atob(stripped);
      } catch {
        return stripped.replace(/=+$/, "").length % 4 === 1 && /^[A-Za-z0-9+/=]*$/.test(stripped) ? -1 : -2;
      }
    },
    asciiSlice: slicer("ascii"),
    latin1Slice: slicer("latin1"),
    utf8Slice: slicer("utf8"),
    ucs2Slice: slicer("utf16le"),
    hexSlice: slicer("hex"),
    base64Slice: slicer("base64"),
    base64urlSlice: slicer("base64url"),
    asciiWriteStatic: writer("latin1"),
    latin1WriteStatic: writer("latin1"),
    utf8WriteStatic(target: ArrayBufferView, text: string, offset = 0, length = target.byteLength - offset): number {
      const dest = bytesOf(target);
      const window = dest.subarray(offset, offset + Math.max(0, Math.min(length, dest.length - offset)));
      return encoder.encodeInto(text, window).written;
    },
    hexWrite: writer("hex"),
    ucs2Write(target: ArrayBufferView, text: string, offset = 0, length = target.byteLength - offset): number {
      return writeEncoded(target, ucs2Encode(text), offset, length & ~1);
    },
    base64Write: writer("base64"),
    base64urlWrite: writer("base64url")
  };
}

/** src/string_decoder.h field offsets inside the state buffer. */
const DECODER = { start: 0, missing: 4, buffered: 5, encoding: 6, size: 7 } as const;

/** Port of StringDecoder::DecodeData (src/string_decoder.cc) over a state buffer the JS owns. */
function decodeChunk(state: Uint8Array, input: Uint8Array): string {
  const encoding = encodingAt(state[DECODER.encoding] ?? 1);
  if (encoding === "ascii" || encoding === "hex" || encoding === "latin1") return decodeBytes(input, encoding);
  let data = input;
  let prepend = "";
  const missing = (): number => state[DECODER.missing] ?? 0;
  const buffered = (): number => state[DECODER.buffered] ?? 0;
  if (missing() > 0) {
    if (encoding === "utf8") {
      for (let i = 0; i < data.length && i < missing(); i += 1) {
        if (((data[i] ?? 0) & 0xc0) !== 0x80) {
          state[DECODER.missing] = 0;
          state.set(data.subarray(0, i), DECODER.start + buffered());
          state[DECODER.buffered] = buffered() + i;
          data = data.subarray(i);
          break;
        }
      }
    }
    const found = Math.min(data.length, missing());
    state.set(data.subarray(0, found), DECODER.start + buffered());
    data = data.subarray(found);
    state[DECODER.missing] = missing() - found;
    state[DECODER.buffered] = buffered() + found;
    if (missing() === 0) {
      prepend = decodeBytes(state.subarray(DECODER.start, DECODER.start + buffered()), encoding);
      state[DECODER.buffered] = 0;
    }
  }
  if (data.length === 0) return prepend;
  const last = data[data.length - 1] ?? 0;
  if (encoding === "utf8" && last & 0x80) {
    for (let i = data.length - 1; ; i -= 1) {
      state[DECODER.buffered] = buffered() + 1;
      const byte = data[i] ?? 0;
      if ((byte & 0xc0) === 0x80) {
        if (buffered() >= 4 || i === 0) {
          state[DECODER.buffered] = 0;
          break;
        }
        continue;
      }
      if ((byte & 0xe0) === 0xc0) state[DECODER.missing] = 2;
      else if ((byte & 0xf0) === 0xe0) state[DECODER.missing] = 3;
      else if ((byte & 0xf8) === 0xf0) state[DECODER.missing] = 4;
      else {
        state[DECODER.buffered] = 0;
        break;
      }
      if (buffered() >= missing()) {
        state[DECODER.missing] = 0;
        state[DECODER.buffered] = 0;
      }
      state[DECODER.missing] = missing() - buffered();
      break;
    }
  } else if (encoding === "utf16le") {
    if (data.length % 2 === 1) {
      state[DECODER.buffered] = 1;
      state[DECODER.missing] = 1;
    } else if ((last & 0xfc) === 0xd8) {
      state[DECODER.buffered] = 2;
      state[DECODER.missing] = 2;
    }
  } else if (encoding === "base64" || encoding === "base64url") {
    state[DECODER.buffered] = data.length % 3;
    if (buffered() > 0) state[DECODER.missing] = 3 - buffered();
  }
  let body = data;
  if (buffered() > 0) {
    body = data.subarray(0, data.length - buffered());
    state.set(data.subarray(data.length - buffered()), DECODER.start);
  }
  return prepend + (body.length > 0 ? decodeBytes(body, encoding) : "");
}

function flushDecoder(state: Uint8Array): string {
  const encoding = encodingAt(state[DECODER.encoding] ?? 1);
  if (encoding === "utf16le" && (state[DECODER.buffered] ?? 0) % 2 === 1) {
    state[DECODER.missing] = (state[DECODER.missing] ?? 0) - 1;
    state[DECODER.buffered] = (state[DECODER.buffered] ?? 0) - 1;
  }
  const count = state[DECODER.buffered] ?? 0;
  if (count === 0) return "";
  const text = decodeBytes(state.subarray(DECODER.start, DECODER.start + count), encoding);
  state[DECODER.missing] = 0;
  state[DECODER.buffered] = 0;
  return text;
}

export function stringDecoderBinding(): BindingObject {
  return {
    kIncompleteCharactersStart: DECODER.start,
    kIncompleteCharactersEnd: DECODER.missing,
    kMissingBytes: DECODER.missing,
    kBufferedBytes: DECODER.buffered,
    kEncodingField: DECODER.encoding,
    kNumFields: DECODER.size,
    kSize: DECODER.size,
    encodings: [...ENCODINGS],
    decode: (state: Uint8Array, chunk: ArrayBufferView) => decodeChunk(state, bytesOf(chunk)),
    flush: (state: Uint8Array) => flushDecoder(state)
  };
}

export function encodingBinding(rt: Runtime): BindingObject {
  const encodeIntoResults = new Uint32Array(2);
  // node_errors.h's THROW_ERR_ENCODING_INVALID_ENCODED_DATA: a plain TypeError with an own `code`.
  // (The JS twin in internal/errors takes `(encoding, ret)` and adds `errno`, which this one has not.)
  const invalidData = (encoding: string): Error =>
    Object.assign(new TypeError(`The encoded data was not valid for encoding ${encoding}`), {
      code: "ERR_ENCODING_INVALID_ENCODED_DATA"
    });
  const decode = (view: ArrayBufferView, ignoreBOM: boolean, fatal: boolean, label: string): string => {
    try {
      return new HostTextDecoder(label, { ignoreBOM, fatal }).decode(unshared(view));
    } catch {
      throw invalidData(label);
    }
  };
  return {
    encodeIntoResults,
    encodeInto(source: string, dest: Uint8Array) {
      const { read, written } = encoder.encodeInto(source, dest);
      encodeIntoResults[0] = read;
      encodeIntoResults[1] = written;
    },
    encodeUtf8String: (text: string) => encoder.encode(text),
    decodeUTF8: (view: ArrayBufferView, ignoreBOM: boolean, fatal: boolean) => decode(view, ignoreBOM, fatal, "utf-8"),
    decodeLatin1: (view: ArrayBufferView) => latin1(bytesOf(view)),
    toASCII(domain: string): string {
      try {
        return new rt.host.URL(`http://${domain}`).hostname;
      } catch {
        return "";
      }
    },
    toUnicode: (domain: string) => domain
  };
}
