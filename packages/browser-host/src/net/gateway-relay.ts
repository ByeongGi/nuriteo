/**
 * The kernel worker's end of the network gateway (docs/design/network.md): it carries the guest's
 * connections and datagrams outside the kernel as frames over a port, and is the name server the
 * guest's /etc/resolv.conf names. What the guest may reach is the gateway's to say, not this
 * file's: whoever owns the guest may own the worker too.
 */
import { ERRNO } from "../../../protocol/src/syscall-abi.ts";
import type { SockAddr } from "../../../protocol/src/sys/socket.ts";
import type { KernelNet, NetRelay } from "../kernel/kernel-host.ts";
import { answer, asksForAddress, parseQuery } from "./dns.ts";
import type { Query } from "./dns.ts";
import { hostName } from "./gateway-policy.ts";
import {
  decodeFrame,
  encodeFrame,
  endpointAddress,
  GATEWAY_CHUNK,
  GATEWAY_DOWN,
  GATEWAY_WINDOW,
  RESOLVER_ADDRESS
} from "./gateway-wire.ts";
import type { Endpoint, GatewayFailure, GatewayFrame } from "./gateway-wire.ts";
import { canonicalIp, inPrefix, parseIp } from "./ip.ts";
import type { Ip } from "./ip.ts";

const DNS_PORT = 53;

const FAILURE_ERRNO: Readonly<Record<GatewayFailure, number>> = Object.freeze({
  refused: ERRNO.ECONNREFUSED,
  "no-route": ERRNO.ENETUNREACH,
  "no-host": ERRNO.EHOSTUNREACH,
  "timed-out": ERRNO.ETIMEDOUT,
  policy: ERRNO.EACCES,
  limit: ERRNO.ENOBUFS
});

/** Credit is given back in parts of the window, so that small reads do not cost a frame each. */
const CREDIT_STEP = GATEWAY_WINDOW / 4;

/**
 * The addresses Node's layer gives names when the kernel has the fetch relay (bindings/cares.ts):
 * they stand for a name and reach nothing, so a connection to one is the fetch relay's.
 */
const SYNTHETIC: readonly (readonly [Ip, number])[] = [
  [parseIp("198.18.0.0") ?? new Uint8Array(4), 15],
  [parseIp("fd6e:7572:6974:6f00::") ?? new Uint8Array(16), 64]
];

type Connection = {
  readonly conn: number;
  /** Bytes the gateway still takes. */
  credit: number;
  /** Bytes of the remote end the guest's buffer had no room for, in order. */
  readonly incoming: Uint8Array[];
  queued: number;
  /** Bytes the guest took that the gateway has no credit for yet. */
  owed: number;
  /** The guest's stream ended, and the remote end's. */
  sentEnd: boolean;
  gotEnd: boolean;
  toldEnd: boolean;
};

/** A guest's connection to the name server, for answers too long for a datagram. */
type DnsStream = {
  readonly conn: number;
  pending: Uint8Array;
  out: Uint8Array;
  /** Queries whose answers are not in `out` yet. */
  waiting: number;
  ended: boolean;
  toldEnd: boolean;
};

type Lookup = Extract<GatewayFrame, { kind: "resolved" }>;
const NO_SUCH_NAME = { result: "none", addresses: [] } as const;

const join = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left);
  out.set(right, left.byteLength);
  return out;
};

function endpointOf(addr: SockAddr): Endpoint | undefined {
  if (addr.family === "unix") return undefined;
  const ip = parseIp(addr.address);
  return ip === undefined ? undefined : { ip: canonicalIp(ip), port: addr.port };
}

export class GatewayRelay implements NetRelay {
  readonly #net: KernelNet;
  readonly #port: MessagePort;
  /** The relay of connections to synthetic addresses. */
  readonly #names: NetRelay | undefined;
  readonly #connections = new Map<number, Connection>();
  readonly #streams = new Map<number, DnsStream>();
  /** Lookups under way, by frame id and by name: a C library asks for both families at once. */
  readonly #lookups = new Map<number, { readonly name: string; readonly done: (lookup: Lookup) => void }>();
  readonly #asked = new Map<string, Promise<Lookup>>();
  #lastLookup = 0;
  /** The gateway says so in its first frame, which a guest's first lookup brings. */
  #v6 = false;

  constructor(net: KernelNet, port: MessagePort, names?: NetRelay) {
    this.#net = net;
    this.#port = port;
    this.#names = names;
    port.addEventListener("message", (event: MessageEvent<unknown>) => this.#message(event.data));
    port.start();
  }

  /** Connections this relay still holds, for leak checks. */
  get open(): number {
    return this.#connections.size + this.#streams.size;
  }

  connect(conn: number, addr: SockAddr): number {
    const to = endpointOf(addr);
    if (to === undefined) return ERRNO.ECONNREFUSED;
    if (this.#names !== undefined && SYNTHETIC.some(([network, length]) => inPrefix(to.ip, network, length)))
      return this.#names.connect(conn, addr);
    if (isResolver(to)) {
      if (to.port !== DNS_PORT) return ERRNO.ECONNREFUSED;
      this.#streams.set(conn, {
        conn,
        pending: new Uint8Array(0),
        out: new Uint8Array(0),
        waiting: 0,
        ended: false,
        toldEnd: false
      });
      // The kernel is mid-call here.
      queueMicrotask(() => this.#net.connected(conn));
      return 0;
    }
    if (to.ip.byteLength === 16 && !this.#v6) return ERRNO.ENETUNREACH;
    this.#connections.set(conn, {
      conn,
      credit: GATEWAY_WINDOW,
      incoming: [],
      queued: 0,
      owed: 0,
      sentEnd: false,
      gotEnd: false,
      toldEnd: false
    });
    this.#send({ kind: "open", id: conn, to });
    return 0;
  }

  sendReady(conn: number): void {
    const c = this.#connections.get(conn);
    if (c !== undefined) return c.sentEnd ? this.#settle(c) : this.#pump(c);
    const stream = this.#streams.get(conn);
    if (stream !== undefined) return this.#readStream(stream);
    this.#names?.sendReady(conn);
  }

  recvReady(conn: number): void {
    const c = this.#connections.get(conn);
    if (c !== undefined) return this.#flush(c);
    const stream = this.#streams.get(conn);
    if (stream !== undefined) return this.#writeStream(stream);
    this.#names?.recvReady(conn);
  }

  reset(conn: number): void {
    if (this.#connections.delete(conn)) return this.#send({ kind: "reset", id: conn });
    if (!this.#streams.delete(conn)) this.#names?.reset(conn);
  }

  routes(family: "inet" | "inet6"): boolean {
    return family === "inet" || this.#v6;
  }

  datagram(port: number, dest: SockAddr, data: Uint8Array): void {
    const peer = endpointOf(dest);
    if (peer === undefined) return;
    if (!isResolver(peer)) return this.#send({ kind: "datagram", id: port, peer, bytes: data });
    const query = peer.port === DNS_PORT ? parseQuery(data) : undefined;
    if (query !== undefined)
      void this.#answer(query, query.limit).then((reply) => this.#net.datagram(port, dest, reply));
  }

  #send(frame: GatewayFrame): void {
    const bytes = encodeFrame(frame);
    this.#port.postMessage(bytes.buffer, [bytes.buffer]);
  }

  #message(message: unknown): void {
    if (message === GATEWAY_DOWN) return this.#down();
    if (!(message instanceof ArrayBuffer)) throw new TypeError("the gateway's port carries frames alone");
    const frame = decodeFrame(new Uint8Array(message));
    if (frame.kind === "hello") {
      this.#v6 = frame.v6;
      return;
    }
    if (frame.kind === "datagram") return this.#net.datagram(frame.id, endpointAddress(frame.peer), frame.bytes);
    if (frame.kind === "resolved") {
      const lookup = this.#lookups.get(frame.id);
      this.#lookups.delete(frame.id);
      return lookup?.done(frame);
    }
    const c = this.#connections.get(frame.id);
    // One the guest gave up; the gateway hears of it in a frame that is on its way.
    if (c === undefined) return;
    switch (frame.kind) {
      case "opened":
        return this.#net.connected(c.conn);
      case "failed":
        this.#connections.delete(c.conn);
        return this.#net.failed(c.conn, FAILURE_ERRNO[frame.reason]);
      case "data":
        if (c.queued + frame.bytes.byteLength > GATEWAY_WINDOW) return this.#abort(c);
        // A guest that closed its socket, and did not only end its side, takes no more: as on
        // Linux, what still comes is answered with a reset.
        if (c.sentEnd && this.#closed(c.conn)) return this.#abort(c);
        c.incoming.push(frame.bytes);
        c.queued += frame.bytes.byteLength;
        return this.#flush(c);
      case "end":
        c.gotEnd = true;
        return this.#flush(c);
      case "reset":
        this.#connections.delete(c.conn);
        return this.#net.reset(c.conn);
      case "credit":
        c.credit += frame.bytes;
        return this.#pump(c);
      case "open":
      case "resolve":
        throw new TypeError(`the gateway sent ${frame.kind}, which only a relay does`);
      default: {
        const exhaustive: never = frame;
        throw new TypeError(`unhandled gateway frame ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  /** The way to the gateway is gone, and with it every connection; the next frame asks for a new one. */
  #down(): void {
    const connections = [...this.#connections.keys()];
    this.#connections.clear();
    for (const conn of connections) {
      // One of the two applies: a connection being made fails, one that is up is reset.
      this.#net.failed(conn, ERRNO.ENETUNREACH);
      this.#net.reset(conn);
    }
    const lookups = [...this.#lookups];
    this.#lookups.clear();
    for (const [id, { done }] of lookups) done({ kind: "resolved", id, result: "failed", addresses: [] });
  }

  #abort(c: Connection): void {
    this.#connections.delete(c.conn);
    this.#net.reset(c.conn);
    this.#send({ kind: "reset", id: c.conn });
  }

  /** Sends what the guest wrote, as far as the gateway's credit goes. */
  #pump(c: Connection): void {
    while (!c.sentEnd) {
      const out = this.#net.take(c.conn, Math.min(c.credit, GATEWAY_CHUNK));
      if (out === undefined) return this.#abort(c);
      if (out.data.byteLength > 0) {
        c.credit -= out.data.byteLength;
        this.#send({ kind: "data", id: c.conn, bytes: out.data });
      }
      if (out.fin) {
        c.sentEnd = true;
        this.#send({ kind: "end", id: c.conn });
        return this.#settle(c);
      }
      if (out.data.byteLength === 0) return;
    }
  }

  /** Gives the guest what came, as far as its buffer goes, and the gateway credit for it. */
  #flush(c: Connection): void {
    for (let head = c.incoming[0]; head !== undefined; head = c.incoming[0]) {
      const taken = this.#net.give(c.conn, head);
      c.queued -= taken;
      c.owed += taken;
      if (taken < head.byteLength) {
        c.incoming[0] = head.subarray(taken);
        break;
      }
      c.incoming.shift();
    }
    if (c.owed >= CREDIT_STEP && !c.gotEnd) {
      this.#send({ kind: "credit", id: c.conn, bytes: c.owed });
      c.owed = 0;
    }
    if (c.gotEnd && !c.toldEnd && c.incoming.length === 0) {
      c.toldEnd = true;
      this.#net.closed(c.conn);
      this.#settle(c);
    }
  }

  /** Forgets a connection whose streams both ended once the guest has closed its socket. */
  #settle(c: Connection): void {
    if (c.sentEnd && c.toldEnd && this.#closed(c.conn)) this.#connections.delete(c.conn);
  }

  /** Whether the guest closed a socket whose stream it ended: the kernel then tells the end once more, and no more. */
  #closed(conn: number): boolean {
    return this.#net.take(conn, 0) === undefined || this.#net.take(conn, 0) === undefined;
  }

  #lookup(name: string): Promise<Lookup> {
    const asked = this.#asked.get(name);
    if (asked !== undefined) return asked;
    this.#lastLookup = (this.#lastLookup + 1) >>> 0;
    const id = this.#lastLookup;
    const lookup = new Promise<Lookup>((done) => {
      this.#lookups.set(id, { name, done });
      this.#send({ kind: "resolve", id, name });
    }).finally(() => this.#asked.delete(name));
    this.#asked.set(name, lookup);
    return lookup;
  }

  async #answer(query: Query, limit: number): Promise<Uint8Array> {
    if (!asksForAddress(query)) return answer(query, undefined, limit);
    // A name of DNS may hold any byte; one that is no host name has no address, and is not asked for.
    const name = hostName(query.name);
    return answer(query, name === undefined ? NO_SUCH_NAME : await this.#lookup(name), limit);
  }

  /** Queries over TCP: each has its length before it, and so has each answer. */
  #readStream(stream: DnsStream): void {
    for (let more = !stream.ended; more;) {
      const out = this.#net.take(stream.conn, GATEWAY_CHUNK);
      if (out === undefined) break;
      stream.pending = join(stream.pending, out.data);
      stream.ended = out.fin;
      more = out.data.byteLength > 0 && !out.fin;
      for (;;) {
        const length = ((stream.pending[0] ?? 0) << 8) | (stream.pending[1] ?? 0);
        if (stream.pending.byteLength < 2 || stream.pending.byteLength < 2 + length) break;
        const query = parseQuery(stream.pending.subarray(2, 2 + length));
        stream.pending = stream.pending.slice(2 + length);
        if (query === undefined) {
          this.#streams.delete(stream.conn);
          return this.#net.reset(stream.conn);
        }
        stream.waiting += 1;
        void this.#answer(query, 65_535).then((reply) => {
          stream.waiting -= 1;
          stream.out = join(stream.out, join(new Uint8Array([reply.byteLength >> 8, reply.byteLength & 0xff]), reply));
          this.#writeStream(stream);
        });
      }
    }
    this.#writeStream(stream);
  }

  #writeStream(stream: DnsStream): void {
    if (!this.#streams.has(stream.conn)) return;
    if (stream.out.byteLength > 0) stream.out = stream.out.slice(this.#net.give(stream.conn, stream.out));
    if (!stream.ended || stream.waiting > 0 || stream.out.byteLength > 0) return;
    if (!stream.toldEnd) {
      stream.toldEnd = true;
      this.#net.closed(stream.conn);
    }
    if (this.#closed(stream.conn)) this.#streams.delete(stream.conn);
  }
}

const RESOLVER_IP = parseIp(RESOLVER_ADDRESS) ?? new Uint8Array(4);

function isResolver({ ip }: Endpoint): boolean {
  return inPrefix(ip, RESOLVER_IP, 32);
}
