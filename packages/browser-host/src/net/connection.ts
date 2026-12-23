import type { SockAddr } from "../../../protocol/src/sys/socket.ts";
import type { PortEvent } from "../kernel/kernel-module.ts";
import { parseConnMessage, parseNetNotice, READ_WINDOW } from "./wire.ts";
import type { ConnMessage, NetNotice, NetRequest } from "./wire.ts";

/** How a connection ended from this side's view. */
export type ConnectionEnd = "closed" | "reset";

export class ConnectionRefused extends Error {
  readonly errno: number;
  constructor(port: number, errno: number) {
    super(
      errno === 111 ? `nothing is listening on port ${port}` : `connecting to port ${port} failed with errno ${errno}`
    );
    this.name = "ConnectionRefused";
    this.errno = errno;
  }
}

export class ConnectionReset extends Error {
  constructor() {
    super("the guest reset the connection");
    this.name = "ConnectionReset";
  }
}

/**
 * A TCP connection into a guest listener. `readable` yields the guest's bytes and ends at its
 * end of stream; it only asks the kernel for more while its queue is below `READ_WINDOW`, so a
 * reader that stops reading stalls the guest's `write`. `write` resolves once the guest has room
 * for the bytes, so an uploader that awaits it moves at the guest's pace.
 */
export type KernelConnection = {
  readonly local: SockAddr;
  readonly remote: SockAddr;
  readonly readable: ReadableStream<Uint8Array>;
  /**
   * Sends `bytes` once the guest has room. With `transfer`, a view spanning its whole unshared
   * buffer moves without a copy and the caller's buffer is detached; otherwise it is copied.
   */
  write(bytes: Uint8Array, transfer?: boolean): Promise<void>;
  /** Half-closes: the guest reads end of stream after everything written. */
  end(): void;
  /** Aborts both directions; the guest sees `ECONNRESET`. Idempotent. */
  reset(): void;
  /** The guest's end of stream or a reset arrived: nothing more will be read. */
  readonly ended: boolean;
  /** Settles once neither side will send more: `closed` after both ends, `reset` after an abort from either side. */
  readonly done: Promise<ConnectionEnd>;
};

function ownedBuffer(bytes: Uint8Array, transfer: boolean): ArrayBuffer {
  const { buffer } = bytes;
  if (transfer && buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === buffer.byteLength)
    return buffer;
  return bytes.slice().buffer as ArrayBuffer;
}

function openConnection(port: MessagePort, local: SockAddr, remote: SockAddr): KernelConnection {
  let upCredit = 0;
  let creditWaiter: (() => void) | undefined;
  let granted = 0;
  let received = 0;
  let wroteEnd = false;
  let readEnded = false;
  let finished = false;
  const done = Promise.withResolvers<ConnectionEnd>();
  let controller!: ReadableStreamDefaultController<Uint8Array>;

  const finish = (how: ConnectionEnd): void => {
    if (finished) return;
    finished = true;
    port.close();
    creditWaiter?.();
    done.resolve(how);
  };
  const post = (message: ConnMessage, transfer: Transferable[] = []): void => {
    if (!finished) port.postMessage(message, transfer);
  };
  const topUp = (): void => {
    const queued = Math.max(0, READ_WINDOW - (controller.desiredSize ?? 0));
    const want = READ_WINDOW - queued - (granted - received);
    if (want >= READ_WINDOW / 4 || (want > 0 && granted === received)) {
      granted += want;
      post({ kind: "credit", bytes: want });
    }
  };

  const readable = new ReadableStream<Uint8Array>(
    {
      start: (c) => {
        controller = c;
      },
      pull: () => {
        if (!readEnded && !finished) topUp();
      },
      cancel: () => {
        if (!finished) {
          post({ kind: "reset" });
          finish("reset");
        }
      }
    },
    { highWaterMark: READ_WINDOW, size: (chunk) => chunk.byteLength }
  );

  port.addEventListener("message", (event) => {
    const message = parseConnMessage(event.data);
    switch (message.kind) {
      case "data":
        received += message.bytes.byteLength;
        if (!readEnded) controller.enqueue(new Uint8Array(message.bytes));
        return;
      case "credit":
        upCredit += message.bytes;
        creditWaiter?.();
        return;
      case "end":
        readEnded = true;
        controller.close();
        if (wroteEnd) finish("closed");
        return;
      case "reset":
        if (!readEnded) controller.error(new ConnectionReset());
        readEnded = true;
        finish("reset");
        return;
      default: {
        const exhaustive: never = message;
        throw new Error(`unhandled connection message ${JSON.stringify(exhaustive)}`);
      }
    }
  });
  port.start();

  return {
    local,
    remote,
    readable,
    async write(bytes, transfer = false) {
      let rest = bytes;
      while (rest.byteLength > 0) {
        if (finished || wroteEnd) throw new ConnectionReset();
        if (upCredit === 0) {
          await new Promise<void>((resolve) => (creditWaiter = resolve));
          creditWaiter = undefined;
          continue;
        }
        const n = Math.min(upCredit, rest.byteLength);
        const whole = n === rest.byteLength;
        const buffer = ownedBuffer(whole ? rest : rest.subarray(0, n), transfer);
        const next = whole ? new Uint8Array(0) : rest.subarray(n);
        upCredit -= n;
        post({ kind: "data", bytes: buffer }, [buffer]);
        rest = next;
      }
    },
    end() {
      if (wroteEnd || finished) return;
      wroteEnd = true;
      post({ kind: "end" });
      if (readEnded) finish("closed");
    },
    reset() {
      if (finished) return;
      post({ kind: "reset" });
      if (!readEnded) controller.error(new ConnectionReset());
      readEnded = true;
      finish("reset");
    },
    done: done.promise,
    get ended() {
      return readEnded;
    }
  };
}

type Waiting = { readonly resolve: (notice: NetNotice) => void };

/**
 * A client of the kernel worker's inbound network service, over a control port from
 * `KernelWorkerClient.netPort`. Works in a page, a worker, a service worker, and Node.
 */
export class KernelNetClient {
  readonly #port: MessagePort;
  readonly #waiting = new Map<number, Waiting>();
  readonly #portListeners = new Set<(event: PortEvent) => void>();
  #nextId = 1;
  #closing = false;
  #closed = false;

  constructor(port: MessagePort) {
    this.#port = port;
    port.addEventListener("message", (event) => {
      const notice = parseNetNotice(event.data);
      if (notice.kind === "port") {
        const { kind: _kind, ...portEvent } = notice;
        for (const listener of this.#portListeners) listener(portEvent);
        return;
      }
      const waiting = this.#waiting.get(notice.id);
      this.#waiting.delete(notice.id);
      waiting?.resolve(notice);
      this.#closeIfIdle();
    });
    port.start();
  }

  /**
   * Connects to the guest's TCP listener on `port` (the one bound to `host`, when given).
   *
   * @throws `ConnectionRefused` when nothing listens there or its backlog is full.
   */
  async connect(port: number, host?: string): Promise<KernelConnection> {
    const channel = new MessageChannel();
    const notice = await this.#request(
      { kind: "connect", port, conn: channel.port2, ...(host === undefined ? {} : { host }) },
      [channel.port2]
    );
    if (notice.kind === "refused") {
      channel.port1.close();
      throw new ConnectionRefused(port, notice.errno);
    }
    if (notice.kind !== "connected") throw new Error(`unexpected reply ${notice.kind} to connect`);
    return openConnection(channel.port1, notice.local, notice.peer);
  }

  /** Every TCP socket listening now. */
  async listeners(): Promise<readonly PortEvent[]> {
    const notice = await this.#request({ kind: "listeners" });
    if (notice.kind !== "listeners") throw new Error(`unexpected reply ${notice.kind} to listeners`);
    return notice.listeners;
  }

  /** Calls `listener` whenever a TCP listener starts or stops; returns the function that stops listening. */
  onPortEvent(listener: (event: PortEvent) => void): () => void {
    this.#portListeners.add(listener);
    return () => this.#portListeners.delete(listener);
  }

  /**
   * Closes the control port once every request sent on it has its reply, so a caller that
   * replaces this client does not strand a `connect` in flight. Open connections are unaffected.
   */
  close(): void {
    this.#closing = true;
    this.#closeIfIdle();
  }

  #closeIfIdle(): void {
    if (!this.#closing || this.#closed || this.#waiting.size > 0) return;
    this.#closed = true;
    this.#port.close();
  }

  #request(request: DistributiveOmit<NetRequest, "id">, transfer: Transferable[] = []): Promise<NetNotice> {
    if (this.#closed) return Promise.reject(new Error("the kernel net client is closed"));
    const id = this.#nextId;
    this.#nextId += 1;
    const reply = Promise.withResolvers<NetNotice>();
    this.#waiting.set(id, reply);
    this.#port.postMessage({ ...request, id }, transfer);
    return reply.promise;
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
