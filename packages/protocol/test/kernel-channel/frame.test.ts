import assert from "node:assert/strict";

import { ERRNO, FrameError } from "../../src/kernel-channel/errors.ts";
import { decodeRequest, encodeRequest, FRAME, input, output } from "../../src/kernel-channel/frame.ts";
import type { FrameRequest } from "../../src/kernel-channel/frame.ts";

function hex(fields: readonly string[]): Uint8Array {
  const digits = fields.join("").replaceAll(" ", "");
  return Uint8Array.from(digits.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

const HEADER_PREFIX = "43434f4e 0200 0000";
const ZERO_I64 = "0000000000000000";

/**
 * GOLDEN FRAMES, derived by hand from `FrameBuilder::build` in
 * crates/system-core/src/abi/frame.rs (abi 2), not from the TS encoder. The integration step
 * must feed each `bytes` to the Rust `decode_request` and each `rust` builder chain to
 * `FrameBuilder::build` and compare.
 */
const GOLDEN: readonly { readonly name: string; readonly rust: string; readonly request: FrameRequest; readonly bytes: Uint8Array }[] = [
  {
    name: "read: one output",
    rust: "FrameBuilder::new(63, 7).arg(0, 3).output(1, 16).arg(2, 16).build()",
    request: { nr: 63, tid: 7, args: [3, output(16), 16] },
    bytes: hex([
      HEADER_PREFIX,
      "3f000000",
      "07000000",
      "0300000000000000",
      "5000000000000000",
      "1000000000000000",
      ZERO_I64,
      ZERO_I64,
      ZERO_I64,
      ZERO_I64,
      "00000000",
      "10000000",
      "00".repeat(16)
    ])
  },
  {
    name: "openat: negative dirfd and a NUL-terminated path",
    rust: "FrameBuilder::new(56, 1).arg(0, -100).input(1, b\"/a\\0\").arg(2, 0).arg(3, 0).build()",
    request: { nr: 56, tid: 1, args: [-100, input(new Uint8Array([0x2f, 0x61, 0x00])), 0, 0] },
    bytes: hex([
      HEADER_PREFIX,
      "38000000",
      "01000000",
      "9cffffffffffffff",
      "5000000000000000",
      ZERO_I64,
      ZERO_I64,
      ZERO_I64,
      ZERO_I64,
      ZERO_I64,
      "03000000",
      "00000000",
      "2f6100"
    ])
  },
  {
    name: "two outputs, each with its own offset",
    rust: "FrameBuilder::new(260, 9).arg(0, -1).output(1, 4).arg(2, 0).output(3, 8).build()",
    request: { nr: 260, tid: 9, args: [-1, output(4), 0, output(8)] },
    bytes: hex([
      HEADER_PREFIX,
      "04010000",
      "09000000",
      "ffffffffffffffff",
      "5000000000000000",
      ZERO_I64,
      "5400000000000000",
      ZERO_I64,
      ZERO_I64,
      ZERO_I64,
      "00000000",
      "0c000000",
      "00".repeat(12)
    ])
  },
  {
    name: "prlimit64: input then output, outputs start after the inputs",
    rust: "FrameBuilder::new(261, 2).arg(0, 0).arg(1, 7).input(2, &[1, 2, ..., 16]).output(3, 16).build()",
    request: {
      nr: 261,
      tid: 2,
      args: [0, 7, input(Uint8Array.from({ length: 16 }, (_value, index) => index + 1)), output(16)]
    },
    bytes: hex([
      HEADER_PREFIX,
      "05010000",
      "02000000",
      ZERO_I64,
      "0700000000000000",
      "5000000000000000",
      "6000000000000000",
      ZERO_I64,
      ZERO_I64,
      ZERO_I64,
      "10000000",
      "10000000",
      "0102030405060708090a0b0c0d0e0f10",
      "00".repeat(16)
    ])
  },
  {
    name: "prlimit64 with NULL new_limit and a 64-bit argument",
    rust: "FrameBuilder::new(261, 2).arg(0, 0).arg(1, 7).arg(2, 0).output(3, 16).arg(4, i64::MIN).build()",
    request: { nr: 261, tid: 2, args: [0, 7, 0, output(16), -(2n ** 63n)] },
    bytes: hex([
      HEADER_PREFIX,
      "05010000",
      "02000000",
      ZERO_I64,
      "0700000000000000",
      ZERO_I64,
      "5000000000000000",
      "0000000000000080",
      ZERO_I64,
      ZERO_I64,
      "00000000",
      "10000000",
      "00".repeat(16)
    ])
  }
];

for (const golden of GOLDEN) {
  assert.deepEqual(encodeRequest(golden.request), golden.bytes, `encode matches the Rust builder: ${golden.name}`);
}

const prlimit = decodeRequest(GOLDEN[3]?.bytes ?? new Uint8Array());
assert.equal(prlimit.nr, 261);
assert.equal(prlimit.tid, 2);
assert.deepEqual(prlimit.args, [0n, 7n, 80n, 96n, 0n, 0n]);
assert.deepEqual([...prlimit.input(80n, 16)], Array.from({ length: 16 }, (_value, index) => index + 1));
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
assertFrameErrno(() => encodeRequest({ nr: 1, tid: 1, args: [2 ** 53] }), ERRNO.EINVAL, "unsafe number must be a bigint");

console.log(`kernel-channel frame test ok (${GOLDEN.length} golden frames)`);
