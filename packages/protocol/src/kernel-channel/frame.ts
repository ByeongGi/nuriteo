import { ERRNO, FrameError } from "./errors.ts";
import { FRAME, FRAME_FIELD, RET_SIZED_TAIL } from "./generated.ts";

export { FRAME, FRAME_FIELD, RET_SIZED_TAIL };

const I64_BYTES = 8;
const IOVEC_BYTES = 16;
/** `struct msghdr` and the offsets `msghdrIn` and `msghdrOut` fill, as in the table. */
const MSGHDR_BYTES = 56;
const MSGHDR = { name: 0, namelen: 8, iov: 16, iovlen: 24, control: 32, controllen: 40 } as const;
const TWO_POW_32 = 2 ** 32;

export type FrameInput = { readonly kind: "in"; readonly bytes: Uint8Array };
export type FrameOutput = { readonly kind: "out"; readonly length: number };
export type FrameInout = { readonly kind: "inout"; readonly bytes: Uint8Array };
export type FrameIovecIn = { readonly kind: "iovecIn"; readonly buffers: readonly Uint8Array[] };
export type FrameIovecOut = { readonly kind: "iovecOut"; readonly lengths: readonly number[] };
export type FrameMsghdrIn = {
  readonly kind: "msghdrIn";
  readonly name: Uint8Array | null;
  readonly iov: readonly Uint8Array[];
  readonly control: Uint8Array;
};
export type FrameMsghdrOut = {
  readonly kind: "msghdrOut";
  readonly nameLength: number;
  readonly iov: readonly number[];
  readonly controlLength: number;
};
export type FrameRegionArg =
  | FrameInput
  | FrameOutput
  | FrameInout
  | FrameIovecIn
  | FrameIovecOut
  | FrameMsghdrIn
  | FrameMsghdrOut;
export type FrameArg = number | bigint | FrameRegionArg;

export function input(bytes: Uint8Array): FrameInput {
  return { kind: "in", bytes };
}

export function output(length: number): FrameOutput {
  return { kind: "out", length };
}

/** Bytes the kernel reads and then overwrites, placed in the output region like `FrameBuilder::inout`. */
export function inout(bytes: Uint8Array): FrameInout {
  return { kind: "inout", bytes };
}

/** Like `FrameBuilder::input_iovec`: the buffers, then the `iovec` array the argument points at. */
export function iovecIn(buffers: readonly Uint8Array[]): FrameIovecIn {
  return { kind: "iovecIn", buffers };
}

/** Like `FrameBuilder::output_iovec`: an `iovec` array in the input region over output buffers. */
export function iovecOut(lengths: readonly number[]): FrameIovecOut {
  return { kind: "iovecOut", lengths };
}

/**
 * Like `FrameBuilder::msghdr_in`: the name, the control bytes, and the buffers, then their
 * `iovec` array and the `msghdr` the argument points at, all in the input region. An empty
 * control is a null pointer.
 */
export function msghdrIn(name: Uint8Array | null, iov: readonly Uint8Array[], control: Uint8Array): FrameMsghdrIn {
  return { kind: "msghdrIn", name, iov, control };
}

/**
 * Like `FrameBuilder::msghdr_out`: the `msghdr` in the output region, then a name buffer, one
 * buffer per `iov` length, and the control buffer, with the `iovec` array in the input region.
 * A zero name or control length is a null pointer. `outputs` gets the header, the name, each
 * buffer, and the control, leaving out the null ones.
 */
export function msghdrOut(nameLength: number, iov: readonly number[], controlLength: number): FrameMsghdrOut {
  return { kind: "msghdrOut", nameLength, iov, controlLength };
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

/** One frame's bytes three ways. `words` covers the whole 32-bit words; `byteOffset` must be a multiple of 4. */
export type FrameView = { readonly bytes: Uint8Array; readonly view: DataView; readonly words: Int32Array };

export function frameView(buffer: ArrayBufferLike, byteOffset: number, byteLength: number): FrameView {
  return {
    bytes: new Uint8Array(buffer, byteOffset, byteLength),
    view: new DataView(buffer, byteOffset, byteLength),
    words: new Int32Array(buffer, byteOffset, byteLength >>> 2)
  };
}

function outputLength(length: number): number {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new FrameError(ERRNO.EINVAL, `invalid output length ${length}`);
  }
  return length;
}

function totalLength(lengths: readonly number[]): number {
  return lengths.reduce((sum, length) => sum + length, 0);
}

function regionLengths(arg: FrameRegionArg): { readonly input: number; readonly output: number } {
  switch (arg.kind) {
    case "in":
      return { input: arg.bytes.byteLength, output: 0 };
    case "out":
      return { input: 0, output: outputLength(arg.length) };
    case "inout":
      return { input: 0, output: arg.bytes.byteLength };
    case "iovecIn":
      return {
        input: totalLength(arg.buffers.map((buffer) => buffer.byteLength)) + arg.buffers.length * IOVEC_BYTES,
        output: 0
      };
    case "iovecOut":
      return { input: arg.lengths.length * IOVEC_BYTES, output: totalLength(arg.lengths.map(outputLength)) };
    case "msghdrIn":
      return {
        input:
          (arg.name?.byteLength ?? 0) +
          arg.control.byteLength +
          totalLength(arg.iov.map((buffer) => buffer.byteLength)) +
          arg.iov.length * IOVEC_BYTES +
          MSGHDR_BYTES,
        output: 0
      };
    case "msghdrOut":
      return {
        input: arg.iov.length * IOVEC_BYTES,
        output:
          MSGHDR_BYTES +
          outputLength(arg.nameLength) +
          totalLength(arg.iov.map(outputLength)) +
          outputLength(arg.controlLength)
      };
  }
}

function dataLengths(args: readonly FrameArg[]): { readonly input: number; readonly output: number } {
  let input = 0;
  let output = 0;
  for (const arg of args) {
    if (typeof arg !== "object") continue;
    const lengths = regionLengths(arg);
    input += lengths.input;
    output += lengths.output;
  }
  return { input, output };
}

export function requestLength(args: readonly FrameArg[]): number {
  const { input, output } = dataLengths(args);
  return FRAME.headerLength + input + output;
}

/**
 * Encodes like `FrameBuilder::build` when the builder is called in argument order: inputs are
 * laid out in argument order after the header, outputs in argument order after the inputs, and
 * each pointer argument holds its byte offset from the frame start. The output region is not
 * cleared, so bytes the caller did not place there are unspecified until the kernel writes them.
 * `outputs` lists every output span in argument order, one per buffer of an `iovecOut`.
 */
export function encodeRequestInto(target: FrameView, request: FrameRequest): EncodedFrame {
  const { args } = request;
  if (args.length > FRAME.argCount) {
    throw new FrameError(ERRNO.EINVAL, `a frame carries at most ${FRAME.argCount} arguments`);
  }
  const { input: inLen, output: outLen } = dataLengths(args);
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
  const pushInput = (data: Uint8Array): number => {
    const offset = inCursor;
    bytes.set(data, offset);
    inCursor += data.byteLength;
    return offset;
  };
  const pushOutput = (outputLength: number): number => {
    const offset = outCursor;
    outputs.push({ offset, length: outputLength });
    outCursor += outputLength;
    return offset;
  };
  const pushIovec = (base: number, iovLength: number): void => {
    setI64(view, inCursor, base);
    setI64(view, inCursor + I64_BYTES, iovLength);
    inCursor += IOVEC_BYTES;
  };
  for (let index = 0; index < FRAME.argCount; index += 1) {
    const at = FRAME_FIELD.args + index * I64_BYTES;
    const arg = args[index] ?? 0;
    if (typeof arg === "number") {
      setI64(view, at, arg);
      continue;
    }
    if (typeof arg === "bigint") {
      view.setBigInt64(at, arg, true);
      continue;
    }
    switch (arg.kind) {
      case "in":
        setI64(view, at, pushInput(arg.bytes));
        break;
      case "out":
        setI64(view, at, pushOutput(arg.length));
        break;
      case "inout": {
        const offset = pushOutput(arg.bytes.byteLength);
        bytes.set(arg.bytes, offset);
        setI64(view, at, offset);
        break;
      }
      case "iovecIn": {
        const entries = arg.buffers.map((buffer) => ({ base: pushInput(buffer), length: buffer.byteLength }));
        setI64(view, at, inCursor);
        for (const entry of entries) pushIovec(entry.base, entry.length);
        break;
      }
      case "iovecOut":
        setI64(view, at, inCursor);
        for (const iovLength of arg.lengths) pushIovec(pushOutput(iovLength), iovLength);
        break;
      case "msghdrIn": {
        const name = arg.name === null ? 0 : pushInput(arg.name);
        const control = arg.control.byteLength === 0 ? 0 : pushInput(arg.control);
        const entries = arg.iov.map((buffer) => ({ base: pushInput(buffer), length: buffer.byteLength }));
        const iov = inCursor;
        for (const entry of entries) pushIovec(entry.base, entry.length);
        const header = inCursor;
        bytes.fill(0, header, header + MSGHDR_BYTES);
        writeMsghdr(
          view,
          header,
          name,
          arg.name?.byteLength ?? 0,
          iov,
          arg.iov.length,
          control,
          arg.control.byteLength
        );
        inCursor += MSGHDR_BYTES;
        setI64(view, at, header);
        break;
      }
      case "msghdrOut": {
        const iov = inCursor;
        const header = pushOutput(MSGHDR_BYTES);
        const name = arg.nameLength === 0 ? 0 : pushOutput(arg.nameLength);
        for (const iovLength of arg.iov) pushIovec(pushOutput(iovLength), iovLength);
        const control = arg.controlLength === 0 ? 0 : pushOutput(arg.controlLength);
        bytes.fill(0, header, header + MSGHDR_BYTES);
        writeMsghdr(view, header, name, arg.nameLength, iov, arg.iov.length, control, arg.controlLength);
        setI64(view, at, header);
        break;
      }
    }
  }
  return { length, outputs };
}

function writeMsghdr(
  view: DataView,
  at: number,
  name: number,
  namelen: number,
  iov: number,
  iovlen: number,
  control: number,
  controllen: number
): void {
  setI64(view, at + MSGHDR.name, name);
  view.setUint32(at + MSGHDR.namelen, namelen, true);
  setI64(view, at + MSGHDR.iov, iov);
  setI64(view, at + MSGHDR.iovlen, iovlen);
  setI64(view, at + MSGHDR.control, control);
  setI64(view, at + MSGHDR.controllen, controllen);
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

/**
 * Copies `bytes[start, end)` out of shared memory. V8 copies a SharedArrayBuffer byte by byte
 * unless the source offset is a multiple of 8 (a 4 KiB copy: 1.6 µs against 0.5 µs, measured),
 * so this copies from the 8-aligned offset at or before `start` and returns a view of the copy.
 */
export function sliceShared(bytes: Uint8Array, start: number, end: number): Uint8Array {
  const skew = (bytes.byteOffset + start) & 7;
  if (skew === 0) return bytes.slice(start, end);
  return new Uint8Array(bytes.buffer, bytes.byteOffset + start - skew, end - start + skew).slice().subarray(skew);
}

export function outputViews(frame: Uint8Array, outputs: readonly OutputSpan[]): Uint8Array[] {
  return outputs.map((span) => frame.subarray(span.offset, span.offset + span.length));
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
  const region =
    (base: number, size: number) =>
    (ptr: bigint, length: number): Uint8Array => {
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

function u32At(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16) | ((bytes[at + 3] ?? 0) << 24)) >>> 0
  );
}

/** An argument as a non-negative number below 2^32, or -1. */
function smallArgAt(bytes: Uint8Array, at: number, index: number): number {
  const base = at + FRAME_FIELD.args + index * I64_BYTES;
  return u32At(bytes, base + 4) === 0 ? u32At(bytes, base) : -1;
}

/**
 * Where the ret-sized tail of the frame at `at` starts, relative to the frame, or -1. Only a frame
 * that fits its `length` bytes and points its tail argument at the end of the output region, the
 * way `encodeRequestInto` lays it out, has one: the kernel writes nothing else there.
 */
export function retSizedTailStart(bytes: Uint8Array, at: number, length: number): number {
  const tail = RET_SIZED_TAIL.get(u32At(bytes, at + FRAME_FIELD.nr));
  if (tail === undefined) return -1;
  const outStart = FRAME.headerLength + u32At(bytes, at + FRAME_FIELD.inLen);
  const outLen = u32At(bytes, at + FRAME_FIELD.outLen);
  const start = outStart + tail.prefix;
  if (outStart + outLen > length || tail.prefix > outLen || smallArgAt(bytes, at, tail.pointer) !== start) return -1;
  return smallArgAt(bytes, at, tail.length) * tail.unit === outLen - tail.prefix ? start : -1;
}

/**
 * Output bytes, from the start of the output region, that carry a reply of `ret` back to the
 * caller: none for an error, which the client discards, and only the written part of a
 * ret-sized tail.
 */
export function replyOutputLength(bytes: Uint8Array, at: number, length: number, ret: number): number {
  if (ret < 0) return 0;
  const outStart = FRAME.headerLength + u32At(bytes, at + FRAME_FIELD.inLen);
  const outLen = u32At(bytes, at + FRAME_FIELD.outLen);
  const start = retSizedTailStart(bytes, at, length);
  if (start < 0) return outLen;
  const unit = RET_SIZED_TAIL.get(u32At(bytes, at + FRAME_FIELD.nr))?.unit ?? 1;
  return Math.min(start - outStart + ret * unit, outLen);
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
