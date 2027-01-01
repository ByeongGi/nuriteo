import { decodeSockaddr, encodeSockaddr } from "../../../protocol/src/sys/socket.ts";
import type { SockAddr } from "../../../protocol/src/sys/socket.ts";

/** An IP address as its 4 or 16 bytes. */
export type Ip = Uint8Array;

const V4_AT = 4;
const V6_AT = 8;

/** The bytes of an address in text, or `undefined` when it is none. */
export function parseIp(text: string): Ip | undefined {
  try {
    return text.includes(":")
      ? encodeSockaddr({ family: "inet6", address: text, port: 0 }).slice(V6_AT, V6_AT + 16)
      : encodeSockaddr({ family: "inet", address: text, port: 0 }).slice(V4_AT, V4_AT + 4);
  } catch {
    return undefined;
  }
}

/** The socket address of `ip` at `port`. */
export function socketAddress(ip: Ip, port: number): Exclude<SockAddr, { family: "unix" }> {
  const v6 = ip.byteLength === 16;
  const bytes = encodeSockaddr(
    v6 ? { family: "inet6", address: "::", port } : { family: "inet", address: "0.0.0.0", port }
  );
  bytes.set(ip, v6 ? V6_AT : V4_AT);
  const decoded = decodeSockaddr(bytes);
  if (decoded.family === "unix") throw new TypeError("an IP address decoded as a Unix one");
  return decoded;
}

export function formatIp(ip: Ip): string {
  return socketAddress(ip, 0).address;
}

/** IPv4 in an IPv4-mapped IPv6 address, or the address as it is: one host has one form. */
export function canonicalIp(ip: Ip): Ip {
  const mapped =
    ip.byteLength === 16 && ip.subarray(0, 10).every((byte) => byte === 0) && ip[10] === 0xff && ip[11] === 0xff;
  return mapped ? ip.slice(12) : ip;
}

/** Whether the first `length` bits of `ip` are those of `network`, of the same family. */
export function inPrefix(ip: Ip, network: Ip, length: number): boolean {
  if (ip.byteLength !== network.byteLength) return false;
  const whole = length >> 3;
  for (let at = 0; at < whole; at += 1) if (ip[at] !== network[at]) return false;
  const rest = length & 7;
  if (rest === 0) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return ((ip[whole] ?? 0) & mask) === ((network[whole] ?? 0) & mask);
}
