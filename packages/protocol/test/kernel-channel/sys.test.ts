import assert from "node:assert/strict";

import { publish, takeResponse } from "../../src/kernel-channel/client-slot.ts";
import type { Decode } from "../../src/kernel-channel/client-slot.ts";
import { ERRNO, SyscallError } from "../../src/kernel-channel/errors.ts";
import { decodeRequest, FRAME, FRAME_FIELD, writeRet } from "../../src/kernel-channel/frame.ts";
import type { DecodedRequest, FrameArg } from "../../src/kernel-channel/frame.ts";
import { createChannel, createDoorbell, isTaskId, SLOT_STATE } from "../../src/kernel-channel/layout.ts";
import type { Channel, SlotName } from "../../src/kernel-channel/layout.ts";
import { readFileSync } from "node:fs";

import { asyncSys, EpollEvent, parkSys, Pollfd, Stat, syncSys } from "../../src/sys/index.ts";
import { decodeSockaddr, encodeSockaddr, inotifyEvents } from "../../src/sys/socket.ts";
import type { SockAddr } from "../../src/sys/socket.ts";
import type { Sys } from "../../src/sys/index.ts";

type Kernel = (request: DecodedRequest) => number;

/** A kernel stand-in that answers each request in place, through the real publish and takeResponse. */
class FakeKernel {
  readonly channel: Channel;
  readonly frames: DecodedRequest[] = [];
  handler: Kernel = () => 0;

  constructor(room: number) {
    const task = 1;
    if (!isTaskId(task)) throw new Error("task id");
    const capacity = FRAME.headerLength + room;
    this.channel = createChannel(task, createDoorbell(), { sync: capacity, park: capacity });
  }

  invoke<T>(slotName: SlotName, nr: number, args: readonly FrameArg[], decode: Decode<T>): T {
    const call = publish(this.channel, this.channel.slots[slotName], nr, args);
    const frame = call.slot.frame.bytes.subarray(0, call.encoded.length);
    const request = decodeRequest(frame);
    this.frames.push(request);
    writeRet(call.slot.frame.view, this.handler(request));
    Atomics.store(this.channel.words, call.slot.stateIndex, SLOT_STATE.response);
    return takeResponse(this.channel, call, decode);
  }

  get last(): DecodedRequest {
    const request = this.frames.at(-1);
    if (request === undefined) throw new Error("no request reached the kernel");
    return request;
  }

  sys(): Sys {
    return syncSys({ channel: this.channel, invoke: (nr, args, decode) => this.invoke("sync", nr, args, decode) });
  }
}

function arg(request: DecodedRequest, index: number): bigint {
  return request.args[index] ?? 0n;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const utf8 = new TextEncoder();
const text = new TextDecoder();

{
  const kernel = new FakeKernel(4096);
  const sys = kernel.sys();
  kernel.handler = () => 5;
  assert.equal(sys.openat(-100, "/tmp/a", 0o102, 0o644), 5, "openat returns the fd");
  const request = kernel.last;
  assert.equal(request.nr, 56);
  assert.deepEqual([arg(request, 0), arg(request, 2), arg(request, 3)], [-100n, 0o102n, 0o644n]);
  assert.deepEqual(
    [...request.input(arg(request, 1), 7)],
    [...utf8.encode("/tmp/a"), 0],
    "path is sent NUL-terminated"
  );

  for (const path of ["/tmp/\u00e9", "/tmp/\u{1f600}x", "/\u007f"]) {
    sys.openat(-100, path, 0, 0);
    const bytes = [...utf8.encode(path), 0];
    assert.deepEqual(
      [...kernel.last.input(arg(kernel.last, 1), bytes.length)],
      bytes,
      `${JSON.stringify(path)} is sent as UTF-8`
    );
  }

  sys.openat(-100, new Uint8Array([0x2f, 0x62]), 0, 0);
  assert.equal(kernel.last.inLen, 3, "a byte path gets a NUL too");

  kernel.handler = () => -ERRNO.ENOENT;
  assert.throws(
    () => sys.openat(-100, "/missing", 0, 0),
    (error) =>
      error instanceof SyscallError &&
      error.errno === ERRNO.ENOENT &&
      error.nr === 56 &&
      error.message === "openat failed: ENOENT (2)",
    "a negative return surfaces as SyscallError naming the call and errno"
  );
}

{
  const kernel = new FakeKernel(4096);
  const sys = kernel.sys();
  kernel.handler = (request) => {
    const stat = view(request.output(arg(request, 2), Stat.size).fill(0));
    stat.setBigUint64(8, 2n ** 60n, true);
    stat.setUint32(16, 0o100644, true);
    stat.setBigInt64(48, 12345n, true);
    stat.setBigInt64(88, 1_700_000_000n, true);
    return 0;
  };
  const stat = sys.newfstatat(-100, "f", 0);
  assert.equal(stat.st_ino, 2n ** 60n, "u64 fields decode to bigint");
  assert.equal(stat.st_mode, 0o100644);
  assert.equal(stat.st_size, 12345, "i64 fields decode to number");
  assert.equal(stat.st_mtime, 1_700_000_000);

  kernel.handler = (request) => {
    view(request.output(arg(request, 1), Stat.size).fill(0)).setBigInt64(48, 2n ** 60n, true);
    return 0;
  };
  assert.throws(() => sys.fstat(3), RangeError, "an i64 beyond the safe range throws");
}

{
  const kernel = new FakeKernel(4096);
  const sys = kernel.sys();
  const names = ["a", "longer-name.txt"];
  kernel.handler = (request) => {
    const out = request.output(arg(request, 1), Number(arg(request, 2))).fill(0);
    let at = 0;
    names.forEach((name, index) => {
      const reclen = Math.ceil((19 + name.length + 1) / 8) * 8;
      const record = view(out.subarray(at, at + reclen));
      record.setBigUint64(0, BigInt(100 + index), true);
      record.setBigInt64(8, BigInt(index + 1), true);
      record.setUint16(16, reclen, true);
      record.setUint8(18, index === 0 ? 4 : 8);
      out.set(utf8.encode(name), at + 19);
      at += reclen;
    });
    return at;
  };
  const entries = sys.getdents64(3, 4096);
  assert.deepEqual(
    entries.map((entry) => [entry.d_ino, entry.d_off, entry.d_type, entry.d_name]),
    [
      [100n, 1, 4, "a"],
      [101n, 2, 8, "longer-name.txt"]
    ],
    "getdents64 walks records by d_reclen"
  );
}

{
  const kernel = new FakeKernel(4096);
  const sys = kernel.sys();
  kernel.handler = (request) => {
    const out = request.output(arg(request, 1), Number(arg(request, 2)) * EpollEvent.size).fill(0);
    view(out).setUint32(0, 1, true);
    view(out).setBigUint64(8, 0xdead_beef_cafe_f00dn, true);
    view(out).setUint32(16, 4, true);
    view(out).setBigUint64(24, 7n, true);
    return 2;
  };
  assert.deepEqual(sys.epoll_pwait(4, 8, -1, null), [
    { events: 1, data: 0xdead_beef_cafe_f00dn },
    { events: 4, data: 7n }
  ]);
  assert.deepEqual(
    [arg(kernel.last, 2), arg(kernel.last, 4), arg(kernel.last, 5)],
    [8n, 0n, 8n],
    "NULL sigmask, sigsetsize 8"
  );

  kernel.handler = () => 0;
  sys.epoll_ctl(4, 1, 0, { events: 1, data: 2n ** 63n });
  const event = view(kernel.last.input(arg(kernel.last, 3), EpollEvent.size));
  assert.equal(event.getBigUint64(8, true), 2n ** 63n, "epoll user data round-trips as bigint");
}

{
  const kernel = new FakeKernel(4096);
  const sys = kernel.sys();
  kernel.handler = (request) => {
    const fds = request.output(arg(request, 0), Number(arg(request, 1)) * Pollfd.size);
    const second = view(fds.subarray(Pollfd.size));
    assert.equal(second.getInt32(0, true), 9, "the kernel reads the pollfds the caller sent");
    second.setInt16(6, second.getInt16(4, true), true);
    return 1;
  };
  const polled = sys.ppoll(
    [
      { fd: 7, events: 1, revents: 0 },
      { fd: 9, events: 4, revents: 0 }
    ],
    { tv_sec: 1, tv_nsec: 0 },
    0n
  );
  assert.deepEqual(polled, {
    ready: 1,
    fds: [
      { fd: 7, events: 1, revents: 0 },
      { fd: 9, events: 4, revents: 4 }
    ]
  });
  const request = kernel.last;
  assert.equal(arg(request, 1), 2n, "nfds is the array length");
  assert.equal(view(request.input(arg(request, 3), 8)).getBigUint64(0, true), 0n, "the empty mask is sent, not NULL");
}

{
  const kernel = new FakeKernel(4096);
  const sys = kernel.sys();
  kernel.handler = (request) => {
    const fds = view(request.output(arg(request, 0), 8));
    fds.setInt32(0, 3, true);
    fds.setInt32(4, 4, true);
    return 0;
  };
  const fds: [number, number] = sys.pipe2(0);
  assert.deepEqual(fds, [3, 4]);
}

{
  const room = 64;
  const kernel = new FakeKernel(room);
  const sys = kernel.sys();

  kernel.handler = (request) => {
    request.output(arg(request, 1), Number(arg(request, 2))).fill(0x61);
    return Number(arg(request, 2));
  };
  assert.equal(sys.read(0, 1000).byteLength, room, "read is clamped to the slot");
  assert.equal(arg(kernel.last, 2), BigInt(room));

  const kept = sys.read(0, 8);
  kernel.handler = (request) => {
    request.output(arg(request, 1), Number(arg(request, 2))).fill(0x7a);
    return Number(arg(request, 2));
  };
  sys.read(0, room);
  assert.deepEqual([...kept], Array(8).fill(0x61), "bytes a call returned outlive the next call on the slot");

  kernel.handler = (request) => Number(arg(request, 2));
  const before = kernel.frames.length;
  assert.equal(sys.write(1, new Uint8Array(1000).fill(0x62)), 1000, "a write larger than the slot is split, not cut");
  assert.equal(kernel.frames.length - before, Math.ceil(1000 / room), "one frame per slot's worth");
  assert.equal(kernel.last.inLen, 1000 % room);

  let calls = 0;
  kernel.handler = (request) => (++calls === 2 ? 10 : Number(arg(request, 2)));
  assert.equal(sys.write(1, new Uint8Array(1000)), room + 10, "a short count ends the split write");
  assert.equal(calls, 2);

  calls = 0;
  kernel.handler = (request) => (++calls === 2 ? -ERRNO.EAGAIN : Number(arg(request, 2)));
  assert.equal(sys.write(1, new Uint8Array(1000)), room, "an error after the first frame returns the bytes written");

  kernel.handler = () => -ERRNO.EPIPE;
  assert.throws(
    () => sys.write(1, new Uint8Array(1000)),
    (error) => error instanceof SyscallError && error.errno === ERRNO.EPIPE
  );

  const offsets: bigint[] = [];
  kernel.handler = (request) => {
    offsets.push(arg(request, 3));
    return Number(arg(request, 2));
  };
  assert.equal(sys.pwrite64(1, new Uint8Array(150), 1000), 150);
  assert.deepEqual(offsets, [1000n, 1064n, 1128n], "pwrite64 moves its offset with each frame");

  kernel.handler = (request) => {
    const count = Number(arg(request, 2));
    const iov = request.input(arg(request, 1), count * 16);
    let total = 0;
    for (let entry = 0; entry < count; entry += 1) {
      const length = Number(view(iov).getBigUint64(entry * 16 + 8, true));
      request.output(view(iov).getBigInt64(entry * 16, true), length).fill(0x63);
      total += length;
    }
    return total;
  };
  const read = sys.readv(0, [40, 40]);
  assert.deepEqual(
    read.map((buffer) => buffer.byteLength),
    [room - 32, 0],
    "readv lengths shrink in order to the room after the iovec array"
  );

  kernel.handler = (request) => {
    const count = Number(arg(request, 2));
    const iov = view(request.input(arg(request, 1), count * 16));
    return Array.from({ length: count }, (_value, entry) => Number(iov.getBigUint64(entry * 16 + 8, true))).reduce(
      (sum, length) => sum + length,
      0
    );
  };
  assert.equal(sys.writev(1, [new Uint8Array(40), new Uint8Array(40)]), 80, "writev is split across frames too");

  assert.throws(
    () => sys.fstat(3),
    (error) => error instanceof SyscallError && error.errno === ERRNO.E2BIG && error.message.includes("exceeds"),
    "a fixed part larger than the slot is left to the transport's E2BIG"
  );
}

{
  const kernel = new FakeKernel(256);
  const sys = kernel.sys();
  kernel.handler = (request) => {
    view(request.output(arg(request, 3), Stat.size).fill(0)).setBigInt64(48, 5n, true);
    request.output(arg(request, 4), 5).set(utf8.encode("hello"));
    return 5;
  };
  const file = sys.nuriteo_readfile(-100, "/a", 0, 1 << 20);
  assert.equal(file.statbuf.st_size, 5);
  assert.equal(text.decode(file.buf), "hello");
  assert.equal(
    arg(kernel.last, 5),
    BigInt(256 - 3 - Stat.size),
    "the buffer gets the room left after the path and stat"
  );
}

{
  const kernel = new FakeKernel(4096);
  const sys = kernel.sys();
  kernel.handler = (request) => {
    const buffers = Number(arg(request, 2));
    const iov = view(request.input(arg(request, 1), buffers * 16));
    const first = request.output(iov.getBigInt64(0, true), Number(iov.getBigUint64(8, true)));
    const second = request.output(iov.getBigInt64(16, true), Number(iov.getBigUint64(24, true)));
    first.fill(1);
    second.fill(2);
    return first.byteLength + 3;
  };
  const [first, second] = sys.readv(0, [4, 8]);
  assert.deepEqual([first?.byteLength, second?.byteLength], [4, 3], "readv splits the return value over the buffers");

  kernel.handler = (request) => {
    view(request.output(arg(request, 2), 4)).setInt32(0, 42, true);
    return 0;
  };
  assert.equal(view(sys.ioctl(0, "FIONREAD")).getInt32(0, true), 42, "an output ioctl returns its bytes");
  kernel.handler = (request) => {
    assert.equal(view(request.input(arg(request, 2), 4)).getInt32(0, true), 1);
    return 0;
  };
  assert.equal(sys.ioctl(0, "FIONBIO", new Uint8Array([1, 0, 0, 0])).byteLength, 0, "an input ioctl sends its bytes");
}

{
  const kernel = new FakeKernel(4096);
  kernel.handler = (request) => {
    if (request.nr === 172) return 42;
    request.output(arg(request, 1), Number(arg(request, 2))).set(utf8.encode("abc"));
    return 3;
  };
  const sys = asyncSys({
    channel: kernel.channel,
    invoke: async (nr, args, decode) => kernel.invoke("sync", nr, args, decode)
  });
  assert.equal(await sys.getpid(), 42);
  assert.equal(text.decode(await sys.read(0, 16)), "abc", "the async flavor decodes like the sync one");

  kernel.handler = () => -ERRNO.EBADF;
  await assert.rejects(
    sys.close(9),
    (error) => error instanceof SyscallError && error.message === "close failed: EBADF (9)"
  );

  const parked = parkSys({
    channel: kernel.channel,
    invoke: async (nr, args, decode) => kernel.invoke("park", nr, args, decode)
  });
  kernel.handler = (request) => {
    view(request.output(arg(request, 1), EpollEvent.size).fill(0)).setUint32(0, 1, true);
    return 1;
  };
  assert.deepEqual(
    await parked.epoll_pwait(3, 1, -1, null),
    [{ events: 1, data: 0n }],
    "the park flavor uses the park slot"
  );
}

function goldenFrame(prefix: string): Uint8Array {
  const line = readFileSync(new URL("./golden-frames.txt", import.meta.url), "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(prefix));
  const hex = line?.split("|")[2]?.replaceAll(" ", "").trim();
  if (hex === undefined) throw new Error(`no golden record ${prefix}`);
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

/** A frame with its tid and ret zeroed, to compare with a golden record of any task after the reply. */
function withoutTid(frame: Uint8Array): Uint8Array {
  const copy = frame.slice();
  copy.fill(0, FRAME_FIELD.tid, FRAME_FIELD.tid + 4);
  copy.fill(0, FRAME_FIELD.ret, FRAME_FIELD.ret + 8);
  return copy;
}

{
  const addresses: readonly [SockAddr, number][] = [
    [{ family: "unix", path: "/tmp/s" }, 9],
    [{ family: "unix", path: "\0hidden" }, 9],
    [{ family: "unix", path: "" }, 2],
    [{ family: "inet", address: "127.0.0.1", port: 8080 }, 16],
    [{ family: "inet6", address: "::1", port: 443, flowinfo: 0, scopeId: 0 }, 28],
    [{ family: "inet6", address: "::ffff:127.0.0.1", port: 1, flowinfo: 0, scopeId: 0 }, 28],
    [{ family: "inet6", address: "fe80::1:0:0:2", port: 2, flowinfo: 7, scopeId: 3 }, 28],
    [{ family: "inet6", address: "2001:db8::", port: 3, flowinfo: 0, scopeId: 0 }, 28]
  ];
  for (const [addr, length] of addresses) {
    const bytes = encodeSockaddr(addr);
    assert.equal(bytes.byteLength, length, `${JSON.stringify(addr)} has the length Linux expects`);
    assert.deepEqual(decodeSockaddr(bytes), addr, `${JSON.stringify(addr)} round-trips`);
  }
  assert.deepEqual(
    decodeSockaddr(encodeSockaddr({ family: "inet6", address: "0:0:0:0:0:0:0:1", port: 0 })),
    { family: "inet6", address: "::1", port: 0, flowinfo: 0, scopeId: 0 },
    "IPv6 text comes back in RFC 5952 form"
  );
  assert.deepEqual(
    [...encodeSockaddr({ family: "inet", address: "127.0.0.1", port: 8080 }).subarray(0, 8)],
    [2, 0, 0x1f, 0x90, 127, 0, 0, 1]
  );
  for (const bad of [
    { family: "inet", address: "256.0.0.1", port: 1 },
    { family: "inet", address: "127.0.0.1", port: 65536 },
    { family: "inet6", address: "1::2::3", port: 1 },
    { family: "unix", path: "x".repeat(108) }
  ] as const) {
    assert.throws(() => encodeSockaddr(bad), TypeError, `${JSON.stringify(bad)} is refused`);
  }
}

{
  const kernel = new FakeKernel(4096);
  const sys = kernel.sys();
  kernel.handler = () => 3;
  sys.sendmsg(
    3,
    {
      name: { family: "inet", address: "127.0.0.1", port: 8080 },
      iov: [utf8.encode("hi"), utf8.encode("\n")],
      control: [{ type: "rights", fds: [5] }]
    },
    0
  );
  const sent = kernel.channel.slots.sync.frame.bytes.slice(
    0,
    FRAME.headerLength + kernel.last.inLen + kernel.last.outLen
  );
  assert.deepEqual(
    withoutTid(sent),
    withoutTid(goldenFrame("sendmsg: name, control")),
    "sys.sendmsg lays out the golden sendmsg frame"
  );

  kernel.handler = (request) => {
    const header = view(request.output(arg(request, 1), 56));
    const name = request.output(header.getBigInt64(0, true), 128);
    name.set(encodeSockaddr({ family: "unix", path: "/run/peer" }));
    header.setUint32(8, 2 + 10, true);
    const iov = view(request.input(header.getBigInt64(16, true), 32));
    request.output(iov.getBigInt64(0, true), 4).set(utf8.encode("abcd"));
    request.output(iov.getBigInt64(16, true), 2).set(utf8.encode("ef"));
    const control = view(request.output(header.getBigInt64(32, true), 24));
    control.setBigUint64(0, 20n, true);
    control.setInt32(8, 1, true);
    control.setInt32(12, 1, true);
    control.setInt32(16, 7, true);
    header.setBigUint64(40, 24n, true);
    header.setInt32(48, 8, true);
    return 6;
  };
  const message = sys.recvmsg(3, { lengths: [4, 8], control: 24 }, 0);
  assert.deepEqual(message, {
    count: 6,
    name: { family: "unix", path: "/run/peer" },
    iov: [utf8.encode("abcd"), utf8.encode("ef")],
    control: [{ type: "rights", fds: [7] }],
    flags: 8
  });

  kernel.handler = (request) => {
    request.output(arg(request, 1), 128).set(encodeSockaddr({ family: "inet6", address: "::1", port: 9 }));
    view(request.output(arg(request, 2), 4)).setUint32(0, 28, true);
    return 5;
  };
  assert.deepEqual(sys.accept4(3, 0), {
    fd: 5,
    addr: { family: "inet6", address: "::1", port: 9, flowinfo: 0, scopeId: 0 }
  });
  assert.equal(view(kernel.last.output(arg(kernel.last, 2), 4)).getUint32(0, true), 28);

  kernel.handler = (request) => {
    request.output(arg(request, 1), 3).set(utf8.encode("xyz"));
    view(request.output(arg(request, 5), 4)).setUint32(0, 0, true);
    return 3;
  };
  assert.deepEqual(
    sys.recvfrom(3, 16, 0),
    { buf: utf8.encode("xyz"), src_addr: null },
    "recvfrom reports no address on a connected stream"
  );

  kernel.handler = (request) => {
    request.output(arg(request, 3), 4).set([1, 0, 0, 0]);
    view(request.output(arg(request, 4), 4)).setUint32(0, 4, true);
    return 0;
  };
  assert.deepEqual(
    sys.getsockopt(3, 1, 4, 8),
    new Uint8Array([1, 0, 0, 0]),
    "getsockopt returns the bytes the kernel wrote"
  );

  kernel.handler = () => 0;
  sys.futex({ addr: 0x1000n, value: 7 }, 0, 7, { tv_sec: 1, tv_nsec: 0 }, null, 0);
  const futex = kernel.channel.slots.sync.frame.bytes.slice(
    0,
    FRAME.headerLength + kernel.last.inLen + kernel.last.outLen
  );
  assert.deepEqual(withoutTid(futex), withoutTid(goldenFrame("futex:")), "sys.futex lays out the golden futex frame");
}

{
  const record = (wd: number, mask: number, cookie: number, name: Uint8Array, padded: number): Uint8Array => {
    const bytes = new Uint8Array(16 + padded);
    const fields = view(bytes);
    fields.setInt32(0, wd, true);
    fields.setUint32(4, mask, true);
    fields.setUint32(8, cookie, true);
    fields.setUint32(12, padded, true);
    bytes.set(name, 16);
    return bytes;
  };
  const odd = Uint8Array.of(0x61, 0xff, 0x80);
  const events = inotifyEvents(
    new Uint8Array([
      ...record(1, 0x100, 0, utf8.encode("a.txt"), 16),
      ...record(1, 0x40, 9, new Uint8Array(), 0),
      ...record(2, 0x200, 0, odd, 8)
    ])
  );
  assert.deepEqual(
    events,
    [
      { wd: 1, mask: 0x100, cookie: 0, name: "a.txt", name_bytes: utf8.encode("a.txt") },
      { wd: 1, mask: 0x40, cookie: 9, name: "", name_bytes: new Uint8Array() },
      { wd: 2, mask: 0x200, cookie: 0, name: "a\ufffd\ufffd", name_bytes: odd }
    ],
    "a name that is not UTF-8 keeps its bytes in name_bytes"
  );
  assert.throws(() => inotifyEvents(record(1, 2, 0, utf8.encode("x"), 16).subarray(0, 20)), RangeError);
}

console.log("kernel-channel sys test ok");
