import assert from "node:assert/strict";

import { AsyncClient, attachChannel, ERRNO, SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { asyncSys } from "../../../protocol/src/sys/index.ts";
import type { SockAddr } from "../../../protocol/src/sys/index.ts";
import { bootKernel, shutdown, withTimeout } from "./harness.ts";

/*
 * What a user in a network namespace of their own may send to nftables, at the kernel as it is
 * built for the browser. There a `usize` has 32 bits, and the sum of two sizes a program gives
 * can be small again: the tests of the crate (`crates/system-core/tests/inet/limits.rs`) run
 * on 64 bits, where it cannot.
 */

const AF_INET = 2;
const AF_INET6 = 10;
const AF_NETLINK = 16;
const SOCK_DGRAM = 2;
const SOCK_RAW = 3;
const SOCK_NONBLOCK = 0o4000;
const NETLINK_ROUTE = 0;
const NETLINK_NETFILTER = 12;
const CLONE_NEW_USER_AND_NET = 0x5000_0000;
const RTM_NEWLINK = 16;
const NLMSG_ERROR = 2;
const NFT = { table: 0, chain: 3, rule: 6, set: 9 } as const;
const INET = 1;

const text = (value: string): Buffer => Buffer.from(`${value}\0`);

function word(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

function attribute(kind: number, ...value: readonly Buffer[]): Buffer {
  const body = Buffer.concat(value);
  const out = Buffer.alloc(4 + Math.ceil(body.length / 4) * 4);
  out.writeUInt16LE(4 + body.length, 0);
  out.writeUInt16LE(kind, 2);
  body.copy(out, 4);
  return out;
}

function request(kind: number, flags: number, seq: number, body: Buffer): Buffer {
  const head = Buffer.alloc(16);
  head.writeUInt32LE(16 + body.length, 0);
  head.writeUInt16LE(kind, 4);
  head.writeUInt16LE(flags, 6);
  head.writeUInt32LE(seq, 8);
  return Buffer.concat([head, body]);
}

/** One batch; the requests are numbered from 1. */
function batch(...requests: readonly (readonly [kind: number, attributes: readonly Buffer[]])[]): Buffer {
  const edge = Buffer.from([0, 0, 0, 10]);
  return Buffer.concat([
    request(0x10, 0x1, 0, edge),
    ...requests.map(([kind, attributes], at) =>
      request(0xa00 | kind, 0xc05, at + 1, Buffer.concat([Buffer.from([INET, 0, 0, 0]), ...attributes]))
    ),
    request(0x11, 0x1, requests.length + 1, edge)
  ]);
}

const table = [NFT.table, [attribute(1, text("t"))]] as const;
/** At the hook of what the namespace sends. */
const chain = [
  NFT.chain,
  [
    attribute(1, text("t")),
    attribute(3, text("c")),
    attribute(4, attribute(1, word(3)), attribute(2, word(0))),
    attribute(7, text("filter"))
  ]
] as const;

function set(keyLength: number, ...more: readonly Buffer[]) {
  return [NFT.set, [attribute(1, text("t")), attribute(2, text("s")), attribute(5, word(keyLength)), ...more]] as const;
}

function rule(name: string, ...data: readonly Buffer[]) {
  const expression = attribute(1, attribute(1, text(name)), attribute(2, ...data));
  return [NFT.rule, [attribute(1, text("t")), attribute(2, text("c")), attribute(4, expression)]] as const;
}

const lookup = (from: number) => rule("lookup", attribute(1, text("s")), attribute(2, word(from)));

const fields = [4, 0x8000_0000, 0x8000_0000].map((length) => attribute(1, attribute(1, word(length))));

const HOSTILE = [
  {
    label: "fields of a set whose sum is small again",
    // NFT_SET_INTERVAL and NFT_SET_CONCAT.
    sent: batch(table, chain, set(4, attribute(3, word(0x84)), attribute(9, attribute(2, ...fields))), lookup(8)),
    // The rule after it finds no such set.
    answers: [
      { request: 3, errno: ERRNO.EINVAL },
      { request: 4, errno: ERRNO.ENOENT }
    ]
  },
  {
    label: "byteorder of a size that ends before it begins",
    sent: batch(
      table,
      chain,
      rule("byteorder", ...[1, 1, 0, 0xffff_fff0, 2].map((value, at) => attribute(at + 1, word(value))))
    ),
    answers: [{ request: 3, errno: ERRNO.ERANGE }]
  },
  {
    label: "a key that is longer than what is left of the registers",
    sent: batch(table, chain, set(64), lookup(23)),
    answers: [{ request: 4, errno: ERRNO.ERANGE }]
  }
] as const;

const DATAGRAMS: readonly (readonly [number, SockAddr])[] = [
  [AF_INET, { family: "inet", address: "127.0.0.1", port: 9 }],
  [AF_INET6, { family: "inet6", address: "::1", port: 9 }]
];

const kernel = await bootKernel();
for (const { label, sent, answers } of HOSTILE) {
  const sys = asyncSys(new AsyncClient(attachChannel((await kernel.client.spawn()).endpoint)));
  await sys.unshare(CLONE_NEW_USER_AND_NET);
  const route = await sys.socket(AF_NETLINK, SOCK_RAW | SOCK_NONBLOCK, NETLINK_ROUTE);
  const up = Buffer.alloc(16);
  for (const at of [4, 8, 12]) up.writeUInt32LE(1, at);
  await sys.sendto(route, request(RTM_NEWLINK, 0x5, 1, up), 0, null);

  const fd = await sys.socket(AF_NETLINK, SOCK_RAW | SOCK_NONBLOCK, NETLINK_NETFILTER);
  await sys.sendto(fd, sent, 0, null);
  const errors: { request: number; errno: number }[] = [];
  for (;;) {
    const got = await sys.read(fd, 65_536).catch((error: unknown) => {
      if (error instanceof SyscallError && error.errno === ERRNO.EAGAIN) return undefined;
      throw error;
    });
    if (got === undefined) break;
    const message = Buffer.from(got);
    const errno = message.readUInt16LE(4) === NLMSG_ERROR ? -message.readInt32LE(16) : 0;
    if (errno !== 0) errors.push({ request: message.readUInt32LE(8), errno });
  }
  // The rules are asked about these: the kernel is there after it, or it is not.
  for (const [family, to] of DATAGRAMS) {
    const socket = await sys.socket(family, SOCK_DGRAM | SOCK_NONBLOCK, 0);
    await withTimeout(sys.sendto(socket, Buffer.from("some"), 0, to), 10_000, `a datagram after ${label}`);
  }
  assert.deepEqual(errors, answers, label);
  console.log(`  ok ${label}`);
}
await shutdown(kernel);
console.log(`hostile network requests on wasm32 ok (${HOSTILE.length} batches)`);
