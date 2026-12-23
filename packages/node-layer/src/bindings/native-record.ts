// Reads native/glue.h's Record: tagged, length-prefixed values the glue writes for objects whose
// strings may hold any byte (X.509 names, legacy certificate objects).
const utf8 = new TextDecoder();

export type RecordValue =
  | undefined
  | boolean
  | number
  | string
  | Uint8Array
  | RecordValue[]
  | { [name: string]: RecordValue };

/** Decodes the values of `bytes`; `toBuffer` makes the binding's Buffers. */
export function readRecord(bytes: Uint8Array, toBuffer: (bytes: Uint8Array) => Uint8Array): RecordValue[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const u32 = (): number => {
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const blob = (): Uint8Array => {
    const length = u32();
    const out = bytes.subarray(at, at + length);
    at += length;
    return out;
  };
  const value = (): RecordValue => {
    const tag = String.fromCharCode(bytes[at] ?? 0);
    at += 1;
    switch (tag) {
      case "u":
        return undefined;
      case "s":
        return utf8.decode(blob());
      case "l":
        return String.fromCharCode(...blob());
      case "x":
        return toBuffer(blob().slice());
      case "b":
        at += 1;
        return bytes[at - 1] !== 0;
      case "i":
        return view.getInt32((at += 4) - 4, true);
      case "a":
        return Array.from({ length: u32() }, value);
      case "n": {
        const count = u32();
        const object = Object.create(null) as { [name: string]: RecordValue };
        for (let i = 0; i < count; i += 1) {
          const name = value();
          object[String(name)] = value();
        }
        return object;
      }
      default:
        throw new Error(`native record: unknown tag ${JSON.stringify(tag)} at ${at - 1}`);
    }
  };
  const values: RecordValue[] = [];
  while (at < bytes.byteLength) values.push(value());
  return values;
}
