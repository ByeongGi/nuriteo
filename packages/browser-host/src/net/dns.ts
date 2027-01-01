/**
 * The name server a guest sees when its kernel has a network gateway: it reads a query of the
 * guest's C library and answers from a lookup the gateway makes. It knows addresses alone.
 */
import type { Ip } from "./ip.ts";
import type { LookupResult } from "./gateway-wire.ts";

const TYPE = Object.freeze({ A: 1, PTR: 12, AAAA: 28, OPT: 41 });
const CLASS_IN = 1;
const RCODE = Object.freeze({ ok: 0, format: 1, failure: 2, noName: 3, notImplemented: 4 });
const HEADER = 12;
/** What a client that says nothing of its own takes over UDP. */
const PLAIN_LIMIT = 512;
const EDNS_LIMIT = 4096;
/** Short, for the gateway lets a session connect by name only while its lookup is recent. */
const TTL_SECONDS = 30;

export type Query = {
  readonly id: number;
  /** The name as the question has it, without the last dot. */
  readonly name: string;
  readonly type: number;
  /** The question as it came, to be repeated in the answer. */
  readonly question: Uint8Array;
  readonly recursion: boolean;
  /** The longest answer the client takes over UDP. */
  readonly limit: number;
  readonly edns: boolean;
};

/** One question of a standard query, or `undefined` for bytes that are none. */
export function parseQuery(message: Uint8Array): Query | undefined {
  if (message.byteLength < HEADER) return undefined;
  const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
  const flags = view.getUint16(2);
  // A response, another operation than QUERY, or not one question.
  if ((flags & 0xf800) !== 0 || view.getUint16(4) !== 1) return undefined;
  const labels: string[] = [];
  let at = HEADER;
  for (;;) {
    const length = message[at];
    if (length === undefined || length > 63 || at + 1 + length > message.byteLength) return undefined;
    at += 1;
    if (length === 0) break;
    labels.push(String.fromCharCode(...message.subarray(at, at + length)));
    at += length;
  }
  if (at + 4 > message.byteLength || at - HEADER > 255) return undefined;
  const type = view.getUint16(at);
  if (view.getUint16(at + 2) !== CLASS_IN) return undefined;
  const question = message.slice(HEADER, at + 4);
  at += 4;
  // EDNS: an OPT record of the root's, whose class is the size the client takes.
  const edns =
    view.getUint16(6) === 0 &&
    view.getUint16(8) === 0 &&
    view.getUint16(10) > 0 &&
    at + 11 <= message.byteLength &&
    message[at] === 0 &&
    view.getUint16(at + 1) === TYPE.OPT;
  const limit = edns ? Math.min(Math.max(view.getUint16(at + 3), PLAIN_LIMIT), EDNS_LIMIT) : PLAIN_LIMIT;
  return {
    id: view.getUint16(0),
    name: labels.join("."),
    type,
    question,
    recursion: (flags & 0x100) !== 0,
    limit,
    edns
  };
}

/** Whether the answer needs the gateway's lookup. */
export const asksForAddress = (query: Query): boolean => query.type === TYPE.A || query.type === TYPE.AAAA;

/**
 * The answer to `query`. One longer than `limit` is cut to none with the bit that says so, and the
 * client asks again over TCP. A reverse lookup finds no name; other types are not implemented,
 * which is not the same as there being no such record.
 */
export function answer(
  query: Query,
  lookup: { readonly result: LookupResult; readonly addresses: readonly Ip[] } | undefined,
  limit: number
): Uint8Array<ArrayBuffer> {
  const size = query.type === TYPE.A ? 4 : 16;
  const addresses = lookup === undefined ? [] : lookup.addresses.filter((ip) => ip.byteLength === size);
  const rcode =
    lookup === undefined
      ? query.type === TYPE.PTR
        ? RCODE.noName
        : RCODE.notImplemented
      : lookup.result === "found"
        ? RCODE.ok
        : lookup.result === "none"
          ? RCODE.noName
          : RCODE.failure;
  const opt = query.edns ? 11 : 0;
  const whole = HEADER + query.question.byteLength + addresses.length * (12 + size) + opt;
  const cut = whole > limit;
  const records = cut ? [] : addresses;
  const out = new Uint8Array(HEADER + query.question.byteLength + records.length * (12 + size) + opt);
  const view = new DataView(out.buffer);
  view.setUint16(0, query.id);
  // Response, recursion available; truncated and recursion desired as they are.
  view.setUint16(2, 0x8080 | (cut ? 0x200 : 0) | (query.recursion ? 0x100 : 0) | rcode);
  view.setUint16(4, 1);
  view.setUint16(6, records.length);
  view.setUint16(10, query.edns ? 1 : 0);
  out.set(query.question, HEADER);
  let at = HEADER + query.question.byteLength;
  for (const ip of records) {
    // The name is the question's.
    view.setUint16(at, 0xc000 | HEADER);
    view.setUint16(at + 2, query.type);
    view.setUint16(at + 4, CLASS_IN);
    view.setUint32(at + 6, TTL_SECONDS);
    view.setUint16(at + 10, size);
    out.set(ip, at + 12);
    at += 12 + size;
  }
  if (query.edns) {
    view.setUint16(at + 1, TYPE.OPT);
    view.setUint16(at + 3, EDNS_LIMIT);
  }
  return out;
}
