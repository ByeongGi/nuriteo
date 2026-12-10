import { ERRNO, FrameError } from "./errors.ts";

// Mirrors the "frame" block of packages/protocol/syscalls.json and the field offsets of
// crates/system-core/src/abi/frame.rs. The integration step generates these from the table.
export const FRAME = Object.freeze({
  magic: 0x4e4f4343,
  abiVersion: 2,
  headerLength: 80,
  maxDataLength: 1024 * 1024,
  argCount: 6
});

export const FRAME_FIELD = Object.freeze({
  magic: 0,
  abi: 4,
  flags: 6,
  nr: 8,
  tid: 12,
  args: 16,
  ret: 64,
  inLen: 72,
  outLen: 76
});

const I64_BYTES = 8;
const TWO_POW_32 = 2 ** 32;

export type FrameInput = { readonly kind: "in"; readonly bytes: Uint8Array };
export type FrameOutput = { readonly kind: "out"; readonly length: number };
export type FrameArg = number | bigint | FrameInput | FrameOutput;

export function input(bytes: Uint8Array): FrameInput {
  return { kind: "in", bytes };
}

export function output(length: number): FrameOutput {
  return { kind: "out", length };
}

export type FrameRequest = {
  readonly nr: number;
  readonly tid: number;
  readonly args: readonly FrameArg[];
};

export type OutputSpan = { readonly offset: number; readonly length: number };

export type EncodedFrame = {
  readonly length: number;
  readonly outputs: readonly OutputSpan[];
};

export type FrameView = { readonly bytes: Uint8Array; readonly view: DataView };

export function frameView(buffer: ArrayBufferLike, byteOffset: number, byteLength: number): FrameView {
  return {
    bytes: new Uint8Array(buffer, byteOffset, byteLength),
    view: new DataView(buffer, byteOffset, byteLength)
  };
}

export function requestLength(args: readonly FrameArg[]): number {
  let data = 0;
  for (const arg of args) {
    if (typeof arg === "object") data += arg.kind === "in" ? arg.bytes.byteLength : arg.length;
  }
  return FRAME.headerLength + data;
}

/**
 * Encodes like `FrameBuilder::build` when the builder is called in argument order: inputs are
 * laid out in argument order after the header, outputs in argument order after the inputs, and
 * each pointer argument holds its byte offset from the frame start. The output region is not
 * cleared, so its bytes are unspecified until the kernel writes them.
 */
export function encodeRequestInto(target: FrameView, request: FrameRequest): EncodedFrame {
  const { args } = request;
  if (args.length > FRAME.argCount) {
    throw new FrameError(ERRNO.EINVAL, `a frame carries at most ${FRAME.argCount} arguments`);
  }
  let inLen = 0;
  let outLen = 0;
  for (const arg of args) {
    if (typeof arg !== "object") continue;
    if (arg.kind === "in") {
      inLen += arg.bytes.byteLength;
    } else {
      if (!Number.isSafeInteger(arg.length) || arg.length < 0) {
        throw new FrameError(ERRNO.EINVAL, `invalid output length ${arg.length}`);
      }
      outLen += arg.length;
    }
  }
  const length = FRAME.headerLength + inLen + outLen;
  if (inLen + outLen > FRAME.maxDataLength || length > target.bytes.byteLength) {
    throw new FrameError(ERRNO.E2BIG, `frame of ${length} bytes exceeds the ${target.bytes.byteLength}-byte slot`);
  }

  const { bytes, view } = target;
  view.setUint32(FRAME_FIELD.magic, FRAME.magic, true);
  view.setUint16(FRAME_FIELD.abi, FRAME.abiVersion, true);
  view.setUint16(FRAME_FIELD.flags, 0, true);
  view.setUint32(FRAME_FIELD.nr, request.nr, true);
  view.setUint32(FRAME_FIELD.tid, request.tid, true);
  setI64(view, FRAME_FIELD.ret, 0);
  view.setUint32(FRAME_FIELD.inLen, inLen, true);
  view.setUint32(FRAME_FIELD.outLen, outLen, true);

  const outStart = FRAME.headerLength + inLen;
  let inCursor = FRAME.headerLength;
  let outCursor = outStart;
  const outputs: OutputSpan[] = [];
  for (let index = 0; index < FRAME.argCount; index += 1) {
    const at = FRAME_FIELD.args + index * I64_BYTES;
    const arg = args[index] ?? 0;
    if (typeof arg === "number") {
      setI64(view, at, arg);
    } else if (typeof arg === "bigint") {
      view.setBigInt64(at, arg, true);
    } else if (arg.kind === "in") {
      setI64(view, at, inCursor);
      bytes.set(arg.bytes, inCursor);
      inCursor += arg.bytes.byteLength;
    } else {
      setI64(view, at, outCursor);
      outputs.push({ offset: outCursor, length: arg.length });
      outCursor += arg.length;
    }
  }
  return { length, outputs };
}

export function encodeRequest(request: FrameRequest): Uint8Array {
  const buffer = new ArrayBuffer(requestLength(request.args));
  encodeRequestInto(frameView(buffer, 0, buffer.byteLength), request);
  return new Uint8Array(buffer);
}

export function readRet(view: DataView): number {
  return getI64(view, FRAME_FIELD.ret);
}

export function writeRet(view: DataView, ret: number): void {
  setI64(view, FRAME_FIELD.ret, ret);
}

export function copyOutputs(frame: Uint8Array, outputs: readonly OutputSpan[]): Uint8Array[] {
  return outputs.map((span) => frame.slice(span.offset, span.offset + span.length));
}

export type DecodedRequest = {
  readonly nr: number;
  readonly tid: number;
  readonly args: readonly bigint[];
  readonly inLen: number;
  readonly outLen: number;
  readonly input: (ptr: bigint, length: number) => Uint8Array;
  readonly output: (ptr: bigint, length: number) => Uint8Array;
};

/** Mirrors the header checks of `decode_request`; region checks follow `Regions::input` and `Regions::output`. */
export function decodeRequest(frame: Uint8Array): DecodedRequest {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (
    frame.byteLength < FRAME.headerLength ||
    view.getUint32(FRAME_FIELD.magic, true) !== FRAME.magic ||
    view.getUint16(FRAME_FIELD.abi, true) !== FRAME.abiVersion ||
    view.getUint16(FRAME_FIELD.flags, true) !== 0
  ) {
    throw new FrameError(ERRNO.EINVAL, "malformed frame header");
  }
  const inLen = view.getUint32(FRAME_FIELD.inLen, true);
  const outLen = view.getUint32(FRAME_FIELD.outLen, true);
  const dataLen = inLen + outLen;
  if (dataLen > FRAME.maxDataLength || dataLen > frame.byteLength - FRAME.headerLength) {
    throw new FrameError(ERRNO.EINVAL, "frame regions exceed the frame");
  }
  const args: bigint[] = [];
  for (let index = 0; index < FRAME.argCount; index += 1) {
    args.push(view.getBigInt64(FRAME_FIELD.args + index * I64_BYTES, true));
  }
  const outStart = FRAME.headerLength + inLen;
  const region = (base: number, size: number) => (ptr: bigint, length: number): Uint8Array => {
    if (length === 0) return frame.subarray(0, 0);
    const start = Number(ptr) - base;
    if (ptr < BigInt(base) || start + length > size) {
      throw new FrameError(ERRNO.EFAULT, `pointer ${ptr} with length ${length} is outside its region`);
    }
    return frame.subarray(base + start, base + start + length);
  };
  return {
    nr: view.getUint32(FRAME_FIELD.nr, true),
    tid: view.getUint32(FRAME_FIELD.tid, true),
    args,
    inLen,
    outLen,
    input: region(FRAME.headerLength, inLen),
    output: region(outStart, outLen)
  };
}

export function outputRegion(frame: Uint8Array): { readonly offset: number; readonly length: number } {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const inLen = view.getUint32(FRAME_FIELD.inLen, true);
  return { offset: FRAME.headerLength + inLen, length: view.getUint32(FRAME_FIELD.outLen, true) };
}

function setI64(view: DataView, at: number, value: number): void {
  if (!Number.isSafeInteger(value)) {
    throw new FrameError(ERRNO.EINVAL, `${value} is not a safe integer; pass a bigint`);
  }
  const high = Math.floor(value / TWO_POW_32);
  view.setUint32(at, value - high * TWO_POW_32, true);
  view.setInt32(at + 4, high, true);
}

function getI64(view: DataView, at: number): number {
  const value = view.getInt32(at + 4, true) * TWO_POW_32 + view.getUint32(at, true);
  if (!Number.isSafeInteger(value)) {
    throw new FrameError(ERRNO.EINVAL, "return value does not fit a safe integer");
  }
  return value;
}
