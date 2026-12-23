// internalBinding('serdes'): V8's ValueSerializer wire format, version 15, so the bytes v8.serialize
// returns are the bytes host Node writes and reads. Where V8 decides by a representation JS cannot
// see (Smi or heap number, packed or holey elements, one- or two-byte strings), this picks what V8
// picks for values built the ordinary way.
import type { BindingObject } from "../registry.ts";
import { codedError } from "./errors.ts";

const VERSION = 15;
const MIN_VERSION = 13;
const UNABLE = "Unable to deserialize cloned data.";
const UNSUPPORTED_VERSION = "Unable to deserialize cloned data due to invalid or unsupported version.";

const code = (char: string): number => char.charCodeAt(0);

/** SerializationTag in V8's value-serializer.cc. */
const TAG = {
  version: 0xff,
  padding: 0x00,
  verifyObjectCount: code("?"),
  theHole: code("-"),
  undefined: code("_"),
  null: code("0"),
  true: code("T"),
  false: code("F"),
  int32: code("I"),
  uint32: code("U"),
  double: code("N"),
  bigint: code("Z"),
  utf8String: code("S"),
  oneByteString: code('"'),
  twoByteString: code("c"),
  objectReference: code("^"),
  beginObject: code("o"),
  endObject: code("{"),
  beginSparseArray: code("a"),
  endSparseArray: code("@"),
  beginDenseArray: code("A"),
  endDenseArray: code("$"),
  date: code("D"),
  trueObject: code("y"),
  falseObject: code("x"),
  numberObject: code("n"),
  bigintObject: code("z"),
  stringObject: code("s"),
  regExp: code("R"),
  beginMap: code(";"),
  endMap: code(":"),
  beginSet: code("'"),
  endSet: code(","),
  arrayBuffer: code("B"),
  resizableArrayBuffer: code("~"),
  arrayBufferTransfer: code("t"),
  arrayBufferView: code("V"),
  sharedArrayBuffer: code("u"),
  hostObject: code("\\"),
  error: code("r")
} as const;

/** ErrorTag: an optional prototype tag picked by the error's `name`, then message, stack, cause, end. */
const ERROR_TAG = { message: code("m"), stack: code("s"), cause: code("c"), end: code(".") } as const;
const ERROR_PROTOTYPES: readonly (readonly [tag: number, ctor: ErrorConstructor])[] = [
  [code("E"), EvalError],
  [code("R"), RangeError],
  [code("F"), ReferenceError],
  [code("S"), SyntaxError],
  [code("T"), TypeError],
  [code("U"), URIError]
];

/** ArrayBufferViewTag, by the view's constructor name. */
const VIEW_TAGS: ReadonlyMap<string, number> = new Map([
  ["Int8Array", code("b")],
  ["Uint8Array", code("B")],
  ["Uint8ClampedArray", code("C")],
  ["Int16Array", code("w")],
  ["Uint16Array", code("W")],
  ["Int32Array", code("d")],
  ["Uint32Array", code("D")],
  ["Float16Array", code("h")],
  ["Float32Array", code("f")],
  ["Float64Array", code("F")],
  ["BigInt64Array", code("q")],
  ["BigUint64Array", code("Q")],
  ["DataView", code("?")]
]);
const VIEW_NAMES: ReadonlyMap<number, string> = new Map([...VIEW_TAGS].map(([name, tag]) => [tag, name]));
const VIEW_FLAG = { lengthTracking: 1, backedByResizable: 2 } as const;

type ViewConstructor = new (buffer: ArrayBufferLike, byteOffset: number, length?: number) => ArrayBufferView;

const getter = (prototype: object, name: PropertyKey): ((this: unknown) => unknown) => {
  const get = Object.getOwnPropertyDescriptor(prototype, name)?.get;
  if (get === undefined) throw new Error(`no getter ${String(name)}`);
  return get;
};

/** JSRegExp flag bits as V8 numbers them, each read through the engine's own getter. */
const REGEXP_FLAGS: readonly (readonly [flag: string, bit: number, get: (this: unknown) => unknown])[] = [
  ["g", 1, getter(RegExp.prototype, "global")],
  ["i", 2, getter(RegExp.prototype, "ignoreCase")],
  ["m", 4, getter(RegExp.prototype, "multiline")],
  ["y", 8, getter(RegExp.prototype, "sticky")],
  ["u", 16, getter(RegExp.prototype, "unicode")],
  ["s", 32, getter(RegExp.prototype, "dotAll")],
  ["d", 128, getter(RegExp.prototype, "hasIndices")],
  ["v", 256, getter(RegExp.prototype, "unicodeSets")]
];

const intrinsic = {
  arrayBufferByteLength: getter(ArrayBuffer.prototype, "byteLength"),
  sharedArrayBufferByteLength: getter(SharedArrayBuffer.prototype, "byteLength"),
  typedArrayName: getter(Object.getPrototypeOf(Int8Array.prototype) as object, Symbol.toStringTag),
  regExpSource: getter(RegExp.prototype, "source"),
  mapSize: getter(Map.prototype, "size"),
  setSize: getter(Set.prototype, "size"),
  mapEntries: Map.prototype.entries,
  setValues: Set.prototype.values,
  mapSet: Map.prototype.set,
  setAdd: Set.prototype.add,
  dateTime: Date.prototype.getTime,
  numberValue: Number.prototype.valueOf,
  booleanValue: Boolean.prototype.valueOf,
  stringValue: String.prototype.valueOf,
  bigintValue: BigInt.prototype.valueOf,
  symbolValue: Symbol.prototype.valueOf,
  functionSource: Function.prototype.toString,
  toString: Object.prototype.toString
};

/** True when `method` accepts `value` as its receiver: the engine's own brand check. */
const branded =
  (method: (this: unknown) => unknown) =>
  (value: object): boolean => {
    try {
      Reflect.apply(method, value, []);
      return true;
    } catch {
      return false;
    }
  };

const builtinTag = (value: object): string => (Reflect.apply(intrinsic.toString, value, []) as string).slice(8, -1);
const isErrorBrand = (Error as { isError?: (value: unknown) => boolean }).isError;

/** Objects V8 has a dedicated type for but no way to clone. */
const isUncloneable = (value: object): boolean => {
  const tag = builtinTag(value);
  return /^(?:Arguments|Promise|WeakMap|WeakSet|WeakRef|FinalizationRegistry|Generator|AsyncGenerator|Module)$|Iterator|^Intl\./.test(
    tag
  );
};

type Kind =
  | "object"
  | "array"
  | "view"
  | "arrayBuffer"
  | "sharedArrayBuffer"
  | "date"
  | "regExp"
  | "map"
  | "set"
  | "error"
  | "numberObject"
  | "booleanObject"
  | "stringObject"
  | "bigintObject"
  | "uncloneable";

/** Checked in order; the first that accepts a value names its kind, and anything else is a plain object. */
const KINDS: readonly (readonly [Kind, (value: object) => boolean])[] = [
  ["view", ArrayBuffer.isView],
  ["arrayBuffer", branded(intrinsic.arrayBufferByteLength)],
  ["sharedArrayBuffer", branded(intrinsic.sharedArrayBufferByteLength)],
  ["date", branded(intrinsic.dateTime)],
  ["regExp", branded(intrinsic.regExpSource)],
  ["map", branded(intrinsic.mapSize)],
  ["set", branded(intrinsic.setSize)],
  ["error", isErrorBrand ?? ((value) => builtinTag(value) === "Error")],
  ["numberObject", branded(intrinsic.numberValue)],
  ["booleanObject", branded(intrinsic.booleanValue)],
  ["stringObject", branded(intrinsic.stringValue)],
  ["bigintObject", branded(intrinsic.bigintValue)],
  ["uncloneable", (value) => branded(intrinsic.symbolValue)(value) || isUncloneable(value)]
];

function kindOf(value: object): Kind {
  if (Array.isArray(value)) return "array";
  const prototype = Object.getPrototypeOf(value) as unknown;
  // Literals and Object.create(null) skip the brand checks, each of which throws for a plain object.
  if ((prototype === Object.prototype || prototype === null) && builtinTag(value) === "Object") return "object";
  return KINDS.find(([, accepts]) => accepts(value))?.[0] ?? "object";
}

const isSmi = (value: number): boolean =>
  Number.isInteger(value) && value >= -0x8000_0000 && value <= 0x7fff_ffff && !Object.is(value, -0);

const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;
const arrayIndex = (key: string): number | undefined => {
  if (!ARRAY_INDEX.test(key)) return undefined;
  const index = Number(key);
  return index <= 0xffff_fffe ? index : undefined;
};

const varintSize = (value: number): number => {
  let size = 1;
  for (let rest = value >>> 7; rest !== 0; rest >>>= 7) size += 1;
  return size;
};

// ---- Writing ----

type Writer = { bytes: Uint8Array; length: number };

const newWriter = (): Writer => ({ bytes: new Uint8Array(64), length: 0 });

function reserve(w: Writer, count: number): void {
  if (w.length + count <= w.bytes.length) return;
  const grown = new Uint8Array(Math.max(w.bytes.length * 2, w.length + count));
  grown.set(w.bytes.subarray(0, w.length));
  w.bytes = grown;
}

function writeByte(w: Writer, value: number): void {
  reserve(w, 1);
  w.bytes[w.length++] = value;
}

function writeVarint(w: Writer, value: number): void {
  let rest = value >>> 0;
  reserve(w, 5);
  while (rest >= 0x80) {
    w.bytes[w.length++] = (rest & 0x7f) | 0x80;
    rest >>>= 7;
  }
  w.bytes[w.length++] = rest;
}

function writeVarint64(w: Writer, value: bigint): void {
  let rest = BigInt.asUintN(64, value);
  reserve(w, 10);
  while (rest >= 0x80n) {
    w.bytes[w.length++] = Number(rest & 0x7fn) | 0x80;
    rest >>= 7n;
  }
  w.bytes[w.length++] = Number(rest);
}

const scratch = new DataView(new ArrayBuffer(8));

function writeDouble(w: Writer, value: number): void {
  scratch.setFloat64(0, value, true);
  writeBytes(w, new Uint8Array(scratch.buffer));
}

function writeBytes(w: Writer, bytes: Uint8Array): void {
  reserve(w, bytes.length);
  w.bytes.set(bytes, w.length);
  w.length += bytes.length;
}

function writeNumber(w: Writer, value: number): void {
  if (isSmi(value)) {
    writeByte(w, TAG.int32);
    writeVarint(w, (value << 1) ^ (value >> 31));
  } else {
    writeByte(w, TAG.double);
    writeDouble(w, value);
  }
}

function writeString(w: Writer, value: string): void {
  if (!/[^\0-\xff]/.test(value)) {
    writeByte(w, TAG.oneByteString);
    writeVarint(w, value.length);
    reserve(w, value.length);
    for (let i = 0; i < value.length; i++) w.bytes[w.length++] = value.charCodeAt(i);
    return;
  }
  const byteLength = value.length * 2;
  // V8 keeps two-byte data at an even offset so its reader can view it in place.
  if ((w.length + 1 + varintSize(byteLength)) & 1) writeByte(w, TAG.padding);
  writeByte(w, TAG.twoByteString);
  writeVarint(w, byteLength);
  reserve(w, byteLength);
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    w.bytes[w.length++] = unit & 0xff;
    w.bytes[w.length++] = unit >> 8;
  }
}

/** A bitfield (byte length << 1 | sign), then the magnitude in little-endian 64-bit digits. */
function writeBigIntBody(w: Writer, value: bigint): void {
  const negative = value < 0n;
  const bytes: number[] = [];
  for (let rest = negative ? -value : value; rest > 0n; rest >>= 8n) bytes.push(Number(rest & 0xffn));
  const byteLength = Math.ceil(bytes.length / 8) * 8;
  writeVarint(w, byteLength * 2 + (negative ? 1 : 0));
  writeBytes(
    w,
    Uint8Array.from({ length: byteLength }, (_unused, i) => bytes[i] ?? 0)
  );
}

type SerializerState = {
  readonly self: object;
  writer: Writer;
  readonly ids: Map<object, number>;
  readonly transfers: Map<ArrayBuffer, number>;
  hostViews: boolean;
};

/** How V8 names a value in "% could not be cloned.": `#<Constructor>`, a function's source, or `[object Tag]`. */
function describe(value: object): string {
  if (typeof value === "function") return Reflect.apply(intrinsic.functionSource, value, []) as string;
  if (branded(intrinsic.symbolValue)(value)) return "[object Symbol]";
  const ctor = dataProperty(value, "constructor");
  if (typeof ctor === "function") {
    const name = dataProperty(ctor, "name");
    if (typeof name === "string" && name !== "") return `#<${name}>`;
  }
  const tag = dataProperty(value, Symbol.toStringTag);
  return `[object ${typeof tag === "string" ? tag : builtinTag(value)}]`;
}

function dataProperty(object: object, key: PropertyKey): unknown {
  for (let at: object | null = object; at !== null; at = Object.getPrototypeOf(at) as object | null) {
    const descriptor = Object.getOwnPropertyDescriptor(at, key);
    if (descriptor !== undefined) return "value" in descriptor ? descriptor.value : undefined;
  }
  return undefined;
}

/** The error the serializer's `_getDataCloneError` builds, as node_serdes.cc's ThrowDataCloneError calls it. */
function cloneError(s: SerializerState, message: string): unknown {
  return Reflect.apply(Reflect.get(s.self, "_getDataCloneError") as (message: string) => unknown, s.self, [message]);
}

function writeValue(s: SerializerState, value: unknown): void {
  const w = s.writer;
  switch (typeof value) {
    case "undefined":
      return writeByte(w, TAG.undefined);
    case "boolean":
      return writeByte(w, value ? TAG.true : TAG.false);
    case "number":
      return writeNumber(w, value);
    case "bigint":
      writeByte(w, TAG.bigint);
      return writeBigIntBody(w, value);
    case "string":
      return writeString(w, value);
    case "symbol":
      throw cloneError(s, `${value.toString()} could not be cloned.`);
    case "function":
      throw cloneError(s, `${describe(value)} could not be cloned.`);
    case "object":
      return value === null ? writeByte(w, TAG.null) : writeReceiver(s, value);
  }
}

function writeReceiver(s: SerializerState, value: object): void {
  const kind = kindOf(value);
  // A view's buffer goes first and takes the earlier id; the reader rebuilds the view on it.
  if (kind === "view" && !s.hostViews && !s.ids.has(value)) writeReceiver(s, (value as ArrayBufferView).buffer);
  const id = s.ids.get(value);
  if (id !== undefined) {
    writeByte(s.writer, TAG.objectReference);
    return writeVarint(s.writer, id);
  }
  s.ids.set(value, s.ids.size);
  WRITERS[kind](s, value);
}

/** Writes own enumerable properties as key, value pairs; returns how many it wrote. */
function writeProperties(s: SerializerState, object: object, keys: readonly string[]): number {
  let written = 0;
  for (const key of keys) {
    if (!Object.hasOwn(object, key)) continue;
    const value = (object as Record<string, unknown>)[key];
    const index = arrayIndex(key);
    if (index === undefined) writeString(s.writer, key);
    else writeNumber(s.writer, index);
    writeValue(s, value);
    written += 1;
  }
  return written;
}

/**
 * V8 writes an array densely only when its elements are packed: every index an own, plain, writable,
 * enumerable, configurable data property of an extensible array. Packed arrays of numbers that are
 * not all Smis hold doubles, and every element is then written as one.
 */
function packedElements(array: readonly unknown[]): "doubles" | "elements" | undefined {
  if (!Object.isExtensible(array)) return undefined;
  let numbers = true;
  let smis = true;
  for (let i = 0; i < array.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(array, i);
    if (
      descriptor === undefined ||
      !("value" in descriptor) ||
      descriptor.writable !== true ||
      descriptor.enumerable !== true ||
      descriptor.configurable !== true
    )
      return undefined;
    const value: unknown = descriptor.value;
    if (typeof value !== "number") numbers = false;
    else if (!isSmi(value)) smis = false;
  }
  return numbers && !smis ? "doubles" : "elements";
}

function writeArray(s: SerializerState, array: unknown[]): void {
  const w = s.writer;
  const length = array.length;
  const packed = packedElements(array);
  if (packed === undefined) {
    writeByte(w, TAG.beginSparseArray);
    writeVarint(w, length);
    const written = writeProperties(s, array, Object.keys(array));
    writeByte(w, TAG.endSparseArray);
    writeVarint(w, written);
    return writeVarint(w, length);
  }
  writeByte(w, TAG.beginDenseArray);
  writeVarint(w, length);
  for (let i = 0; i < length; i++) {
    if (packed === "doubles") {
      writeByte(w, TAG.double);
      writeDouble(w, array[i] as number);
    } else writeValue(s, array[i]);
  }
  const written = writeProperties(
    s,
    array,
    Object.keys(array).filter((key) => arrayIndex(key) === undefined)
  );
  writeByte(w, TAG.endDenseArray);
  writeVarint(w, written);
  writeVarint(w, length);
}

function writeArrayBuffer(s: SerializerState, buffer: ArrayBuffer): void {
  const w = s.writer;
  const transfer = s.transfers.get(buffer);
  if (transfer !== undefined) {
    writeByte(w, TAG.arrayBufferTransfer);
    return writeVarint(w, transfer);
  }
  if (buffer.detached) throw cloneError(s, "An ArrayBuffer is detached and could not be cloned.");
  if (buffer.resizable) {
    writeByte(w, TAG.resizableArrayBuffer);
    writeVarint(w, buffer.byteLength);
    writeVarint(w, buffer.maxByteLength);
  } else {
    writeByte(w, TAG.arrayBuffer);
    writeVarint(w, buffer.byteLength);
  }
  writeBytes(w, new Uint8Array(buffer));
}

function writeSharedArrayBuffer(s: SerializerState, buffer: SharedArrayBuffer): void {
  const hook = Reflect.get(s.self, "_getSharedArrayBufferId") as unknown;
  // Without the hook, V8's default delegate throws a plain Error rather than `_getDataCloneError`'s.
  if (typeof hook !== "function") throw new Error(`${describe(buffer)} could not be cloned.`);
  const id = Number(Reflect.apply(hook, s.self, [buffer])) >>> 0;
  writeByte(s.writer, TAG.sharedArrayBuffer);
  writeVarint(s.writer, id);
}

function writeView(s: SerializerState, view: ArrayBufferView): void {
  const w = s.writer;
  if (s.hostViews) {
    const hook = Reflect.get(s.self, "_writeHostObject") as unknown;
    if (typeof hook !== "function") throw new Error(`${describe(view)} could not be cloned.`);
    writeByte(w, TAG.hostObject);
    Reflect.apply(hook, s.self, [view]);
    return;
  }
  const name = (Reflect.apply(intrinsic.typedArrayName, view, []) as string | undefined) ?? "DataView";
  const buffer = view.buffer;
  const resizable = buffer instanceof ArrayBuffer ? buffer.resizable : buffer.growable;
  // JS cannot tell a length-tracking view from one whose explicit length reaches the end of the buffer.
  const tracking = resizable && view.byteOffset + view.byteLength === buffer.byteLength;
  writeByte(w, TAG.arrayBufferView);
  writeByte(w, VIEW_TAGS.get(name) ?? TAG.padding);
  writeVarint(w, view.byteOffset);
  writeVarint(w, tracking ? 0 : view.byteLength);
  writeVarint(
    w,
    (tracking ? VIEW_FLAG.lengthTracking : 0) |
      (resizable && buffer instanceof ArrayBuffer ? VIEW_FLAG.backedByResizable : 0)
  );
}

function writeError(s: SerializerState, error: Error): void {
  const w = s.writer;
  writeByte(w, TAG.error);
  const name = String(error.name);
  const prototype = ERROR_PROTOTYPES.find(([, ctor]) => ctor.name === name);
  if (prototype !== undefined) writeVarint(w, prototype[0]);
  const message = Object.getOwnPropertyDescriptor(error, "message");
  if (message !== undefined && "value" in message) {
    writeVarint(w, ERROR_TAG.message);
    writeString(w, String(message.value));
  }
  const stack: unknown = error.stack;
  if (typeof stack === "string") {
    writeVarint(w, ERROR_TAG.stack);
    writeString(w, stack);
  }
  const cause = Object.getOwnPropertyDescriptor(error, "cause");
  if (cause !== undefined && "value" in cause) {
    writeVarint(w, ERROR_TAG.cause);
    writeValue(s, cause.value);
  }
  writeVarint(w, ERROR_TAG.end);
}

function writeCollection(s: SerializerState, begin: number, end: number, items: readonly unknown[]): void {
  writeByte(s.writer, begin);
  for (const item of items) writeValue(s, item);
  writeByte(s.writer, end);
  writeVarint(s.writer, items.length);
}

const WRITERS: { readonly [K in Kind]: (s: SerializerState, value: object) => void } = {
  object: (s, value) => {
    writeByte(s.writer, TAG.beginObject);
    const written = writeProperties(s, value, Object.keys(value));
    writeByte(s.writer, TAG.endObject);
    writeVarint(s.writer, written);
  },
  array: (s, value) => writeArray(s, value as unknown[]),
  view: (s, value) => writeView(s, value as ArrayBufferView),
  arrayBuffer: (s, value) => writeArrayBuffer(s, value as ArrayBuffer),
  sharedArrayBuffer: (s, value) => writeSharedArrayBuffer(s, value as SharedArrayBuffer),
  date: (s, value) => {
    writeByte(s.writer, TAG.date);
    writeDouble(s.writer, Reflect.apply(intrinsic.dateTime, value, []) as number);
  },
  regExp: (s, value) => {
    writeByte(s.writer, TAG.regExp);
    writeString(s.writer, Reflect.apply(intrinsic.regExpSource, value, []) as string);
    writeVarint(
      s.writer,
      REGEXP_FLAGS.reduce((bits, [, bit, get]) => (Reflect.apply(get, value, []) === true ? bits | bit : bits), 0)
    );
  },
  map: (s, value) =>
    writeCollection(
      s,
      TAG.beginMap,
      TAG.endMap,
      [...(Reflect.apply(intrinsic.mapEntries, value, []) as Iterable<[unknown, unknown]>)].flat(1)
    ),
  set: (s, value) =>
    writeCollection(s, TAG.beginSet, TAG.endSet, [
      ...(Reflect.apply(intrinsic.setValues, value, []) as Iterable<unknown>)
    ]),
  error: (s, value) => writeError(s, value as Error),
  numberObject: (s, value) => {
    writeByte(s.writer, TAG.numberObject);
    writeDouble(s.writer, Reflect.apply(intrinsic.numberValue, value, []) as number);
  },
  booleanObject: (s, value) =>
    writeByte(s.writer, Reflect.apply(intrinsic.booleanValue, value, []) === true ? TAG.trueObject : TAG.falseObject),
  stringObject: (s, value) => {
    writeByte(s.writer, TAG.stringObject);
    writeString(s.writer, Reflect.apply(intrinsic.stringValue, value, []) as string);
  },
  bigintObject: (s, value) => {
    writeByte(s.writer, TAG.bigintObject);
    writeBigIntBody(s.writer, Reflect.apply(intrinsic.bigintValue, value, []) as bigint);
  },
  uncloneable: (s, value) => {
    throw cloneError(s, `${describe(value)} could not be cloned.`);
  }
};

// ---- Reading ----

/** Malformed or truncated input; the public methods turn it into the error V8 throws. */
class Malformed {}

type ReaderState = {
  readonly self: object;
  readonly bytes: Uint8Array;
  pos: number;
  version: number;
  readonly objects: Map<number, object>;
  nextId: number;
  readonly transfers: Map<number, ArrayBuffer | SharedArrayBuffer>;
};

function readByte(r: ReaderState): number {
  const value = r.bytes[r.pos];
  if (value === undefined) throw new Malformed();
  r.pos += 1;
  return value;
}

function readVarint(r: ReaderState): number {
  let value = 0;
  for (let shift = 0; ; shift += 7) {
    const next = readByte(r);
    if (shift < 32) value = (value | ((next & 0x7f) << shift)) >>> 0;
    if (next < 0x80) return value;
  }
}

function readVarint64(r: ReaderState): bigint {
  let value = 0n;
  for (let shift = 0n; ; shift += 7n) {
    const next = readByte(r);
    value |= BigInt(next & 0x7f) << shift;
    if (next < 0x80) return BigInt.asUintN(64, value);
  }
}

function readBytes(r: ReaderState, length: number): Uint8Array {
  if (length > r.bytes.length - r.pos) throw new Malformed();
  const bytes = r.bytes.subarray(r.pos, r.pos + length);
  r.pos += length;
  return bytes;
}

function readDouble(r: ReaderState): number {
  const bytes = readBytes(r, 8);
  return new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
}

function readTag(r: ReaderState): number {
  let tag: number;
  do tag = readByte(r);
  while (tag === TAG.padding);
  return tag;
}

function peekTag(r: ReaderState): number | undefined {
  for (let at = r.pos; at < r.bytes.length; at++) if (r.bytes[at] !== TAG.padding) return r.bytes[at];
  return undefined;
}

function remember<T extends object>(r: ReaderState, object: T): T {
  r.objects.set(r.nextId++, object);
  return object;
}

const fromCodes = (codes: ArrayLike<number>): string => {
  let text = "";
  for (let at = 0; at < codes.length; at += 0x2000)
    text += String.fromCharCode(...Array.prototype.slice.call(codes, at, at + 0x2000));
  return text;
};

const STRING_READERS: ReadonlyMap<number, (r: ReaderState) => string> = new Map([
  [TAG.oneByteString, (r: ReaderState) => fromCodes(readBytes(r, readVarint(r)))],
  [
    TAG.twoByteString,
    (r: ReaderState) => {
      const bytes = readBytes(r, readVarint(r));
      if (bytes.length % 2 !== 0) throw new Malformed();
      const units = new Uint16Array(bytes.length / 2);
      for (let i = 0; i < units.length; i++) units[i] = (bytes[2 * i] as number) | ((bytes[2 * i + 1] as number) << 8);
      return fromCodes(units);
    }
  ],
  [TAG.utf8String, (r: ReaderState) => new TextDecoder().decode(readBytes(r, readVarint(r)))]
]);

function readString(r: ReaderState): string {
  const read = STRING_READERS.get(readTag(r));
  if (read === undefined) throw new Malformed();
  return read(r);
}

function readBigIntBody(r: ReaderState): bigint {
  const bitfield = readVarint(r);
  const bytes = readBytes(r, bitfield >>> 1);
  let magnitude = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) magnitude = (magnitude << 8n) | BigInt(bytes[i] as number);
  return bitfield & 1 ? -magnitude : magnitude;
}

function defineData(target: object, key: PropertyKey, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** Reads key, value pairs up to `end`, then checks the property count written after it. */
function readProperties(r: ReaderState, target: object, end: number): void {
  let count = 0;
  while (peekTag(r) !== end) {
    const key = readValue(r);
    if (typeof key !== "string" && typeof key !== "number") throw new Malformed();
    defineData(target, key, readValue(r));
    count += 1;
  }
  readTag(r);
  if (readVarint(r) !== count) throw new Malformed();
}

function readArray(r: ReaderState, dense: boolean): unknown[] {
  const length = readVarint(r);
  // A dense array spends at least a byte per element; a sparse one can be long and nearly empty.
  if (dense && length > r.bytes.length - r.pos) throw new Malformed();
  const array = remember(r, new Array<unknown>(length));
  if (dense) {
    for (let i = 0; i < length; i++) {
      if (peekTag(r) === TAG.theHole) readTag(r);
      else defineData(array, i, readValue(r));
    }
  }
  readProperties(r, array, dense ? TAG.endDenseArray : TAG.endSparseArray);
  if (readVarint(r) !== length) throw new Malformed();
  return array;
}

function readCollection(r: ReaderState, end: number, add: (value: unknown) => void): void {
  let count = 0;
  while (peekTag(r) !== end) {
    add(readValue(r));
    count += 1;
  }
  readTag(r);
  if (readVarint(r) !== count) throw new Malformed();
}

function readView(r: ReaderState, buffer: ArrayBuffer | SharedArrayBuffer): ArrayBufferView {
  const name = VIEW_NAMES.get(readByte(r));
  const byteOffset = readVarint(r);
  const byteLength = readVarint(r);
  const flags = r.version >= 14 ? readVarint(r) : 0;
  const ctor =
    name === undefined
      ? undefined
      : (Reflect.get(globalThis, name) as (ViewConstructor & { BYTES_PER_ELEMENT?: number }) | undefined);
  if (ctor === undefined || byteOffset + byteLength > buffer.byteLength) throw new Malformed();
  const size = ctor.BYTES_PER_ELEMENT ?? 1;
  if (byteOffset % size !== 0 || byteLength % size !== 0) throw new Malformed();
  const view =
    flags & VIEW_FLAG.lengthTracking ? new ctor(buffer, byteOffset) : new ctor(buffer, byteOffset, byteLength / size);
  return remember(r, view);
}

function readError(r: ReaderState): Error {
  const id = r.nextId++;
  let Ctor: ErrorConstructor = Error;
  let message: string | undefined;
  let stack: string | undefined;
  let cause: { value: unknown } | undefined;
  for (let tag = readVarint(r); tag !== ERROR_TAG.end; tag = readVarint(r)) {
    const prototype = ERROR_PROTOTYPES.find(([code]) => code === tag);
    if (prototype !== undefined) Ctor = prototype[1];
    else if (tag === ERROR_TAG.message) message = readString(r);
    else if (tag === ERROR_TAG.stack) stack = readString(r);
    else if (tag === ERROR_TAG.cause) cause = { value: readValue(r) };
    else throw new Malformed();
  }
  const error = cause === undefined ? new Ctor(message) : new Ctor(message, { cause: cause.value });
  Object.defineProperty(error, "stack", { value: stack, writable: true, enumerable: false, configurable: true });
  r.objects.set(id, error);
  return error;
}

function readHostObject(r: ReaderState): object {
  const id = r.nextId++;
  const hook = Reflect.get(r.self, "_readHostObject") as unknown;
  if (typeof hook !== "function") throw new Malformed();
  const object: unknown = Reflect.apply(hook, r.self, []);
  if ((typeof object !== "object" && typeof object !== "function") || object === null)
    throw new TypeError("readHostObject must return an object");
  r.objects.set(id, object);
  return object;
}

function readTransferred(r: ReaderState): ArrayBuffer | SharedArrayBuffer {
  const buffer = r.transfers.get(readVarint(r));
  if (buffer === undefined) throw new Malformed();
  return remember(r, buffer);
}

const READERS: ReadonlyMap<number, (r: ReaderState) => unknown> = new Map<number, (r: ReaderState) => unknown>([
  ...STRING_READERS,
  [TAG.undefined, () => undefined],
  [TAG.null, () => null],
  [TAG.true, () => true],
  [TAG.false, () => false],
  [
    TAG.int32,
    (r) => {
      const zigzag = readVarint(r);
      return (zigzag >>> 1) ^ -(zigzag & 1);
    }
  ],
  [TAG.uint32, readVarint],
  [TAG.double, readDouble],
  [TAG.bigint, readBigIntBody],
  [
    TAG.verifyObjectCount,
    (r) => {
      readVarint(r);
      return readValue(r);
    }
  ],
  [
    TAG.objectReference,
    (r) => {
      const object = r.objects.get(readVarint(r));
      if (object === undefined) throw new Malformed();
      return object;
    }
  ],
  [
    TAG.beginObject,
    (r) => {
      const object = remember(r, {});
      readProperties(r, object, TAG.endObject);
      return object;
    }
  ],
  [TAG.beginDenseArray, (r) => readArray(r, true)],
  [TAG.beginSparseArray, (r) => readArray(r, false)],
  [TAG.date, (r) => remember(r, new Date(readDouble(r)))],
  [TAG.trueObject, (r) => remember(r, Object(true) as object)],
  [TAG.falseObject, (r) => remember(r, Object(false) as object)],
  [TAG.numberObject, (r) => remember(r, Object(readDouble(r)) as object)],
  [TAG.bigintObject, (r) => remember(r, Object(readBigIntBody(r)) as object)],
  [TAG.stringObject, (r) => remember(r, Object(readString(r)) as object)],
  [
    TAG.regExp,
    (r) => {
      const source = readString(r);
      const bits = readVarint(r);
      const flags = REGEXP_FLAGS.filter(([, bit]) => bits & bit)
        .map(([flag]) => flag)
        .join("");
      try {
        return remember(r, new RegExp(source, flags));
      } catch {
        throw new Malformed();
      }
    }
  ],
  [
    TAG.beginMap,
    (r) => {
      const map = remember(r, new Map<unknown, unknown>());
      let key: { value: unknown } | undefined;
      readCollection(r, TAG.endMap, (value) => {
        if (key === undefined) key = { value };
        else {
          Reflect.apply(intrinsic.mapSet, map, [key.value, value]);
          key = undefined;
        }
      });
      return map;
    }
  ],
  [
    TAG.beginSet,
    (r) => {
      const set = remember(r, new Set<unknown>());
      readCollection(r, TAG.endSet, (value) => Reflect.apply(intrinsic.setAdd, set, [value]));
      return set;
    }
  ],
  [
    TAG.arrayBuffer,
    (r) => {
      const bytes = readBytes(r, readVarint(r));
      const buffer = new ArrayBuffer(bytes.length);
      new Uint8Array(buffer).set(bytes);
      return remember(r, buffer);
    }
  ],
  [
    TAG.resizableArrayBuffer,
    (r) => {
      const byteLength = readVarint(r);
      const maxByteLength = readVarint(r);
      if (byteLength > maxByteLength) throw new Malformed();
      const buffer = new ArrayBuffer(byteLength, { maxByteLength });
      new Uint8Array(buffer).set(readBytes(r, byteLength));
      return remember(r, buffer);
    }
  ],
  // A SharedArrayBuffer id (`u`) needs a delegate Node's deserializer lacks, so it is malformed here too.
  [TAG.arrayBufferTransfer, readTransferred],
  [TAG.hostObject, readHostObject],
  [TAG.error, readError]
]);

function readValue(r: ReaderState): unknown {
  const read = READERS.get(readTag(r));
  if (read === undefined) throw new Malformed();
  const value = read(r);
  // An ArrayBufferView follows its buffer and consumes it, whichever way the buffer was written.
  if ((value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) && peekTag(r) === TAG.arrayBufferView) {
    readTag(r);
    return readView(r, value);
  }
  return value;
}

function orFail<T>(read: () => T, message: string): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof Malformed) throw new Error(message);
    throw error;
  }
}

const isArrayBuffer = branded(intrinsic.arrayBufferByteLength);
const isSharedArrayBuffer = branded(intrinsic.sharedArrayBufferByteLength);

export function serdesBinding(requireBuiltin: (id: string) => unknown): BindingObject {
  class Serializer {
    readonly #s: SerializerState = {
      self: this,
      writer: newWriter(),
      ids: new Map(),
      transfers: new Map(),
      hostViews: false
    };

    writeHeader(): void {
      writeByte(this.#s.writer, TAG.version);
      writeVarint(this.#s.writer, VERSION);
    }

    writeValue(value: unknown): boolean {
      writeValue(this.#s, value);
      return true;
    }

    releaseBuffer(): Uint8Array {
      const { bytes, length } = this.#s.writer;
      this.#s.writer = newWriter();
      const { Buffer } = requireBuiltin("buffer") as { Buffer: { from(buffer: ArrayBuffer): Uint8Array } };
      return Buffer.from(bytes.slice(0, length).buffer);
    }

    transferArrayBuffer(id: unknown, arrayBuffer: unknown): void {
      const transferId = Number(id) >>> 0;
      if (typeof arrayBuffer !== "object" || arrayBuffer === null || !isArrayBuffer(arrayBuffer))
        throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "arrayBuffer must be an ArrayBuffer");
      this.#s.transfers.set(arrayBuffer as ArrayBuffer, transferId);
    }

    writeUint32(value: unknown): void {
      writeVarint(this.#s.writer, Number(value) >>> 0);
    }

    writeUint64(hi: unknown, lo: unknown): void {
      writeVarint64(this.#s.writer, (BigInt(Number(hi) >>> 0) << 32n) | BigInt(Number(lo) >>> 0));
    }

    writeDouble(value: unknown): void {
      writeDouble(this.#s.writer, Number(value));
    }

    writeRawBytes(source: unknown): void {
      if (!ArrayBuffer.isView(source))
        throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "source must be a TypedArray or a DataView");
      writeBytes(this.#s.writer, new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
    }

    _setTreatArrayBufferViewsAsHostObjects(value: unknown): void {
      this.#s.hostViews = Boolean(value);
    }
  }

  class Deserializer {
    buffer: ArrayBufferView;
    readonly #r: ReaderState;

    constructor(buffer: unknown) {
      if (!ArrayBuffer.isView(buffer))
        throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "buffer must be a TypedArray or a DataView");
      this.buffer = buffer;
      this.#r = {
        self: this,
        bytes: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
        pos: 0,
        version: 0,
        objects: new Map(),
        nextId: 0,
        transfers: new Map()
      };
    }

    readHeader(): boolean {
      const r = this.#r;
      if (r.bytes[r.pos] === TAG.version) {
        r.pos += 1;
        r.version = orFail(() => readVarint(r), UNABLE);
      }
      if (r.version < MIN_VERSION || r.version > VERSION) throw new Error(UNSUPPORTED_VERSION);
      return true;
    }

    readValue(): unknown {
      return orFail(() => readValue(this.#r), UNABLE);
    }

    getWireFormatVersion(): number {
      return this.#r.version;
    }

    transferArrayBuffer(id: unknown, arrayBuffer: unknown): void {
      const transferId = Number(id) >>> 0;
      if (
        typeof arrayBuffer !== "object" ||
        arrayBuffer === null ||
        !(isArrayBuffer(arrayBuffer) || isSharedArrayBuffer(arrayBuffer))
      )
        throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "arrayBuffer must be an ArrayBuffer or SharedArrayBuffer");
      this.#r.transfers.set(transferId, arrayBuffer as ArrayBuffer | SharedArrayBuffer);
    }

    readUint32(): number {
      return orFail(() => readVarint(this.#r), "ReadUint32() failed");
    }

    readUint64(): [number, number] {
      const value = orFail(() => readVarint64(this.#r), "ReadUint64() failed");
      return [Number(value >> 32n), Number(value & 0xffff_ffffn)];
    }

    readDouble(): number {
      return orFail(() => readDouble(this.#r), "ReadDouble() failed");
    }

    _readRawBytes(length: unknown): number {
      const r = this.#r;
      const count = Math.trunc(Number(length));
      if (!(count >= 0) || count > r.bytes.length - r.pos) throw new Error("ReadRawBytes() failed");
      const offset = r.pos;
      r.pos += count;
      return offset;
    }
  }

  return { Serializer, Deserializer };
}

/** node_ipc_serdes.cc's host object tags and view type indices (lib/v8.js's arrayBufferViewTypeToIndex). */
const IPC_VIEW_TAG = 0;
const IPC_NOT_VIEW_TAG = 1;
const IPC_BUFFER_INDEX = 10;
const IPC_VIEW_TYPES: readonly (readonly [string, number])[] = [
  ["Int8Array", 0],
  ["Uint8Array", 1],
  ["Uint8ClampedArray", 2],
  ["Int16Array", 3],
  ["Uint16Array", 4],
  ["Int32Array", 5],
  ["Uint32Array", 6],
  ["Float32Array", 7],
  ["Float64Array", 8],
  ["BigInt64Array", 11],
  ["BigUint64Array", 12],
  ["Float16Array", 13]
];
const IPC_VIEW_INDEX = new Map(IPC_VIEW_TYPES);
const IPC_VIEW_NAME = new Map(IPC_VIEW_TYPES.map(([name, index]) => [index, name]));

type SerdesClasses = {
  readonly Serializer: new () => Record<string, (...args: unknown[]) => unknown>;
  readonly Deserializer: new (
    buffer: ArrayBufferView
  ) => Record<string, (...args: unknown[]) => unknown> & { buffer: ArrayBufferView };
};

/**
 * internalBinding('ipc_serdes'), new in Node 26: src/node_ipc_serdes.cc, child_process's 'advanced'
 * IPC codec that lib/internal/child_process/serialization.js held in Node 24. A message is a 4-byte
 * big-endian payload length, then a V8 ValueSerializer payload in which every ArrayBufferView is a
 * host object: tag 0, the view's type index (10 for a Node Buffer, recognized as `constructor ===
 * Buffer` against the Buffer the caller passes), its byte length, and its bytes.
 */
export function ipcSerdesBinding(serdes: BindingObject, requireBuiltin: (id: string) => unknown): BindingObject {
  const { Serializer, Deserializer } = serdes as unknown as SerdesClasses;
  const invalidState = (message: string): Error => codedError(Error, "ERR_INVALID_STATE", message);

  return {
    serialize(value: unknown, bufferConstructor: unknown): Uint8Array {
      const serializer = new Serializer();
      // IPCSerializerDelegate::ThrowDataCloneError throws a plain Error.
      serializer["_getDataCloneError"] = (message: unknown) => new Error(String(message));
      serializer["_writeHostObject"] = (object: unknown) => {
        if (ArrayBuffer.isView(object)) {
          serializer["writeUint32"]!(IPC_VIEW_TAG);
          let index: number | undefined = IPC_BUFFER_INDEX;
          if ((object as { constructor?: unknown }).constructor !== bufferConstructor) {
            const tag = Object.prototype.toString.call(object).slice(8, -1);
            index = object instanceof DataView || tag === "DataView" ? 9 : IPC_VIEW_INDEX.get(tag);
            if (index === undefined) throw invalidState("Unserializable host object");
          }
          serializer["writeUint32"]!(index);
          serializer["writeUint32"]!(object.byteLength);
          serializer["writeRawBytes"]!(object);
          return;
        }
        // A shallow copy of the object's own enumerable properties, as `{ ...object }` made it.
        serializer["writeUint32"]!(IPC_NOT_VIEW_TAG);
        serializer["writeValue"]!({ ...(object as object) });
      };
      serializer["_setTreatArrayBufferViewsAsHostObjects"]!(true);
      serializer["writeRawBytes"]!(new Uint8Array(4));
      serializer["writeHeader"]!();
      serializer["writeValue"]!(value);
      const out = serializer["releaseBuffer"]!() as Uint8Array;
      new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(0, out.byteLength - 4);
      return out;
    },
    deserialize(view: unknown): unknown {
      if (!ArrayBuffer.isView(view)) throw new TypeError("ipc_serdes: deserialize(view) needs an ArrayBufferView");
      const deserializer = new Deserializer(view);
      deserializer["_readHostObject"] = () => {
        const tag = deserializer["readUint32"]!() as number;
        if (tag === IPC_NOT_VIEW_TAG) {
          const value = deserializer["readValue"]!();
          if ((typeof value !== "object" && typeof value !== "function") || value === null)
            throw invalidState("Host object must be an object");
          return value;
        }
        if (tag !== IPC_VIEW_TAG) throw invalidState("Invalid host object tag");
        const index = deserializer["readUint32"]!() as number;
        const byteLength = deserializer["readUint32"]!() as number;
        const at = view.byteOffset + (deserializer["_readRawBytes"]!(byteLength) as number);
        const name = IPC_VIEW_NAME.get(index);
        const Ctor =
          index === IPC_BUFFER_INDEX
            ? (
                requireBuiltin("internal/buffer") as {
                  FastBuffer: new (buffer: ArrayBufferLike, offset: number, length: number) => ArrayBufferView;
                }
              ).FastBuffer
            : index === 9
              ? DataView
              : name === undefined
                ? undefined
                : (Reflect.get(globalThis, name) as
                    | ((new (buffer: ArrayBufferLike, offset: number, length: number) => ArrayBufferView) & {
                        BYTES_PER_ELEMENT: number;
                      })
                    | undefined);
        if (Ctor === undefined) throw invalidState("Invalid host object type index");
        const perElement = (Ctor as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
        // The payload's own bytes when aligned for the type, else an aligned copy in a fresh ArrayBuffer.
        if (at % perElement === 0) return new Ctor(view.buffer, at, byteLength / perElement);
        const copy = new ArrayBuffer(byteLength);
        new Uint8Array(copy).set(new Uint8Array(view.buffer, at, byteLength));
        return new Ctor(copy, 0, byteLength / perElement);
      };
      deserializer["readHeader"]!();
      return deserializer["readValue"]!();
    }
  };
}
