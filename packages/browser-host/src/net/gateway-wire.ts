/**
 * The frames between a kernel's network relay and the network gateway (docs/design/network.md).
 * Core speaks the same in Rust (crates/nuriteo-server/src/network_gateway/wire.rs); both are held to
 * tests/fixtures/network-gateway/wire.json.
 *
 * A frame is its kind, a 32-bit little-endian id, and the rest. The id is the connection's, chosen
 * by the relay; a lookup's; or, for a datagram, the guest's UDP port. An address is its family
 * (4 or 6), its port in network order, and its bytes. Bytes of a connection move under credit, as
 * in net/wire.ts: a side sends at most as many as the other granted, `GATEWAY_WINDOW` to begin with.
 */
import { socketAddress } from "./ip.ts";
import type { Ip } from "./ip.ts";

export const GATEWAY_VERSION = 1;
/** Bytes of one connection each side may send before the other grants more. */
export const GATEWAY_WINDOW = 262_144;
/** The most bytes one `data` frame carries. */
export const GATEWAY_CHUNK = 65_536;
/** What the other end of a relay's port posts in place of a frame when its way to the gateway is gone. */
export const GATEWAY_DOWN = "down";
/** The guest's name server: an address of `eth0`'s network that only the relay answers for. */
export const RESOLVER_ADDRESS = "10.0.2.3";
/** A datagram with its address is at most this long after the header. */
const MAX_BODY = GATEWAY_CHUNK + 32;
/** The longest frame, its kind and id included. */
export const MAX_FRAME = 5 + MAX_BODY;

const KIND = Object.freeze({
  open: 1,
  data: 2,
  end: 3,
  reset: 4,
  credit: 5,
  resolve: 6,
  datagram: 7,
  hello: 16,
  opened: 17,
  failed: 18,
  resolved: 19
});

/** Why a connection was not made, by its number in a `failed` frame. */
export const GATEWAY_FAILURES = ["refused", "no-route", "no-host", "timed-out", "policy", "limit"] as const;
export type GatewayFailure = (typeof GATEWAY_FAILURES)[number];

/** How a lookup went: `none` is a name that does not exist or that the policy closes. */
export const LOOKUP_RESULTS = ["found", "none", "failed"] as const;
export type LookupResult = (typeof LOOKUP_RESULTS)[number];

export type Endpoint = { readonly ip: Ip; readonly port: number };

export type GatewayFrame =
  /** Relay to gateway: connect to `to`. Answered by `opened` or `failed`. */
  | { readonly kind: "open"; readonly id: number; readonly to: Endpoint }
  | { readonly kind: "data"; readonly id: number; readonly bytes: Uint8Array }
  /** The sender's last byte. */
  | { readonly kind: "end"; readonly id: number }
  | { readonly kind: "reset"; readonly id: number }
  | { readonly kind: "credit"; readonly id: number; readonly bytes: number }
  /** Relay to gateway: the addresses of `name`. Answered by `resolved`. */
  | { readonly kind: "resolve"; readonly id: number; readonly name: string }
  /** To `peer` or from it; the id is the guest's port. */
  | { readonly kind: "datagram"; readonly id: number; readonly peer: Endpoint; readonly bytes: Uint8Array }
  /** The gateway's first frame: the version it speaks, and whether it has a way to IPv6. */
  | { readonly kind: "hello"; readonly id: number; readonly v6: boolean }
  | { readonly kind: "opened"; readonly id: number }
  | { readonly kind: "failed"; readonly id: number; readonly reason: GatewayFailure }
  | {
      readonly kind: "resolved";
      readonly id: number;
      readonly result: LookupResult;
      readonly addresses: readonly Ip[];
    };

const text = new TextDecoder("utf-8", { fatal: true });
const utf8 = new TextEncoder();

function endpointBytes({ ip, port }: Endpoint): number[] {
  return [ip.byteLength === 4 ? 4 : 6, port >> 8, port & 0xff, ...ip];
}

function body(frame: GatewayFrame): readonly [head: readonly number[], rest?: Uint8Array] {
  switch (frame.kind) {
    case "open":
      return [endpointBytes(frame.to)];
    case "data":
      return [[], frame.bytes];
    case "credit":
      return [[frame.bytes & 0xff, (frame.bytes >> 8) & 0xff, (frame.bytes >> 16) & 0xff, frame.bytes >>> 24]];
    case "resolve":
      return [[], utf8.encode(frame.name)];
    case "datagram":
      return [endpointBytes(frame.peer), frame.bytes];
    case "hello":
      return [[frame.v6 ? 1 : 0]];
    case "failed":
      return [[GATEWAY_FAILURES.indexOf(frame.reason)]];
    case "resolved":
      return [
        [LOOKUP_RESULTS.indexOf(frame.result), ...frame.addresses.flatMap((ip) => [ip.byteLength === 4 ? 4 : 6, ...ip])]
      ];
    case "end":
    case "reset":
    case "opened":
      return [[]];
    default: {
      const exhaustive: never = frame;
      throw new TypeError(`unknown gateway frame ${JSON.stringify(exhaustive)}`);
    }
  }
}

export function encodeFrame(frame: GatewayFrame): Uint8Array<ArrayBuffer> {
  const [head, rest] = body(frame);
  const out = new Uint8Array(5 + head.length + (rest?.byteLength ?? 0));
  out[0] = KIND[frame.kind];
  new DataView(out.buffer).setUint32(1, frame.id, true);
  out.set(head, 5);
  if (rest !== undefined) out.set(rest, 5 + head.length);
  return out;
}

function fail(what: string): never {
  throw new TypeError(`gateway frame: ${what}`);
}

/** The address at the start of `bytes` and what follows it. */
function readEndpoint(bytes: Uint8Array): { readonly endpoint: Endpoint; readonly rest: Uint8Array } {
  const length = bytes[0] === 4 ? 4 : bytes[0] === 6 ? 16 : fail("an address of no family");
  if (bytes.byteLength < 3 + length) fail("an address cut short");
  return {
    endpoint: { ip: bytes.slice(3, 3 + length), port: ((bytes[1] ?? 0) << 8) | (bytes[2] ?? 0) },
    rest: bytes.subarray(3 + length)
  };
}

function readAddresses(bytes: Uint8Array): Ip[] {
  const addresses: Ip[] = [];
  for (let at = 0; at < bytes.byteLength;) {
    const length = bytes[at] === 4 ? 4 : bytes[at] === 6 ? 16 : fail("an address of no family");
    if (at + 1 + length > bytes.byteLength) fail("an address cut short");
    addresses.push(bytes.slice(at + 1, at + 1 + length));
    at += 1 + length;
  }
  return addresses;
}

/** @throws a `TypeError` for anything that is not one whole frame. */
export function decodeFrame(bytes: Uint8Array): GatewayFrame {
  if (bytes.byteLength < 5) fail("shorter than its header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const id = view.getUint32(1, true);
  const rest = bytes.subarray(5);
  if (rest.byteLength > MAX_BODY) fail("longer than any frame");
  const empty = <T>(frame: T): T => (rest.byteLength === 0 ? frame : fail("bytes after the end"));
  switch (bytes[0]) {
    case KIND.open: {
      const { endpoint, rest: more } = readEndpoint(rest);
      return more.byteLength === 0 ? { kind: "open", id, to: endpoint } : fail("bytes after the end");
    }
    case KIND.data:
      if (rest.byteLength === 0 || rest.byteLength > GATEWAY_CHUNK) fail("data of a wrong length");
      return { kind: "data", id, bytes: rest };
    case KIND.end:
      return empty({ kind: "end", id });
    case KIND.reset:
      return empty({ kind: "reset", id });
    case KIND.credit:
      if (rest.byteLength !== 4) fail("credit of a wrong length");
      return { kind: "credit", id, bytes: view.getUint32(5, true) };
    case KIND.resolve:
      if (rest.byteLength === 0 || rest.byteLength > 255) fail("a name of a wrong length");
      return { kind: "resolve", id, name: text.decode(rest) };
    case KIND.datagram: {
      if (id === 0 || id > 65_535) fail("a datagram of no port");
      const { endpoint, rest: data } = readEndpoint(rest);
      return { kind: "datagram", id, peer: endpoint, bytes: data };
    }
    case KIND.hello:
      if (rest.byteLength !== 1) fail("hello of a wrong length");
      return { kind: "hello", id, v6: rest[0] === 1 };
    case KIND.opened:
      return empty({ kind: "opened", id });
    case KIND.failed: {
      const reason = GATEWAY_FAILURES[rest[0] ?? -1];
      if (rest.byteLength !== 1 || reason === undefined) fail("a failure of no kind");
      return { kind: "failed", id, reason };
    }
    case KIND.resolved: {
      const result = LOOKUP_RESULTS[rest[0] ?? -1];
      if (result === undefined) fail("a lookup result of no kind");
      return { kind: "resolved", id, result, addresses: readAddresses(rest.subarray(1)) };
    }
    default:
      return fail(`unknown kind ${String(bytes[0])}`);
  }
}

/** The address of `endpoint` as socket calls have it. */
export const endpointAddress = ({ ip, port }: Endpoint) => socketAddress(ip, port);
