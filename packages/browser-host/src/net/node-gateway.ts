/**
 * The network gateway for a kernel in Node, for tests and command-line use: the frames of
 * net/gateway-wire.ts answered with Node's own sockets, under the policy and the limits Core applies
 * to a browser's kernel (docs/design/network.md). Node only: import it where `node:net` is there.
 */
import dgram from "node:dgram";
import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";

import { hostName, mayResolve, mayReveal, parseGatewayPolicy, refuses } from "./gateway-policy.ts";
import type { GatewayPolicy, GatewayRules, Protocol } from "./gateway-policy.ts";
import { decodeFrame, encodeFrame, GATEWAY_CHUNK, GATEWAY_VERSION, GATEWAY_WINDOW } from "./gateway-wire.ts";
import type { Endpoint, GatewayFailure, GatewayFrame } from "./gateway-wire.ts";
import { canonicalIp, formatIp, parseIp } from "./ip.ts";

export type GatewayLimits = {
  /** Connections, and datagram peers, open at once. */
  readonly connections: number;
  readonly connectMs: number;
  /** A connection or datagram peer that moves no byte for this long is closed. */
  readonly idleMs: number;
  /** Bytes in both directions over the session; what is past it is refused. */
  readonly bytes: number;
};

export const DEFAULT_GATEWAY_LIMITS: GatewayLimits = Object.freeze({
  connections: 64,
  connectMs: 10_000,
  idleMs: 300_000,
  bytes: 4 * 1024 ** 3
});

/** What the gateway did, for the operator: where to and how much, and nothing of what was in it. */
export type GatewayEvent = {
  readonly what: "connect" | "close" | "refuse" | "resolve" | "datagrams";
  readonly target: string;
  readonly detail?: string;
  readonly sent?: number;
  readonly received?: number;
};

export type NodeGatewayOptions = {
  readonly rules: GatewayRules;
  readonly limits?: Partial<GatewayLimits>;
  /** Looks a name up; the system's resolver without it. A name that does not exist gives no address. */
  readonly resolve?: (name: string) => Promise<readonly string[]>;
  /**
   * Where an address the policy let through is reached: for tests, whose servers stand in for
   * addresses elsewhere. Without it, and always in Core, that is the address itself.
   */
  readonly route?: (to: Endpoint) => { readonly host: string; readonly port: number };
  readonly onEvent?: (event: GatewayEvent) => void;
};

/** The end of the port the kernel does not hold. */
type FramePort = {
  postMessage(message: unknown, transfer?: readonly ArrayBuffer[]): void;
  on(event: "message", listener: (message: unknown) => void): unknown;
  close(): void;
};

type Tunnel = {
  readonly socket: net.Socket;
  readonly target: string;
  /** Bytes the relay still takes. */
  credit: number;
  /** Bytes the relay may still send: what it was granted and has not used. */
  granted: number;
  opened: boolean;
  sent: number;
  received: number;
};

type Flow = {
  readonly socket: dgram.Socket;
  readonly target: string;
  timer: NodeJS.Timeout;
  sent: number;
  received: number;
};

/** A name is forgotten this long after its last lookup; a connection by it then needs a new one. */
const NAME_MS = 10 * 60_000;
const MAX_ADDRESSES = 32;

const FAILURES: Readonly<Record<string, GatewayFailure>> = {
  ECONNREFUSED: "refused",
  ECONNRESET: "refused",
  ENETUNREACH: "no-route",
  EADDRNOTAVAIL: "no-route",
  EAFNOSUPPORT: "no-route",
  EHOSTUNREACH: "no-host",
  ETIMEDOUT: "timed-out"
};

async function systemResolve(name: string): Promise<readonly string[]> {
  try {
    return (await dns.lookup(name, { all: true, verbatim: true })).map(({ address }) => address);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTFOUND") return [];
    throw error;
  }
}

const shown = ({ ip, port }: Endpoint): string =>
  ip.byteLength === 4 ? `${formatIp(ip)}:${port}` : `[${formatIp(ip)}]:${port}`;

export class NodeGateway {
  readonly #port: FramePort;
  readonly #policy: GatewayPolicy;
  readonly #limits: GatewayLimits;
  readonly #resolve: (name: string) => Promise<readonly string[]>;
  readonly #onEvent: (event: GatewayEvent) => void;
  readonly #route: NonNullable<NodeGatewayOptions["route"]>;
  readonly #tunnels = new Map<number, Tunnel>();
  readonly #flows = new Map<string, Flow>();
  /** The names whose lookups gave an address, and when each was last looked up. */
  readonly #names = new Map<string, Map<string, number>>();
  #bytes = 0;
  #closed = false;

  constructor(port: FramePort, options: NodeGatewayOptions) {
    this.#port = port;
    this.#policy = parseGatewayPolicy(options.rules);
    this.#limits = { ...DEFAULT_GATEWAY_LIMITS, ...options.limits };
    this.#resolve = options.resolve ?? systemResolve;
    this.#route = options.route ?? (({ ip, port: to }) => ({ host: formatIp(ip), port: to }));
    this.#onEvent = options.onEvent ?? (() => undefined);
    port.on("message", (message) => {
      if (message instanceof ArrayBuffer) this.#frame(decodeFrame(new Uint8Array(message)));
    });
    const v6 = this.#interfaces().some(
      (address) => address.family === "IPv6" && !address.internal && !/^fe80/iu.test(address.address)
    );
    this.#send({ kind: "hello", id: GATEWAY_VERSION, v6 });
  }

  /** Connections and datagram peers open now. */
  get open(): number {
    return this.#tunnels.size + this.#flows.size;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const { socket } of this.#tunnels.values()) socket.destroy();
    for (const key of [...this.#flows.keys()]) this.#endFlow(key);
    this.#port.close();
  }

  #interfaces(): os.NetworkInterfaceInfo[] {
    return Object.values(os.networkInterfaces()).flatMap((addresses) => addresses ?? []);
  }

  #send(frame: GatewayFrame): void {
    if (this.#closed) return;
    const { buffer } = encodeFrame(frame);
    this.#port.postMessage(buffer, [buffer]);
  }

  #frame(frame: GatewayFrame): void {
    switch (frame.kind) {
      case "open":
        return this.#connect(frame.id, { ip: canonicalIp(frame.to.ip), port: frame.to.port });
      case "data": {
        const tunnel = this.#tunnels.get(frame.id);
        if (tunnel === undefined) return;
        const { byteLength } = frame.bytes;
        if (byteLength > tunnel.granted || !this.#counts(byteLength)) return this.#reset(frame.id, tunnel);
        tunnel.granted -= byteLength;
        tunnel.sent += byteLength;
        tunnel.socket.write(frame.bytes, () => {
          tunnel.granted += byteLength;
          if (this.#tunnels.get(frame.id) === tunnel) this.#send({ kind: "credit", id: frame.id, bytes: byteLength });
        });
        return;
      }
      case "end":
        this.#tunnels.get(frame.id)?.socket.end();
        return;
      case "reset": {
        const tunnel = this.#tunnels.get(frame.id);
        this.#tunnels.delete(frame.id);
        tunnel?.socket.resetAndDestroy();
        return;
      }
      case "credit": {
        const tunnel = this.#tunnels.get(frame.id);
        if (tunnel === undefined) return;
        tunnel.credit += frame.bytes;
        return this.#pump(frame.id, tunnel);
      }
      case "resolve":
        void this.#lookUp(frame.id, frame.name);
        return;
      case "datagram":
        return this.#datagram(frame.id, { ip: canonicalIp(frame.peer.ip), port: frame.peer.port }, frame.bytes);
      case "hello":
      case "opened":
      case "failed":
      case "resolved":
        throw new TypeError(`a relay sent ${frame.kind}, which only a gateway does`);
      default: {
        const exhaustive: never = frame;
        throw new TypeError(`unhandled gateway frame ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  /** Counts bytes that moved; false once the session has had all it may. */
  #counts(bytes: number): boolean {
    this.#bytes += bytes;
    return this.#bytes <= this.#limits.bytes;
  }

  /** Why `to` is closed to the guest, asked with the address that is connected to next. */
  #refusal(protocol: Protocol, to: Endpoint): GatewayFailure | undefined {
    const address = formatIp(to.ip);
    const since = performance.now() - NAME_MS;
    const known = [...(this.#names.get(address) ?? [])].filter(([, at]) => at > since).map(([name]) => name);
    // To connect to the unspecified address is to connect to this machine.
    const own = to.ip.every((byte) => byte === 0) || this.#interfaces().some((mine) => mine.address === address);
    const refused = refuses(this.#policy, protocol, to.ip, to.port, known, own);
    const limited =
      this.#tunnels.size + this.#flows.size >= this.#limits.connections || this.#bytes >= this.#limits.bytes;
    if (refused === undefined && !limited) return undefined;
    this.#onEvent({ what: "refuse", target: shown(to), detail: refused ?? "limit" });
    return refused === undefined ? "limit" : "policy";
  }

  #connect(id: number, to: Endpoint): void {
    if (this.#tunnels.has(id)) return;
    const refusal = this.#refusal("tcp", to);
    if (refusal !== undefined) return this.#send({ kind: "failed", id, reason: refusal });
    // An address and not a name: what was checked is what is connected to.
    const socket = net.connect({ ...this.#route(to), allowHalfOpen: true });
    const tunnel: Tunnel = {
      socket,
      target: shown(to),
      credit: GATEWAY_WINDOW,
      granted: GATEWAY_WINDOW,
      opened: false,
      sent: 0,
      received: 0
    };
    this.#tunnels.set(id, tunnel);
    socket.setNoDelay(true);
    socket.setTimeout(this.#limits.connectMs);
    const mine = (): boolean => this.#tunnels.get(id) === tunnel;
    const fail = (reason: GatewayFailure): void => {
      if (mine()) {
        this.#tunnels.delete(id);
        this.#send(tunnel.opened ? { kind: "reset", id } : { kind: "failed", id, reason });
      }
      socket.destroy();
    };
    socket.on("connect", () => {
      tunnel.opened = true;
      socket.setTimeout(this.#limits.idleMs);
      this.#onEvent({ what: "connect", target: tunnel.target });
      this.#send({ kind: "opened", id });
    });
    socket.on("timeout", () => fail("timed-out"));
    socket.on("error", (error: NodeJS.ErrnoException) => fail(FAILURES[error.code ?? ""] ?? "no-host"));
    socket.on("readable", () => this.#pump(id, tunnel));
    socket.on("end", () => {
      if (mine()) this.#send({ kind: "end", id });
    });
    socket.on("close", () => {
      if (mine()) this.#tunnels.delete(id);
      const { target, sent, received } = tunnel;
      if (tunnel.opened) this.#onEvent({ what: "close", target, sent, received });
    });
  }

  /** Passes on what the remote end sent, as far as the relay's credit goes. */
  #pump(id: number, tunnel: Tunnel): void {
    while (tunnel.credit > 0 && this.#tunnels.get(id) === tunnel) {
      const { readableLength } = tunnel.socket;
      // With nothing buffered, `read` is what makes the stream notice its end.
      const size = Math.min(tunnel.credit, GATEWAY_CHUNK, readableLength);
      const chunk = (size > 0 ? tunnel.socket.read(size) : tunnel.socket.read()) as Buffer | null;
      if (chunk === null) return;
      tunnel.credit -= chunk.byteLength;
      tunnel.received += chunk.byteLength;
      if (!this.#counts(chunk.byteLength)) return this.#reset(id, tunnel);
      this.#send({ kind: "data", id, bytes: chunk });
    }
  }

  #reset(id: number, tunnel: Tunnel): void {
    this.#tunnels.delete(id);
    this.#send({ kind: "reset", id });
    tunnel.socket.resetAndDestroy();
  }

  async #lookUp(id: number, asked: string): Promise<void> {
    const name = hostName(asked);
    if (name === undefined || !mayResolve(this.#policy, name)) {
      this.#onEvent({ what: "refuse", target: name ?? "(no host name)", detail: "name" });
      return this.#send({ kind: "resolved", id, result: "none", addresses: [] });
    }
    let found: readonly string[];
    try {
      found = await this.#resolve(name);
    } catch {
      return this.#send({ kind: "resolved", id, result: "failed", addresses: [] });
    }
    const addresses = found
      .flatMap((address) => parseIp(address) ?? [])
      .map(canonicalIp)
      .filter((ip) => mayReveal(this.#policy, ip))
      .slice(0, MAX_ADDRESSES);
    const now = performance.now();
    for (const ip of addresses) {
      const key = formatIp(ip);
      const names = this.#names.get(key) ?? new Map<string, number>();
      names.set(name, now);
      this.#names.set(key, names);
    }
    const detail = addresses.length === 0 && found.length > 0 ? "not-public" : undefined;
    this.#onEvent({ what: detail === undefined ? "resolve" : "refuse", target: name, ...(detail && { detail }) });
    this.#send({ kind: "resolved", id, result: addresses.length === 0 ? "none" : "found", addresses });
  }

  /** One connected socket for each guest port and peer, so only the peer that was checked answers. */
  #datagram(guest: number, to: Endpoint, bytes: Uint8Array): void {
    const key = `${guest} ${shown(to)}`;
    let flow = this.#flows.get(key);
    if (flow === undefined) {
      if (this.#refusal("udp", to) !== undefined) return;
      const peer = this.#route(to);
      const socket = dgram.createSocket(net.isIPv4(peer.host) ? "udp4" : "udp6");
      const opened: Flow = { socket, target: shown(to), timer: this.#flowTimer(key), sent: 0, received: 0 };
      flow = opened;
      this.#flows.set(key, opened);
      socket.on("error", () => this.#endFlow(key));
      socket.on("message", (data) => {
        opened.received += data.byteLength;
        opened.timer.refresh();
        if (!this.#counts(data.byteLength)) return this.#endFlow(key);
        this.#send({ kind: "datagram", id: guest, peer: to, bytes: data });
      });
      // What is sent before the socket is connected waits inside it.
      socket.connect(peer.port, peer.host);
      this.#onEvent({ what: "connect", target: `udp ${opened.target}` });
    }
    flow.sent += bytes.byteLength;
    flow.timer.refresh();
    if (!this.#counts(bytes.byteLength)) return this.#endFlow(key);
    const { socket } = flow;
    const send = (): void => socket.send(bytes, () => undefined);
    if (isConnected(socket)) send();
    else socket.once("connect", send);
  }

  #flowTimer(key: string): NodeJS.Timeout {
    return setTimeout(() => this.#endFlow(key), Math.min(this.#limits.idleMs, 60_000)).unref();
  }

  #endFlow(key: string): void {
    const flow = this.#flows.get(key);
    if (flow === undefined) return;
    this.#flows.delete(key);
    clearTimeout(flow.timer);
    flow.socket.close();
    this.#onEvent({ what: "datagrams", target: flow.target, sent: flow.sent, received: flow.received });
  }
}

function isConnected(socket: dgram.Socket): boolean {
  try {
    socket.remoteAddress();
    return true;
  } catch {
    return false;
  }
}
