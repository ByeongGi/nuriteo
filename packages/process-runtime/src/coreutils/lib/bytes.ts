/**
 * Byte strings: one JS char per byte (code 0..255), the C locale's view of data. Text tools work
 * on these so that any byte sequence survives a round trip, and `.` or `[a-z]` mean what they mean
 * under `LC_ALL=C`. Arguments arrive as UTF-8 decoded strings; `utf8Bin` turns one into the bytes
 * it names before it meets data.
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder();
// Widening each byte to a UTF-16 code unit and decoding natively is byte-exact and ~20x faster than
// String.fromCharCode over spread chunks (measured on 64 KiB). It also copies, so a view of shared
// memory never reaches TextDecoder, which browsers refuse.
const utf16 = new TextDecoder("utf-16le");

export function bin(bytes: Uint8Array): string {
  return utf16.decode(new Uint16Array(bytes));
}

export function binBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let at = 0; at < text.length; at += 1) bytes[at] = text.charCodeAt(at);
  return bytes;
}

/** The UTF-8 bytes of `text`, as a byte string. */
export function utf8Bin(text: string): string {
  return /^[\x00-\x7f]*$/.test(text) ? text : bin(encoder.encode(text));
}

/** A byte string read as UTF-8, for handing back to APIs that take text (paths, argv). */
export function binText(text: string): string {
  return /^[\x00-\x7f]*$/.test(text) ? text : decoder.decode(binBytes(text));
}

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/** Copies first: syscall replies may be views of a SharedArrayBuffer, which TextDecoder refuses in browsers. */
export function text(bytes: Uint8Array): string {
  return decoder.decode(bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice());
}
