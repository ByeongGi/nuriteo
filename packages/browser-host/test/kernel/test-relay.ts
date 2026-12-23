import type { KernelNet, NetRelay } from "../../src/kernel/kernel-host.ts";
import type { SockAddr } from "../../../protocol/src/sys/socket.ts";

const ECONNREFUSED = 111;
const TAKE = 65_536;

/** One relayed connection as this thread sees it: bytes waiting to go to the guest, and what came back. */
type Link = {
  readonly echo: boolean;
  outgoing: Uint8Array[];
  received: Uint8Array[];
  /** The guest ended its stream. */
  guestEnded: boolean;
  /** This side ended its stream once `outgoing` drained. */
  ending: boolean;
  ended: boolean;
  reset: boolean;
};

function key(addr: SockAddr): string {
  return addr.family === "unix" ? addr.path : `${addr.address}:${addr.port}`;
}

/** A host-side client connected to a guest listener with `TestRelay.dial`. */
export type HostClient = {
  readonly conn: number;
  send(data: Uint8Array): void;
  /** Ends this side's stream after what was sent. */
  end(): void;
  /** Resolves once `ready()` holds, checked after every event on the connection. */
  until(ready: () => boolean, label: string, ms?: number): Promise<void>;
  /** Everything the guest sent so far. */
  text(): string;
  readonly guestEnded: boolean;
  readonly reset: boolean;
};

/**
 * A relay whose remote ends live in this thread: echo servers at the addresses it was given,
 * refusals everywhere else, and host clients made with `dial`. Bytes move with backpressure:
 * what the guest's buffer refuses waits for `recvReady`.
 */
export class TestRelay implements NetRelay {
  readonly connects: SockAddr[] = [];
  /** Times `give` took less than offered because the guest's receive buffer was full. */
  shortGives = 0;
  readonly #net: KernelNet;
  readonly #echoes: ReadonlySet<string>;
  readonly #links = new Map<number, Link>();
  readonly #waiters = new Set<() => void>();

  constructor(net: KernelNet, echoes: readonly SockAddr[]) {
    this.#net = net;
    this.#echoes = new Set(echoes.map(key));
  }

  connect(conn: number, addr: SockAddr): number {
    this.connects.push(addr);
    const echo = this.#echoes.has(key(addr));
    // The kernel is mid-call here; answer once it returns.
    queueMicrotask(() => {
      if (!echo) {
        this.#net.failed(conn, ECONNREFUSED);
        return;
      }
      this.#links.set(conn, this.#link(true));
      this.#net.connected(conn);
    });
    return 0;
  }

  sendReady(conn: number): void {
    const link = this.#links.get(conn);
    if (link === undefined) return;
    for (;;) {
      const out = this.#net.take(conn, TAKE);
      if (out === undefined) break;
      if (out.data.byteLength > 0) (link.echo ? link.outgoing : link.received).push(out.data);
      if (out.fin) {
        link.guestEnded = true;
        if (link.echo) link.ending = true;
      }
      if (out.data.byteLength === 0) break;
    }
    this.#flush(conn, link);
  }

  recvReady(conn: number): void {
    const link = this.#links.get(conn);
    if (link !== undefined) this.#flush(conn, link);
  }

  reset(conn: number): void {
    const link = this.#links.get(conn);
    if (link !== undefined) link.reset = true;
    this.#notify();
  }

  /** Connects to the guest listener for `dest` as `peer`, as the preview would. */
  dial(dest: SockAddr, peer: SockAddr): HostClient {
    const accepted = this.#net.accept(dest, peer);
    if ("errno" in accepted)
      throw Object.assign(new Error(`dial ${key(dest)} failed with errno ${accepted.errno}`), {
        errno: accepted.errno
      });
    const { conn } = accepted;
    const link = this.#link(false);
    this.#links.set(conn, link);
    const decoder = new TextDecoder();
    return {
      conn,
      send: (data) => {
        link.outgoing.push(data);
        this.#flush(conn, link);
      },
      end: () => {
        link.ending = true;
        this.#flush(conn, link);
      },
      until: (ready, label, ms = 10_000) =>
        new Promise<void>((resolve, reject) => {
          if (ready()) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            this.#waiters.delete(check);
            reject(new Error(`timed out waiting for ${label}`));
          }, ms);
          const check = (): void => {
            if (!ready()) return;
            clearTimeout(timer);
            this.#waiters.delete(check);
            resolve();
          };
          this.#waiters.add(check);
        }),
      text: () => link.received.map((chunk) => decoder.decode(chunk, { stream: true })).join(""),
      get guestEnded() {
        return link.guestEnded;
      },
      get reset() {
        return link.reset;
      }
    };
  }

  #link(echo: boolean): Link {
    return { echo, outgoing: [], received: [], guestEnded: false, ending: false, ended: false, reset: false };
  }

  #flush(conn: number, link: Link): void {
    while (link.outgoing.length > 0) {
      const [head] = link.outgoing;
      if (head === undefined) break;
      const taken = this.#net.give(conn, head);
      if (taken < head.byteLength) {
        link.outgoing[0] = head.subarray(taken);
        this.shortGives += 1;
        this.#notify();
        return;
      }
      link.outgoing.shift();
    }
    if (link.ending && !link.ended) {
      link.ended = true;
      this.#net.closed(conn);
    }
    this.#notify();
  }

  #notify(): void {
    for (const waiter of [...this.#waiters]) waiter();
  }
}
