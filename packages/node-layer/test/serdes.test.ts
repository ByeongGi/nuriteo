// internalBinding('serdes') against host V8, without the kernel. lib/v8.js's DefaultSerializer and
// DefaultDeserializer are cut from the vendored source and run over the binding, so `serialize` here
// is the guest's own code; host Node's v8 module is the oracle for every byte.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import fs from "node:fs";
import { createRequire } from "node:module";
import { inspect } from "node:util";
import v8 from "node:v8";

import { serdesBinding } from "../src/bindings/serdes.ts";

type SerializerLike = {
  writeHeader(): void;
  writeValue(value: unknown): boolean;
  releaseBuffer(): Buffer;
  transferArrayBuffer(id: number, buffer: ArrayBuffer): void;
  writeUint32(value: number): void;
  writeUint64(hi: number, lo: number): void;
  writeDouble(value: number): void;
  writeRawBytes(bytes: ArrayBufferView): void;
};
type DeserializerLike = {
  readHeader(): boolean;
  readValue(): unknown;
  getWireFormatVersion(): number;
  transferArrayBuffer(id: number, buffer: ArrayBuffer | SharedArrayBuffer): void;
  readUint32(): number;
  readUint64(): [number, number];
  readDouble(): number;
  readRawBytes(length: number): Buffer;
};
type Serdes = { Serializer: new () => SerializerLike; Deserializer: new (buffer: ArrayBufferView) => DeserializerLike };

const require = createRequire(import.meta.url);
const binding = serdesBinding((id) => require(`node:${id}`)) as unknown as Serdes;

const libSource = fs.readFileSync(new URL("../third_party/node/lib/v8.js", import.meta.url), "utf8");
const section = libSource.slice(libSource.indexOf("/* V8 serialization API */"), libSource.indexOf("class GCProfiler"));
assert.ok(
  section.includes("class DefaultSerializer") && section.includes("function deserialize"),
  "lib/v8.js still has the serialization section"
);
/** lib's FastBuffer is a Buffer; `new` on a function that returns an object yields that object. */
function FastBuffer(buffer: ArrayBuffer, byteOffset: number, length: number): Buffer {
  return Buffer.from(buffer, byteOffset, length);
}
const lib = new Function(
  "Serializer",
  "Deserializer",
  "Buffer",
  "FastBuffer",
  "inspect",
  "ObjectPrototypeToString",
  "ArrayBufferIsView",
  `${section}\nreturn { serialize, deserialize };`
)(
  binding.Serializer,
  binding.Deserializer,
  Buffer,
  FastBuffer,
  inspect,
  (value: unknown) => Object.prototype.toString.call(value),
  ArrayBuffer.isView
) as {
  serialize(value: unknown): Buffer;
  deserialize(bytes: ArrayBufferView): unknown;
};

/** The two ways Node drives the serializer: v8.serialize (views as host objects) and a bare `new v8.Serializer()`. */
const MODES = {
  default: {
    layer: { write: lib.serialize, read: lib.deserialize },
    host: { write: v8.serialize, read: v8.deserialize }
  },
  plain: {
    layer: {
      write: (value: unknown) => plainWrite(new binding.Serializer(), value),
      read: (bytes: Buffer) => plainRead(new binding.Deserializer(bytes))
    },
    host: {
      write: (value: unknown) => plainWrite(new v8.Serializer(), value),
      read: (bytes: Buffer) => plainRead(new v8.Deserializer(bytes))
    }
  }
} as const;
type Mode = keyof typeof MODES;

function plainWrite(serializer: SerializerLike, value: unknown): Buffer {
  serializer.writeHeader();
  serializer.writeValue(value);
  return serializer.releaseBuffer();
}

function plainRead(deserializer: DeserializerLike): unknown {
  deserializer.readHeader();
  return deserializer.readValue();
}

type Case = {
  readonly name: string;
  readonly value: unknown;
  /** Why the layer's bytes knowingly differ from V8's, and in which modes; the round trips must still hold. */
  readonly known?: Known;
};
type Known = { readonly why: string; readonly modes: readonly Mode[] };

const everyMode = (why: string): Known => ({ why, modes: ["default", "plain"] });

const withStack = <E extends Error>(error: E, stack = `${error.name}: stack`): E => {
  error.stack = stack;
  return error;
};
const Float16 = Reflect.get(globalThis, "Float16Array") as new (values: number[]) => ArrayBufferView;
const resizable = (bytes: number[], max: number): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.length, { maxByteLength: max });
  new Uint8Array(buffer).set(bytes);
  return buffer;
};
const shared = { tag: "shared" };
const cycle: Record<string, unknown> = { name: "self" };
cycle["self"] = cycle;
const twoViewsBuffer = new ArrayBuffer(8);
const accessor = { plain: 1 };
Object.defineProperty(accessor, "computed", { get: () => "got", enumerable: true });
Object.defineProperty(accessor, "hidden", { value: 2, enumerable: false });
Object.defineProperty(accessor, Symbol("skipped"), { value: 3, enumerable: true });
const holeyFilled: number[] = [];
holeyFilled[1] = 1;
holeyFilled[0] = 0;
const doublesNowIntegers = [1.5, 2];
doublesNowIntegers[0] = 1;
const accessorElement = [1, 2];
Object.defineProperty(accessorElement, 0, { get: () => 9, enumerable: true });
const bigSparse: number[] = [];
bigSparse[1000] = 1;

const CASES: readonly Case[] = [
  { name: "undefined", value: undefined },
  { name: "null", value: null },
  { name: "true", value: true },
  { name: "false", value: false },
  { name: "zero", value: 0 },
  { name: "small int", value: 42 },
  { name: "negative int", value: -1 },
  { name: "int32 max", value: 2 ** 31 - 1 },
  { name: "int32 min", value: -(2 ** 31) },
  { name: "just over int32", value: 2 ** 31 },
  { name: "just under int32", value: -(2 ** 31) - 1 },
  { name: "fraction", value: 0.5 },
  { name: "negative zero", value: -0 },
  { name: "NaN", value: NaN },
  { name: "Infinity", value: Infinity },
  { name: "-Infinity", value: -Infinity },
  { name: "max safe integer", value: Number.MAX_SAFE_INTEGER },
  { name: "smallest denormal", value: 5e-324 },
  {
    name: "integer held as a heap number",
    value: [0.5][0]! * 4,
    known: everyMode("V8 keeps 2 from 0.5 * 4 as a heap number (N); JS cannot see that, so the layer writes a Smi (I)")
  },
  { name: "bigint 0", value: 0n },
  { name: "bigint 1", value: 1n },
  { name: "bigint -1", value: -1n },
  { name: "bigint 2^64", value: 2n ** 64n },
  { name: "bigint -(2^64)-1", value: -(2n ** 64n) - 1n },
  { name: "bigint 2^63", value: 2n ** 63n },
  { name: "bigint large", value: 123456789012345678901234567890123456789n },
  { name: "empty string", value: "" },
  { name: "ascii string", value: "hello" },
  { name: "latin-1 string", value: "é ÿ\u0080" },
  { name: "two-byte string", value: "aሴ" },
  { name: "astral string", value: "emoji 😀" },
  { name: "nul in string", value: "a\0b" },
  { name: "long one-byte string", value: "x".repeat(300) },
  { name: "long two-byte string at odd offset", value: "ሴ".repeat(70) },
  { name: "two-byte after one byte (padding)", value: ["x", "aሴ"] },
  { name: "two-byte after two bytes (no padding)", value: ["xy", "aሴ"] },
  { name: "two-byte property value (padding)", value: { kk: "aሴ" } },
  {
    name: "Latin-1 text in a two-byte string",
    value: "ሴabcdefghijklmnop".slice(1),
    known: everyMode(
      "a slice of a two-byte string stays two-byte (c) in V8; JS sees only its characters, so the layer writes one-byte"
    )
  },
  { name: "empty object", value: {} },
  { name: "object", value: { a: 1, b: "two", c: null, d: undefined, e: true } },
  { name: "integer-like keys first", value: { b: 1, 2: "two", a: 2, 1: "one" } },
  {
    name: "edge keys",
    value: {
      4294967294: "max index",
      4294967295: "not an index",
      2147483648: "heap number key",
      "-1": "neg",
      "01": "lead zero"
    }
  },
  { name: "null prototype object", value: Object.assign(Object.create(null) as object, { x: 1 }) },
  { name: "own __proto__ key", value: JSON.parse('{"__proto__": 1, "a": 2}') as unknown },
  { name: "getter invoked, hidden and symbol keys skipped", value: accessor },
  {
    name: "class instance as plain object",
    value: new (class Point {
      x = 1;
      y = 2;
    })()
  },
  { name: "nested objects", value: { a: { b: { c: [1, { d: "e" }] } } } },
  { name: "empty array", value: [] },
  { name: "smi array", value: [1, 2, 3] },
  { name: "double array", value: [1, 2.5] },
  { name: "mixed array", value: [1, "a", 2.5, null] },
  { name: "array with -0", value: [0, -0] },
  { name: "array with NaN", value: [1, NaN] },
  { name: "array of undefined", value: [undefined, null] },
  { name: "holey array", value: [1, , 3] },
  { name: "new Array(5)", value: new Array(5) },
  { name: "large sparse array", value: bigSparse },
  { name: "dense array with extra props", value: Object.assign([1, 2], { x: 1, y: "z" }) },
  { name: "sparse array with extra props", value: Object.assign([1, , 3], { x: "y" }) },
  { name: "frozen array", value: Object.freeze([1, 2]) },
  { name: "accessor element", value: accessorElement },
  { name: "nested arrays", value: [[1], [2, [3]]] },
  {
    name: "holey array filled in later",
    value: holeyFilled,
    known: everyMode(
      "V8 keeps HOLEY elements once a hole existed and writes the array sparse (a); the filled array looks packed to JS"
    )
  },
  {
    name: "double array now holding integers",
    value: doublesNowIntegers,
    known: everyMode("V8 keeps PACKED_DOUBLE elements and writes every element as N; JS sees only integers")
  },
  { name: "date", value: new Date(0) },
  { name: "recent date", value: new Date(1_765_400_000_123) },
  { name: "invalid date", value: new Date(NaN) },
  { name: "regexp", value: /a+b/ },
  { name: "regexp with every flag", value: /a\/b/dgimsuy },
  { name: "regexp v flag", value: /[\p{L}--a]/v },
  { name: "empty regexp", value: new RegExp("") },
  { name: "empty map", value: new Map() },
  {
    name: "map",
    value: new Map<unknown, unknown>([
      [1, "one"],
      ["two", 2],
      [{ k: 1 }, [3]]
    ])
  },
  { name: "map subclass", value: new (class Registry extends Map<string, number> {})([["a", 1]]) },
  { name: "set", value: new Set([1, "a", { b: 2 }]) },
  { name: "boxed true", value: Object(true) as object },
  { name: "boxed false", value: Object(false) as object },
  { name: "boxed number", value: Object(1.5) as object },
  { name: "boxed -0", value: Object(-0) as object },
  { name: "boxed string", value: Object("str") as object },
  { name: "boxed two-byte string", value: Object("aሴ") as object },
  { name: "boxed bigint", value: Object(10n) as object },
  { name: "empty ArrayBuffer", value: new ArrayBuffer(0) },
  { name: "ArrayBuffer", value: new Uint8Array([1, 2, 3]).buffer },
  { name: "resizable ArrayBuffer", value: resizable([1, 2], 8) },
  { name: "Int8Array", value: new Int8Array([-1, 2]) },
  { name: "Uint8Array", value: new Uint8Array([1, 255]) },
  { name: "Uint8ClampedArray", value: new Uint8ClampedArray([1, 255]) },
  { name: "Int16Array", value: new Int16Array([-1, 300]) },
  { name: "Uint16Array", value: new Uint16Array([1, 65535]) },
  { name: "Int32Array", value: new Int32Array([-1, 2 ** 30]) },
  { name: "Uint32Array", value: new Uint32Array([1, 2 ** 32 - 1]) },
  { name: "Float16Array", value: new Float16([1.5, -2]) },
  { name: "Float32Array", value: new Float32Array([1.5, -2]) },
  { name: "Float64Array", value: new Float64Array([Math.PI, -0]) },
  { name: "BigInt64Array", value: new BigInt64Array([-1n, 2n ** 62n]) },
  { name: "BigUint64Array", value: new BigUint64Array([1n, 2n ** 64n - 1n]) },
  { name: "DataView", value: new DataView(new Uint8Array([1, 2, 3, 4]).buffer, 1, 2) },
  { name: "view at an offset", value: new Uint16Array(new ArrayBuffer(16), 4, 2) },
  { name: "Buffer", value: Buffer.from("hi there") },
  { name: "two views on one buffer", value: [new Uint8Array(twoViewsBuffer), new Uint16Array(twoViewsBuffer, 2, 2)] },
  { name: "length-tracking view on a resizable buffer", value: new Uint8Array(resizable([1, 2, 3, 4], 8)) },
  { name: "fixed view inside a resizable buffer", value: new Uint8Array(resizable([1, 2, 3, 4], 8), 1, 2) },
  {
    name: "explicit full-length view on a resizable buffer",
    value: new Uint8Array(resizable([1, 2, 3, 4], 8), 0, 4),
    known: {
      why: "JS cannot tell this view from a length-tracking one; the layer sets the length-tracking flag V8 leaves clear",
      modes: ["plain"]
    }
  },
  { name: "error", value: withStack(new Error("boom")) },
  { name: "type error with cause", value: withStack(new TypeError("bad", { cause: 1 })) },
  { name: "error with object cause", value: withStack(new Error("outer", { cause: { inner: [1, 2] } })) },
  {
    name: "error cause is an error",
    value: withStack(new Error("outer", { cause: withStack(new RangeError("inner")) }))
  },
  { name: "error without message", value: withStack(new Error()) },
  { name: "eval error", value: withStack(new EvalError("e")) },
  { name: "range error subclass", value: withStack(new (class Overflow extends RangeError {})("o")) },
  { name: "reference error", value: withStack(new ReferenceError("r")) },
  { name: "syntax error", value: withStack(new SyntaxError("s")) },
  { name: "uri error", value: withStack(new URIError("u")) },
  { name: "error renamed by name", value: withStack(Object.assign(new Error("n"), { name: "TypeError" })) },
  { name: "aggregate error as error", value: withStack(new AggregateError([1], "agg")) },
  { name: "error with non-string stack", value: Object.assign(new Error("q"), { stack: {} }) },
  { name: "error inside an object", value: { at: "x", error: withStack(new Error("nested")) } },
  { name: "same object twice", value: [shared, shared, new Map([[shared, shared]])] },
  { name: "self cycle", value: cycle }
];

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const thrown = (run: () => unknown): { kind: string; message: string } => {
  try {
    run();
  } catch (error) {
    return { kind: (error as Error).constructor.name, message: (error as Error).message };
  }
  return { kind: "none", message: "" };
};

const matched: string[] = [];
const known: string[] = [];
for (const { name, value, known: why } of CASES) {
  for (const [mode, { layer, host }] of Object.entries(MODES) as [Mode, (typeof MODES)[Mode]][]) {
    const label = `${name} (${mode})`;
    try {
      const mine = layer.write(value);
      const theirs = host.write(value);
      const reason = why?.modes.includes(mode) === true ? why.why : undefined;
      if (reason === undefined) {
        assert.equal(hex(mine), hex(theirs), `${label}: bytes match host V8`);
        matched.push(label);
      } else {
        assert.notEqual(hex(mine), hex(theirs), `${label}: the known difference still exists (${reason})`);
        known.push(`${label}: ${reason}`);
      }
      // What V8 itself makes of the value (prototypes and accessors do not survive), not the value.
      const expected = host.read(theirs);
      assert.deepStrictEqual(host.read(mine), expected, `${label}: host V8 reads the layer's bytes back`);
      assert.deepStrictEqual(layer.read(theirs), expected, `${label}: the layer reads host V8's bytes back`);
      assert.deepStrictEqual(layer.read(mine), expected, `${label}: the layer reads its own bytes back`);
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      throw new Error(label, { cause: error });
    }
  }
}

{
  const [first, second] = lib.deserialize(lib.serialize([shared, shared])) as [object, object];
  assert.equal(first, second, "a back-reference restores identity");
  const self = lib.deserialize(v8.serialize(cycle)) as Record<string, unknown>;
  assert.equal(self["self"], self, "a cycle read from host bytes points at itself");
  const [u8, u16] = MODES.plain.layer.read(
    MODES.plain.host.write([new Uint8Array(twoViewsBuffer), new Uint16Array(twoViewsBuffer, 2, 2)])
  ) as [Uint8Array, Uint16Array];
  assert.equal(u8.buffer, u16.buffer, "two views written in plain mode share one buffer again");
  const rab = MODES.plain.layer.read(MODES.plain.host.write(new Uint8Array(resizable([1, 2], 8)))) as Uint8Array;
  assert.ok(
    rab.buffer instanceof ArrayBuffer && rab.buffer.resizable && rab.buffer.maxByteLength === 8,
    "a resizable buffer stays resizable"
  );
  rab.buffer.resize(4);
  assert.equal(rab.length, 4, "a length-tracking view tracks again after reading");
  const error = lib.deserialize(v8.serialize(withStack(new TypeError("t", { cause: 7 }), "custom stack"))) as TypeError;
  assert.ok(
    error instanceof TypeError && error.stack === "custom stack" && error.cause === 7,
    "an error keeps its prototype, stack, and cause"
  );
  const noStack = lib.deserialize(Buffer.from("ff0f726d2201712e", "hex")) as Error;
  assert.equal(
    noStack.stack,
    (v8.deserialize(Buffer.from("ff0f726d2201712e", "hex")) as Error).stack,
    "an error written without a stack reads back like V8's"
  );
}

{
  const proxy = new Proxy({ a: 1 }, {});
  assert.equal(thrown(() => v8.serialize(proxy)).message, "#<Object> could not be cloned.", "host V8 refuses a proxy");
  assert.deepStrictEqual(
    v8.deserialize(lib.serialize(proxy)),
    { a: 1 },
    "the layer writes a proxy as the object its traps show, which host V8 reads"
  );
  known.push(
    "proxy (default, plain): JS cannot detect a proxy, so the layer serializes through its traps where V8 throws DataCloneError"
  );
}

/** Values V8 refuses: the error class and message must be the ones host Node throws, in both modes. */
const UNCLONEABLE: readonly (readonly [string, () => unknown])[] = [
  [
    "function",
    () =>
      function named() {
        return 1;
      }
  ],
  ["arrow function", () => () => 1],
  ["symbol", () => Symbol("s")],
  ["boxed symbol", () => Object(Symbol("s")) as object],
  ["promise", () => Promise.resolve()],
  ["weak map", () => new WeakMap()],
  ["weak set", () => new WeakSet()],
  [
    "arguments",
    () =>
      (function (..._args: unknown[]) {
        return arguments;
      })(1)
  ],
  ["generator", () => (function* gen() {})()],
  ["shared buffer without an id hook", () => new SharedArrayBuffer(2)],
  [
    "detached buffer",
    () => {
      const buffer = new ArrayBuffer(2);
      structuredClone(buffer, { transfer: [buffer] });
      return buffer;
    }
  ],
  ["function inside an object", () => ({ a: [1, () => 2] })]
];

for (const [name, make] of UNCLONEABLE) {
  for (const [mode, { layer, host }] of Object.entries(MODES) as [Mode, (typeof MODES)[Mode]][]) {
    assert.deepStrictEqual(
      thrown(() => layer.write(make())),
      thrown(() => host.write(make())),
      `${name} (${mode}): same DataCloneError as host V8`
    );
  }
}

{
  const hooks = {
    _getDataCloneError: (message: string): Error => new RangeError(`custom: ${message}`),
    _getSharedArrayBufferId: (): number => 3
  };
  class Layer extends binding.Serializer {}
  class Host extends (v8.Serializer as unknown as new () => SerializerLike) {}
  Object.assign(Layer.prototype, hooks);
  Object.assign(Host.prototype, hooks);
  for (const make of [() => () => 1, () => Symbol("q")]) {
    assert.deepStrictEqual(
      thrown(() => plainWrite(new Layer(), make())),
      thrown(() => plainWrite(new Host(), make())),
      "_getDataCloneError builds the error"
    );
  }
  const sab = new SharedArrayBuffer(4);
  assert.equal(
    hex(plainWrite(new Layer(), sab)),
    hex(plainWrite(new Host(), sab)),
    "_getSharedArrayBufferId supplies the id"
  );
  const layerRead = new binding.Deserializer(plainWrite(new Host(), sab));
  layerRead.readHeader();
  layerRead.transferArrayBuffer(3, sab);
  const hostRead = new v8.Deserializer(plainWrite(new Host(), sab));
  hostRead.readHeader();
  hostRead.transferArrayBuffer(3, sab as unknown as ArrayBuffer);
  assert.deepStrictEqual(
    thrown(() => layerRead.readValue()),
    thrown(() => hostRead.readValue()),
    "a shared buffer id is unreadable without a delegate, as in Node"
  );
}

{
  const write = (serializer: SerializerLike): string => {
    serializer.writeHeader();
    serializer.writeUint32(300);
    serializer.writeUint64(1, 2);
    serializer.writeUint64(0xffff_ffff, 0xffff_ffff);
    serializer.writeDouble(1.5);
    serializer.writeRawBytes(new Uint16Array([0x0102]));
    return hex(serializer.releaseBuffer());
  };
  assert.equal(
    write(new binding.Serializer()),
    write(new v8.Serializer() as unknown as SerializerLike),
    "raw writes match host V8"
  );

  const bytes = Buffer.from(write(new v8.Serializer() as unknown as SerializerLike), "hex");
  const read = (deserializer: DeserializerLike): unknown[] => [
    deserializer.readHeader(),
    deserializer.getWireFormatVersion(),
    deserializer.readUint32(),
    deserializer.readUint64(),
    deserializer.readUint64(),
    deserializer.readDouble(),
    hex(deserializer.readRawBytes(2)),
    thrown(() => deserializer.readUint32()),
    thrown(() => deserializer.readRawBytes(1))
  ];
  assert.deepStrictEqual(
    read(new binding.Deserializer(bytes)),
    read(new v8.Deserializer(bytes) as unknown as DeserializerLike),
    "raw reads match host V8"
  );

  const released = new binding.Serializer();
  released.writeHeader();
  const first = released.releaseBuffer();
  assert.ok(Buffer.isBuffer(first) && hex(first) === "ff0f", "releaseBuffer returns a Buffer");
  released.writeValue(1);
  assert.equal(hex(released.releaseBuffer()), "4902", "releaseBuffer starts the next buffer empty");

  const transfer = (Serializer: new () => SerializerLike): string => {
    const buffer = new ArrayBuffer(2);
    const serializer = new Serializer();
    serializer.transferArrayBuffer(7, buffer);
    return hex(plainWrite(serializer, [buffer, new Uint8Array(buffer)]));
  };
  assert.equal(
    transfer(binding.Serializer),
    transfer(v8.Serializer as unknown as new () => SerializerLike),
    "a transferred buffer is written by id"
  );
  const target = new ArrayBuffer(2);
  const reader = new binding.Deserializer(
    Buffer.from(transfer(v8.Serializer as unknown as new () => SerializerLike), "hex")
  );
  reader.readHeader();
  reader.transferArrayBuffer(7, target);
  const [buffer, view] = reader.readValue() as [ArrayBuffer, Uint8Array];
  assert.ok(
    buffer === target && view.buffer === target,
    "a transferred id reads back as the buffer handed to transferArrayBuffer"
  );

  for (const malformed of [
    "ff10",
    "ff0c4900",
    "4900",
    "ff0f",
    "ff0f3f",
    "ff0f6f2201617b01",
    "ff0f41024902",
    "ff0f5c00",
    "ff0f5e05",
    "ff0f63034100"
  ]) {
    const run = (Deserializer: new (bytes: Buffer) => DeserializerLike) => () =>
      plainRead(new Deserializer(Buffer.from(malformed, "hex")));
    assert.deepStrictEqual(
      thrown(run(binding.Deserializer)),
      thrown(run(v8.Deserializer as unknown as new (bytes: Buffer) => DeserializerLike)),
      `${malformed}: same failure as host V8`
    );
  }
  for (const [name, run] of [
    ["deserializer of a string", () => new binding.Deserializer("x" as unknown as Buffer)],
    ["raw bytes from a number", () => new binding.Serializer().writeRawBytes(1 as unknown as Buffer)],
    ["transfer of a non-buffer", () => new binding.Serializer().transferArrayBuffer(1, {} as ArrayBuffer)]
  ] as const) {
    assert.equal(thrown(run).kind, "TypeError", `${name}: ERR_INVALID_ARG_TYPE is a TypeError`);
  }
}

const cases = CASES.length;
console.log(
  `serdes: ${cases} values x ${Object.keys(MODES).length} modes; ${matched.length} byte-identical to host V8, ${known.length} known differences (round trips hold):`
);
for (const line of known) console.log(`  ${line}`);
console.log(`serdes: ${UNCLONEABLE.length} uncloneable values throw host V8's DataCloneError in both modes`);
