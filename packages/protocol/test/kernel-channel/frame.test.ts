import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { ERRNO, FrameError } from "../../src/kernel-channel/errors.ts";
import {
  decodeRequest,
  encodeRequest,
  FRAME,
  inout,
  input,
  iovecIn,
  iovecOut,
  msghdrIn,
  msghdrOut,
  output,
  sliceShared
} from "../../src/kernel-channel/frame.ts";
import type { FrameArg, FrameRequest } from "../../src/kernel-channel/frame.ts";

function hex(digits: string): Uint8Array {
  const compact = digits.replaceAll(" ", "");
  if (!/^(?:[0-9a-f]{2})*$/.test(compact)) throw new Error(`bad hex ${digits}`);
  return Uint8Array.from(compact.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

function i64(text: string): number | bigint {
  const value = BigInt(text);
  return Number.isSafeInteger(Number(value)) ? Number(value) : value;
}

function buffers(text: string): Uint8Array[] {
  return text.split(",").map((part) => (part === "-" ? new Uint8Array() : hex(part)));
}

function parts(text: string): [string, string, string] {
  const [name, iov, control, ...rest] = text.split("/");
  if (name === undefined || iov === undefined || control === undefined || rest.length > 0)
    throw new Error(`bad msghdr op ${text}`);
  return [name, iov, control];
}

function joined(parts: readonly Uint8Array[]): Uint8Array {
  return Uint8Array.from(parts.flatMap((part) => [...part]));
}

function regionArg(kind: string, value: string): FrameArg {
  switch (kind) {
    case "arg":
      return i64(value);
    case "in":
      return input(hex(value));
    case "out":
      return output(Number(value));
    case "inout":
      return inout(hex(value));
    case "iovin":
      return iovecIn(buffers(value));
    case "iovout":
      return iovecOut(value.split(",").map(Number));
    case "msgin": {
      const [name, iov, control] = parts(value);
      return msghdrIn(name === "~" ? null : joined(buffers(name)), buffers(iov), joined(buffers(control)));
    }
    case "msgout": {
      const [name, iov, control] = parts(value);
      return msghdrOut(Number(name), iov.split(",").map(Number), Number(control));
    }
    default:
      throw new Error(`unknown golden op ${kind}`);
  }
}

function parseOps(ops: string): FrameRequest {
  let nr: number | undefined;
  let tid: number | undefined;
  const args: FrameArg[] = [];
  for (const op of ops.split(/\s+/)) {
    const match = /^([a-z]+?)(\d*)=(.+)$/.exec(op);
    if (match === null) throw new Error(`bad golden op ${op}`);
    const [, kind = "", index = "", value = ""] = match;
    if (kind === "nr") nr = Number(value);
    else if (kind === "tid") tid = Number(value);
    else {
      const at = Number(index);
      if (index === "" || at < args.length) throw new Error(`golden op ${op} is out of argument order`);
      while (args.length < at) args.push(0);
      args.push(regionArg(kind, value));
    }
  }
  if (nr === undefined || tid === undefined) throw new Error(`golden ops ${ops} need nr and tid`);
  return { nr, tid, args };
}

type Golden = { readonly name: string; readonly request: FrameRequest; readonly bytes: Uint8Array };

/** Shared with crates/kernel-wasm/tests/golden_frames.rs, which checks the same records against `FrameBuilder`. */
const GOLDEN: readonly Golden[] = readFileSync(new URL("./golden-frames.txt", import.meta.url), "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#"))
  .map((line) => {
    const [name, ops, bytes, ...rest] = line.split("|").map((field) => field.trim());
    if (name === undefined || ops === undefined || bytes === undefined || rest.length > 0) {
      throw new Error(`bad golden record ${line}`);
    }
    return { name, request: parseOps(ops), bytes: hex(bytes) };
  });

for (const golden of GOLDEN) {
  assert.deepEqual(encodeRequest(golden.request), golden.bytes, `encode matches the Rust builder: ${golden.name}`);
}

function golden(prefix: string): Uint8Array {
  const found = GOLDEN.find((record) => record.name.startsWith(prefix));
  if (found === undefined) throw new Error(`no golden record ${prefix}`);
  return found.bytes;
}

const prlimit = decodeRequest(golden("prlimit64: input then output"));
assert.equal(prlimit.nr, 261);
assert.equal(prlimit.tid, 2);
assert.deepEqual(prlimit.args, [0n, 7n, 80n, 96n, 0n, 0n]);
assert.deepEqual(
  [...prlimit.input(80n, 16)],
  Array.from({ length: 16 }, (_value, index) => index + 1)
);
assert.equal(prlimit.output(96n, 16).byteLength, 16);
assert.equal(prlimit.input(0n, 0).byteLength, 0, "zero-length region at NULL is allowed");

function assertFrameErrno(fn: () => unknown, errno: number, label: string): void {
  assert.throws(fn, (error) => error instanceof FrameError && error.errno === errno, label);
}

assertFrameErrno(() => prlimit.input(96n, 16), ERRNO.EFAULT, "input pointer into the output region");
assertFrameErrno(() => prlimit.output(80n, 16), ERRNO.EFAULT, "output pointer into the input region");
assertFrameErrno(() => prlimit.output(100n, 16), ERRNO.EFAULT, "output past the frame");

const badMagic = encodeRequest({ nr: 63, tid: 1, args: [] });
badMagic[0] = 0;
assertFrameErrno(() => decodeRequest(badMagic), ERRNO.EINVAL, "bad magic");

const lying = encodeRequest({ nr: 63, tid: 1, args: [] });
new DataView(lying.buffer).setUint32(72, 1, true);
assertFrameErrno(() => decodeRequest(lying), ERRNO.EINVAL, "in_len beyond the frame");

assertFrameErrno(
  () => encodeRequest({ nr: 64, tid: 1, args: [0, input(new Uint8Array(FRAME.maxDataLength + 1))] }),
  ERRNO.E2BIG,
  "data region above maxDataLength"
);
assertFrameErrno(() => encodeRequest({ nr: 1, tid: 1, args: [0, 0, 0, 0, 0, 0, 0] }), ERRNO.EINVAL, "seven arguments");
assertFrameErrno(
  () => encodeRequest({ nr: 1, tid: 1, args: [2 ** 53] }),
  ERRNO.EINVAL,
  "unsafe number must be a bigint"
);

const shared = new Uint8Array(new SharedArrayBuffer(64), 8, 40).map((_byte, at) => at + 1);
for (const [start, end] of [
  [0, 40],
  [3, 40],
  [5, 5],
  [7, 21],
  [16, 17]
] as const) {
  const copy = sliceShared(shared, start, end);
  assert.deepEqual([...copy], [...shared.subarray(start, end)], `sliceShared(${start}, ${end}) copies the same bytes`);
  shared[start] = 0;
  assert.notEqual(copy[0], 0, "and the copy does not alias shared memory");
  shared[start] = start + 1;
}

console.log(`kernel-channel frame test ok (${GOLDEN.length} golden frames)`);
