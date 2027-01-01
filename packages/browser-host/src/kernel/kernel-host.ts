import {
  BLOCKED,
  done,
  EXITED,
  FRAME,
  FRAME_FIELD,
  isTaskId,
  KernelServer,
  retSizedTailStart
} from "../../../protocol/src/kernel-channel/index.ts";
import type {
  KernelHandler,
  OpenedChannel,
  Outcome,
  SlotName,
  TaskId
} from "../../../protocol/src/kernel-channel/index.ts";
import type { FrameView } from "../../../protocol/src/kernel-channel/frame.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { InotifyEvent, SockAddr } from "../../../protocol/src/sys/socket.ts";
import { KernelModule, SLOT_NUMBER, SUBMIT_OUTCOME } from "./kernel-module.ts";
import type { NetworkServices, Outbound, PortEvent, Reply } from "./kernel-module.ts";
import type { ProcessServices } from "./process-image.ts";
import type { StorageDevice } from "../storage-opfs/device.ts";

export type { Outbound, PortEvent };

/** The kernel's initial process (pid 1). It has no worker and no channel. */
export const INIT_TASK = 1;

/**
 * Work the host does outside a kernel call, through `server.postHostEvent`: runner outcomes, and
 * kernel notices (`notice`) that must not run while the kernel is mid-call.
 */
export type HostEvent =
  | { readonly kind: "start-failed"; readonly pid: number }
  | { readonly kind: "runner-lost"; readonly task: number }
  | { readonly kind: "notice"; readonly run: () => void };

/**
 * The kernel's side of the network, for a relay and the preview. Call it from host code and
 * relay callbacks, never from inside a `NetRelay.connect`.
 */
export type KernelNet = {
  /** The remote end of `conn` accepted it. */
  connected(conn: number): void;
  /** `conn` could not be made: `ECONNREFUSED`, `ENETUNREACH`, `EHOSTUNREACH`, or `ETIMEDOUT`. */
  failed(conn: number, errno: number): void;
  /** The remote end sent its last byte. */
  closed(conn: number): void;
  /** The remote end reset `conn`. */
  reset(conn: number): void;
  /** Bytes the guest sent on `conn`, at most `max`; `undefined` once the kernel forgot it. */
  take(conn: number, max?: number): Outbound | undefined;
  /** Offers bytes from the remote end; returns how many the guest took. Offer the rest after `recvReady`. */
  give(conn: number, data: Uint8Array): number;
  /** A datagram from `from` arrived for the guest's UDP `port`. */
  datagram(port: number, from: SockAddr, data: Uint8Array): void;
  /** Connects to the guest listener for `dest` as `peer` would: the connection, or the errno (`ECONNREFUSED`, `EAGAIN`). */
  accept(dest: SockAddr, peer: SockAddr): { readonly conn: number } | { readonly errno: number };
  /** Every TCP socket listening now. */
  listeners(): PortEvent[];
};

/**
 * Carries the guest's connections to addresses outside the kernel, and the host's connections
 * made with `KernelNet.accept`, which need no `connect`. Every method but `connect` runs outside
 * a kernel call and may use the `KernelNet` it was made with.
 */
export type NetRelay = {
  /**
   * The guest connects to a non-loopback `addr`. Runs while the kernel is mid-call, so it only
   * starts the work: return 0 and answer later with `connected` or `failed`, or return the errno
   * `connect` fails with at once.
   */
  connect(conn: number, addr: SockAddr): number;
  /** Bytes or the end of the guest's stream wait in `take`. */
  sendReady(conn: number): void;
  /** The guest read after `give` took less than offered. */
  recvReady(conn: number): void;
  /** The guest aborted `conn`; forget it. */
  reset(conn: number): void;
  /** Whether datagrams to addresses of `family` have a way out; asked mid-call. A relay without it has none. */
  routes?(family: "inet" | "inet6"): boolean;
  /** The guest sent a datagram from its UDP `port` to a non-loopback `dest`. */
  datagram?(port: number, dest: SockAddr, data: Uint8Array): void;
};

const ENETUNREACH = 101;

/** The relay of a host without a network: every outbound connect fails with `ENETUNREACH`. */
export const NO_RELAY: NetRelay = {
  connect: () => ENETUNREACH,
  sendReady: () => undefined,
  recvReady: () => undefined,
  reset: () => undefined
};

/** inotify events for one host subscription; `IN_IGNORED` ends it, `IN_Q_OVERFLOW` means events were lost. */
export type WatchListener = (event: InotifyEvent) => void;

export type KernelHostOptions = {
  readonly cpuCount?: number;
  readonly memoryBytes?: bigint;
  readonly processes?: ProcessServices;
  readonly onDeath?: (error: unknown, panicMessage: string | undefined) => void;
  /** A TCP listener started or stopped, for the preview. */
  readonly onPortEvent?: (event: PortEvent) => void;
  /** Makes the relay for this kernel; without one, outbound connects fail with `ENETUNREACH`. */
  readonly relay?: (net: KernelNet) => NetRelay;
  /** The device `/` persists on; without one `/` lives in kernel memory. */
  readonly storage?: StorageDevice;
};

const { inotify: IN } = SYSCALL_FLAGS;

type Subscription = { readonly path: string; readonly listeners: Map<WatchListener, number> };

const SLOT_NAME: Readonly<Record<number, SlotName>> = Object.freeze({
  [SLOT_NUMBER.sync]: "sync",
  [SLOT_NUMBER.park]: "park"
});

/** Rounds a kernel deadline up to the next microsecond so the server never fires before the kernel's clock agrees. */
function deadlineMs(deadlineNs: bigint): number {
  return Math.ceil(Number(deadlineNs) / 1_000) / 1_000;
}

function monotonicNs(): bigint {
  return BigInt(Math.round(performance.now() * 1e6));
}

function u32At(frame: Uint8Array, at: number): number {
  return (
    ((frame[at] ?? 0) | ((frame[at + 1] ?? 0) << 8) | ((frame[at + 2] ?? 0) << 16) | ((frame[at + 3] ?? 0) << 24)) >>> 0
  );
}

/** The bytes the header claims, capped at the slot; the kernel rejects a frame that lies. */
function frameLength(frame: Uint8Array): number {
  return Math.min(
    FRAME.headerLength + u32At(frame, FRAME_FIELD.inLen) + u32At(frame, FRAME_FIELD.outLen),
    frame.byteLength
  );
}

function outputStart(frame: Uint8Array): number {
  return FRAME.headerLength + u32At(frame, FRAME_FIELD.inLen);
}

/**
 * Runs `kernel_wasm.wasm` behind a `KernelServer`: every request frame is copied into the
 * module, and every reply the kernel produces, direct or from a parked call, is copied back.
 * Neither copy touches the unwritten part of a ret-sized output tail (`RET_SIZED_TAIL`), so a
 * call costs the bytes it moves, not the bytes it asked for.
 * A trap in the module is kernel death: the server fails every channel.
 */
export class KernelHost implements KernelHandler<HostEvent> {
  readonly server = new KernelServer<HostEvent>();
  /** The kernel's side of the network; see `KernelNet`. */
  readonly net: KernelNet;
  readonly #module: KernelModule;
  readonly #onDeath: KernelHostOptions["onDeath"];
  readonly #subscriptions = new Map<number, Subscription>();
  #deadlineNs: bigint | undefined;
  #dead = false;

  private constructor(module: KernelModule, onDeath: KernelHostOptions["onDeath"]) {
    this.#module = module;
    this.#onDeath = onDeath;
    this.net = {
      connected: (conn) => this.#netEvent("connected", conn),
      failed: (conn, errno) => this.#netEvent("failed", conn, errno),
      closed: (conn) => this.#netEvent("closed", conn),
      reset: (conn) => this.#netEvent("reset", conn),
      take: (conn, max = 1 << 20) => this.#alive(() => this.#settled(() => this.#module.netTake(conn, max))),
      give: (conn, data) => this.#alive(() => this.#settled(() => this.#module.netGive(conn, data))) ?? data.byteLength,
      datagram: (port, from, data) =>
        this.#alive(() => this.#settled(() => this.#module.netDatagram(port, from, data))),
      accept: (dest, peer) => {
        const ret = this.#alive(() => this.#settled(() => this.#module.netAccept(dest, peer))) ?? -ENETUNREACH;
        return ret < 0 ? { errno: -ret } : { conn: ret };
      },
      listeners: () => this.#alive(() => this.#module.listeners()) ?? []
    };
  }

  static async boot(source: WebAssembly.Module | BufferSource, options: KernelHostOptions = {}): Promise<KernelHost> {
    let host: KernelHost | undefined;
    let relay: NetRelay = NO_RELAY;
    const later = (run: () => void): void => host?.server.postHostEvent({ kind: "notice", run });
    const network: NetworkServices = {
      watchReady: () =>
        later(() => {
          if (host !== undefined) host.#deliverWatchEvents();
        }),
      netConnect: (conn, addr) => relay.connect(conn, addr),
      netSendReady: (conn) => later(() => relay.sendReady(conn)),
      netRecvReady: (conn) => later(() => relay.recvReady(conn)),
      netReset: (conn) => later(() => relay.reset(conn)),
      netRoutes: (family) => relay.routes?.(family) ?? false,
      netDatagram: (port, dest, data) => later(() => relay.datagram?.(port, dest, data)),
      portEvent: (event) => later(() => options.onPortEvent?.(event))
    };
    const module = await KernelModule.instantiate(source, {
      wakeAt: (deadline) => {
        if (host !== undefined) host.#wakeAt(deadline);
      },
      monotonicNs,
      cpuCount: options.cpuCount ?? navigator.hardwareConcurrency,
      memoryBytes: options.memoryBytes ?? 4n << 30n,
      ...(options.processes === undefined ? {} : { processes: options.processes }),
      ...(options.storage === undefined ? {} : { storage: options.storage }),
      network
    });
    host = new KernelHost(module, options.onDeath);
    if (options.relay !== undefined) relay = options.relay(host.net);
    return host;
  }

  /**
   * Installs a root-owned executable placeholder at each path, a direct child of `/bin` or
   * `/usr/bin`, for a built-in program the runner provides; `nuriteo_spawn` of the path then
   * starts it. Idempotent, and a name that already holds something keeps it: a distribution's own
   * program of that name is the one that runs.
   *
   * @throws an `Error` with `errno` for any other path.
   */
  installPrograms(paths: Iterable<string>): void {
    for (const path of paths) {
      const ret = this.#call(() => this.#module.installProgram(path));
      if (ret < 0) throw Object.assign(new Error(`installing ${path} failed with errno ${-ret}`), { errno: -ret });
    }
  }

  /**
   * Calls `listener` with inotify events on the absolute `path` (resolved as init, following a
   * final symlink) whose bits are in `mask`, plus `IN_IGNORED` and `IN_Q_OVERFLOW`. Listeners on
   * one node share a kernel subscription watching the union of their masks. Returns the function
   * that stops listening.
   *
   * @throws an `Error` with `errno` when the path does not resolve or `mask` has no event bits.
   */
  watch(path: string, mask: number, listener: WatchListener): () => void {
    const id = this.#call(() => this.#module.watch(path, this.#unionWith(path, mask)));
    if (id < 0) throw Object.assign(new Error(`watch ${path} failed with errno ${-id}`), { errno: -id });
    const subscription = this.#subscriptions.get(id) ?? { path, listeners: new Map<WatchListener, number>() };
    subscription.listeners.set(listener, mask);
    this.#subscriptions.set(id, subscription);
    return () => this.#unlisten(id, listener);
  }

  /**
   * Commits `/` now, as `sync` does.
   *
   * @throws an `Error` with `errno` when the device failed; the changes stay pending.
   */
  sync(): void {
    if (this.#dead) return;
    const ret = this.#call(() => this.#module.sync());
    if (ret < 0) throw Object.assign(new Error(`sync failed with errno ${-ret}`), { errno: -ret });
  }

  /** Live heap bytes of the kernel module. */
  get heapBytes(): number {
    return this.#module.heapBytes;
  }

  get dead(): boolean {
    return this.#dead;
  }

  run(): Promise<void> {
    return this.server.run(this);
  }

  /**
   * Creates a process under `parent` and opens its channel. With `root` it runs as root, and so do
   * the processes it starts: the way to install what `/usr` and `/etc` hold.
   */
  spawn(parent: number = INIT_TASK, root = false): OpenedChannel {
    return this.#open(
      this.#call(() => this.#module.createProcess(parent, root)),
      `parent task ${parent}`
    );
  }

  /** Adds a thread to the process of `sibling` and opens its channel. */
  thread(sibling: number): OpenedChannel {
    return this.#open(
      this.#call(() => this.#module.createThread(sibling)),
      `sibling task ${sibling}`
    );
  }

  /**
   * For a client that went away: closes its channel and drops whatever it had parked in the
   * kernel. The process itself lives on until process exit exists (phase 2b). Idempotent.
   */
  release(task: TaskId): boolean {
    const existed = this.server.closeChannel(task);
    if (this.#dead) return existed;
    this.#call(() => {
      this.#module.cancel(task, SLOT_NUMBER.sync);
      this.#module.cancel(task, SLOT_NUMBER.park);
      this.#drain();
    });
    return existed;
  }

  /** The pid of the process `task` belongs to, or `undefined` once it exited or the kernel died. */
  pidOf(task: number): number | undefined {
    return this.#dead ? undefined : this.#call(() => this.#module.pidOf(task));
  }

  enosysCounts(): Map<number, number> {
    return this.#dead ? new Map() : this.#call(() => this.#module.enosysCounts());
  }

  /** Makes the kernel panic, to exercise kernel death. */
  injectPanic(): void {
    if (this.#dead) return;
    try {
      this.#module.injectPanic();
    } catch (error) {
      this.#die(error);
    }
  }

  handle(task: TaskId, slot: SlotName, view: FrameView): Outcome {
    if (this.#dead) return BLOCKED;
    const frame = view.bytes;
    try {
      const length = frameLength(frame);
      const tail = retSizedTailStart(frame, 0, frame.byteLength);
      const outcome = this.#module.submit(task, SLOT_NUMBER[slot], view, tail < 0 ? length : tail, length);
      if (outcome === SUBMIT_OUTCOME.done) {
        const ret = this.#module.replyRet();
        this.#module.copyReplyOutput(frame, outputStart(frame), ret);
        if (this.#module.pending() > 0) this.#drain();
        return done(ret);
      }
      if (outcome === SUBMIT_OUTCOME.exited) {
        if (this.#module.pending() > 0) this.#drain();
        return EXITED;
      }
      // A call can park and finish inside its own submit: it fills a pipe, the parked reader it
      // wakes drains the pipe, and the kernel reruns the write. Its reply is then among the
      // completions, but the server only marks the slot blocked after `handle` returns.
      const own = this.#module.pending() > 0 ? this.#drain({ task, slot: SLOT_NUMBER[slot], frame }) : undefined;
      return own === undefined ? BLOCKED : done(own);
    } catch (error) {
      this.#die(error);
      return BLOCKED;
    }
  }

  timer(): void {
    if (this.#dead || this.#deadlineNs === undefined) return;
    if (monotonicNs() < this.#deadlineNs) {
      this.server.wakeAt(deadlineMs(this.#deadlineNs));
      return;
    }
    this.#deadlineNs = undefined;
    this.#call(() => {
      this.#module.tick();
      this.#drain();
    });
  }

  hostEvent(event: HostEvent): void {
    if (this.#dead) return;
    if (event.kind === "notice") {
      event.run();
      return;
    }
    this.#call(() => {
      if (event.kind === "start-failed") this.#module.startFailed(event.pid);
      else this.#module.runnerLost(event.task);
      this.#drain();
    });
  }

  #netEvent(kind: "connected" | "failed" | "closed" | "reset", conn: number, errno = 0): void {
    this.#alive(() => this.#settled(() => this.#module.netEvent(kind, conn, errno)));
  }

  /** Runs `run` on a live kernel, or returns undefined once it died. */
  #alive<T>(run: () => T): T | undefined {
    return this.#dead ? undefined : this.#call(run);
  }

  /** Runs a kernel entry point and hands the replies of the calls it woke to the server. */
  #settled<T>(run: () => T): T {
    const value = run();
    this.#drain();
    return value;
  }

  #unionWith(path: string, mask: number): number {
    for (const subscription of this.#subscriptions.values()) {
      if (subscription.path === path)
        return [...subscription.listeners.values()].reduce((union, bits) => union | bits, mask);
    }
    return mask;
  }

  #unlisten(id: number, listener: WatchListener): void {
    const subscription = this.#subscriptions.get(id);
    if (subscription === undefined || !subscription.listeners.delete(listener) || this.#dead) return;
    if (subscription.listeners.size === 0) {
      this.#subscriptions.delete(id);
      this.#call(() => this.#settled(() => this.#module.unwatch(id)));
      return;
    }
    const union = [...subscription.listeners.values()].reduce((bits, mask) => bits | mask, 0);
    this.#call(() => this.#module.watch(subscription.path, union));
  }

  #deliverWatchEvents(): void {
    const events = this.#alive(() => this.#module.watchEvents()) ?? [];
    const always = IN.IN_IGNORED | IN.IN_Q_OVERFLOW;
    for (const event of events) {
      const targets = event.wd < 0 ? [...this.#subscriptions.values()] : [this.#subscriptions.get(event.wd)];
      for (const subscription of targets) {
        for (const [listener, mask] of subscription?.listeners ?? []) {
          if ((event.mask & (mask | always)) !== 0) listener(event);
        }
      }
      if ((event.mask & IN.IN_IGNORED) !== 0) this.#subscriptions.delete(event.wd);
    }
  }

  #wakeAt(deadline: bigint): void {
    this.#deadlineNs = deadline;
    this.server.wakeAt(deadlineMs(deadline));
  }

  #open(task: number | undefined, owner: string): OpenedChannel {
    if (task === undefined || !isTaskId(task)) throw new Error(`kernel did not create a task for ${owner}`);
    return this.server.openChannel(undefined, task);
  }

  /** Hands every queued reply to the server; returns the reply of `current` instead of completing it. */
  #drain(current?: { readonly task: number; readonly slot: number; readonly frame: Uint8Array }): number | undefined {
    let own: number | undefined;
    for (let reply = this.#module.nextCompletion(); reply !== undefined; reply = this.#module.nextCompletion()) {
      if (current !== undefined && reply.task === current.task && reply.slot === current.slot) {
        if (reply.output.byteLength > 0) current.frame.set(reply.output, outputStart(current.frame));
        own = reply.ret;
      } else {
        this.#complete(reply);
      }
    }
    return own;
  }

  #complete(reply: Reply): void {
    const slot = SLOT_NAME[reply.slot];
    if (!isTaskId(reply.task) || slot === undefined)
      throw new Error(`kernel completed unknown task ${reply.task} slot ${reply.slot}`);
    this.server.complete(reply.task, slot, reply.ret, reply.output);
  }

  #call<T>(run: () => T): T {
    if (this.#dead) throw new Error("kernel is dead");
    try {
      return run();
    } catch (error) {
      this.#die(error);
      throw error;
    }
  }

  #die(error: unknown): void {
    if (this.#dead) return;
    this.#dead = true;
    this.server.fail();
    this.#onDeath?.(error, this.#module.panicMessage);
  }
}
