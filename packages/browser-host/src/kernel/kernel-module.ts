/** One instance of `kernel_wasm.wasm`: frames in, replies out, host services through imports. */

import { replyOutputLength } from "../../../protocol/src/kernel-channel/index.ts";
import type { FrameView } from "../../../protocol/src/kernel-channel/frame.ts";
import { decodeSockaddr, encodeSockaddr, inotifyEvents } from "../../../protocol/src/sys/socket.ts";
import type { InotifyEvent, SockAddr } from "../../../protocol/src/sys/socket.ts";
import { DEVICE_ERRNO, DeviceError } from "../storage-opfs/device.ts";
import type { StorageDevice } from "../storage-opfs/device.ts";
import { deviceImports, unsigned } from "../storage-opfs/storage-module.ts";
import { decodeProcessImage } from "./process-image.ts";
import type { ProcessServices } from "./process-image.ts";

export const SLOT_NUMBER = Object.freeze({ sync: 0, park: 1 });

export type SlotNumber = (typeof SLOT_NUMBER)[keyof typeof SLOT_NUMBER];

export const SUBMIT_OUTCOME = Object.freeze({ done: 0, blocked: 1, exited: 2 });

/** A TCP listener started or stopped: the address it is bound to and the process that made it. */
export type PortEvent = { readonly addr: SockAddr; readonly pid: number; readonly listening: boolean };

/** Bytes the guest sent on a relayed connection; `fin` once its stream ended after them. */
export type Outbound = { readonly data: Uint8Array; readonly fin: boolean };

/**
 * Network and watch notices from the kernel. Each import runs while the kernel is mid-call, so
 * none may call back into the module; `netConnect` returns 0 or the errno `connect` fails with.
 */
export type NetworkServices = {
  readonly watchReady: () => void;
  readonly netConnect: (conn: number, addr: SockAddr) => number;
  readonly netSendReady: (conn: number) => void;
  readonly netRecvReady: (conn: number) => void;
  readonly netReset: (conn: number) => void;
  /** Whether datagrams to addresses of this family have a way out. */
  readonly netRoutes: (family: "inet" | "inet6") => boolean;
  /** The guest sent a datagram from its UDP `port`; `data` is a copy. */
  readonly netDatagram: (port: number, dest: SockAddr, data: Uint8Array) => void;
  readonly portEvent: (event: PortEvent) => void;
};

/** How a relayed connection went, as `kernel_net_event` numbers it. */
export const NET_EVENT = Object.freeze({ connected: 0, failed: 1, closed: 2, reset: 3 });

export type NetEventKind = keyof typeof NET_EVENT;

/** Services the kernel asks of the worker that hosts it. */
export type KernelServices = {
  readonly wakeAt: (deadlineNs: bigint) => void;
  readonly monotonicNs: () => bigint;
  readonly cpuCount: number;
  readonly memoryBytes: bigint;
  /** Without it the kernel cannot start processes: `nuriteo_spawn` fails with `ENOSYS`. */
  readonly processes?: ProcessServices;
  /** Without it outbound connects fail with `ENETUNREACH` and notices are dropped. */
  readonly network?: NetworkServices;
  /** The device `/` persists on; without it `/` lives in kernel memory. */
  readonly storage?: StorageDevice;
};

/** Why a kernel could not boot: another tab holds the project, or what `kernel_boot` reported about its store. */
export type BootFailure = "held-elsewhere" | "corrupt" | "version" | "device" | "seed";

/** `kernel_boot`'s return values, in crates/kernel-wasm/src/lib.rs. */
const BOOT_STATUS: Readonly<Record<number, BootFailure>> = Object.freeze({
  1: "corrupt",
  2: "version",
  3: "device",
  4: "seed"
});

export class KernelBootError extends Error {
  readonly failure: BootFailure;

  constructor(failure: BootFailure, message: string) {
    super(message);
    this.name = "KernelBootError";
    this.failure = failure;
  }
}

const NO_DEVICE: StorageDevice = {
  list: () => refuse(),
  len: () => refuse(),
  read: () => refuse(),
  write: () => refuse(),
  truncate: () => refuse(),
  flush: () => refuse(),
  remove: () => refuse()
};

function refuse(): never {
  throw new DeviceError(DEVICE_ERRNO.EIO, "the kernel booted without a storage device");
}

/**
 * A reply as the module left it: `output` is a view into wasm memory, valid until the next call,
 * over the output bytes that carry the reply back (see `replyOutputLength`).
 */
export type Reply = {
  readonly task: number;
  readonly slot: number;
  readonly ret: number;
  readonly output: Uint8Array;
};

export class KernelModuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KernelModuleError";
  }
}

type Exports = {
  readonly memory: WebAssembly.Memory;
  readonly kernel_boot: (persistent: number) => number;
  readonly kernel_sync: () => number;
  readonly kernel_heap_bytes: () => number;
  readonly kernel_scratch_len: () => number;
  readonly kernel_reply: () => number;
  readonly kernel_request: (len: number) => number;
  readonly kernel_submit: (task: number, slot: number, len: number) => number;
  readonly kernel_next_completion: () => number;
  readonly kernel_tick: () => number;
  readonly kernel_cancel: (task: number, slot: number) => number;
  readonly kernel_create_process: (parent: number, root: number) => number;
  readonly kernel_create_thread: (sibling: number) => number;
  readonly kernel_pid_of: (task: number) => number;
  readonly kernel_start_failed: (pid: number) => number;
  readonly kernel_runner_lost: (task: number) => number;
  readonly kernel_enosys_counts: () => number;
  readonly kernel_scratch: () => number;
  readonly kernel_inject_panic: () => void;
  readonly kernel_buffer: (len: number) => number;
  readonly kernel_net_event: (kind: number, conn: number, errno: number) => number;
  readonly kernel_net_take: (conn: number, max: number) => number;
  readonly kernel_net_give: (conn: number, len: number) => number;
  readonly kernel_net_datagram: (port: number, fromLen: number, len: number) => number;
  readonly kernel_net_accept: (destLen: number, peerLen: number) => number;
  readonly kernel_listeners: () => number;
  readonly kernel_watch: (len: number, mask: number) => number;
  readonly kernel_unwatch: (watch: number) => number;
  readonly kernel_watch_events: () => number;
  readonly kernel_install_program: (len: number) => number;
};

const EXPORTED_FUNCTIONS = [
  "kernel_boot",
  "kernel_sync",
  "kernel_heap_bytes",
  "kernel_scratch_len",
  "kernel_reply",
  "kernel_request",
  "kernel_submit",
  "kernel_next_completion",
  "kernel_tick",
  "kernel_cancel",
  "kernel_create_process",
  "kernel_create_thread",
  "kernel_pid_of",
  "kernel_start_failed",
  "kernel_runner_lost",
  "kernel_enosys_counts",
  "kernel_scratch",
  "kernel_inject_panic",
  "kernel_buffer",
  "kernel_net_event",
  "kernel_net_take",
  "kernel_net_give",
  "kernel_net_datagram",
  "kernel_net_accept",
  "kernel_listeners",
  "kernel_watch",
  "kernel_unwatch",
  "kernel_watch_events",
  "kernel_install_program"
] as const;

/** Byte offsets of `ReplyHeader` in crates/kernel-wasm/src/lib.rs. */
const REPLY = Object.freeze({
  ret: 0,
  task: 8,
  slot: 12,
  output: 16,
  outputLen: 20,
  pending: 24,
  frame: 28,
  frameLen: 32
});
const ENOSYS_RECORD_BYTES = 16;
/** Up to this many bytes a word loop beats creating a view for `TypedArray.set` (measured, V8). */
const WORD_COPY_LIMIT = 384;
const RANDOM_CHUNK = 65_536;
const TWO_POW_32 = 2 ** 32;
const ENOSYS = 38;
const ENETUNREACH = 101;
/** A `kernel_listeners` record: pid, address length, and room for a `sockaddr_in6`. */
const LISTENER_RECORD_BYTES = 36;
const utf8 = new TextEncoder();

type PanicCell = { message: string | undefined };

function hasExports(exports: WebAssembly.Exports): exports is WebAssembly.Exports & Exports {
  return (
    exports["memory"] instanceof WebAssembly.Memory &&
    EXPORTED_FUNCTIONS.every((name) => typeof exports[name] === "function")
  );
}

/** The wall clock when the worker's monotonic clock read zero. */
function wallStartNs(): bigint {
  const origin = performance.timeOrigin;
  const whole = Math.trunc(origin);
  return BigInt(whole) * 1_000_000n + BigInt(Math.round((origin - whole) * 1e6));
}

export class KernelModule {
  readonly #exports: Exports;
  readonly #replyAddress: number;
  #buffer: ArrayBuffer;
  #bytes: Uint8Array;
  #words: Int32Array;
  #view: DataView;
  readonly #panic: PanicCell;

  private constructor(exports: Exports, panic: PanicCell) {
    this.#exports = exports;
    this.#buffer = exports.memory.buffer;
    this.#bytes = new Uint8Array(this.#buffer);
    this.#words = new Int32Array(this.#buffer);
    this.#view = new DataView(this.#buffer);
    this.#replyAddress = unsigned(exports.kernel_reply());
    this.#panic = panic;
  }

  /**
   * Compiles or instantiates the module and boots its kernel; with `services.storage`, `/` is
   * the store on that device, opened and recovered here.
   *
   * @throws `KernelBootError` when the store cannot be opened or seeded.
   */
  static async instantiate(source: WebAssembly.Module | BufferSource, services: KernelServices): Promise<KernelModule> {
    const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
    let memory: WebAssembly.Memory | undefined;
    const bytes = (ptr: number, len: number): Uint8Array<ArrayBuffer> => {
      const buffer = memory?.buffer;
      if (!(buffer instanceof ArrayBuffer)) throw new KernelModuleError("kernel memory is missing or shared");
      return new Uint8Array(buffer, unsigned(ptr), len);
    };
    const panic: PanicCell = { message: undefined };
    const wallStart = wallStartNs();
    let deviceError: unknown;
    const imports = {
      nuriteo_kernel_host: {
        // Counted from the monotonic clock: two readings rounded apart would let a wait for a
        // wall time end a nanosecond before it.
        now_ns: () => wallStart + services.monotonicNs(),
        monotonic_ns: services.monotonicNs,
        random: (ptr: number, len: number) => {
          for (let at = 0; at < len; at += RANDOM_CHUNK)
            crypto.getRandomValues(bytes(ptr + at, Math.min(RANDOM_CHUNK, len - at)));
        },
        wake_at_ns: services.wakeAt,
        cpu_count: () => services.cpuCount,
        memory_bytes: () => BigInt.asIntN(64, services.memoryBytes),
        panic: (ptr: number, len: number) => {
          panic.message = new TextDecoder().decode(bytes(ptr, len).slice());
        },
        start_process: (pid: number, ptr: number, len: number) =>
          services.processes?.startProcess(pid, decodeProcessImage(bytes(ptr, len))) ?? ENOSYS,
        stop_process: (pid: number) => services.processes?.stopProcess(pid),
        signal_pending: (task: number, pending: number) => services.processes?.signalPending(task, pending !== 0),
        instructions: (task: number) => BigInt(services.processes?.instructions(task) ?? 0),
        watch_ready: () => services.network?.watchReady(),
        net_connect: (conn: number, ptr: number, len: number) =>
          services.network?.netConnect(conn, decodeSockaddr(bytes(ptr, len).slice())) ?? ENETUNREACH,
        net_send_ready: (conn: number) => services.network?.netSendReady(conn),
        net_recv_ready: (conn: number) => services.network?.netRecvReady(conn),
        net_reset: (conn: number) => services.network?.netReset(conn),
        net_routes: (v6: number) => (services.network?.netRoutes(v6 === 0 ? "inet" : "inet6") === true ? 1 : 0),
        net_datagram: (portNumber: number, addr: number, addrLen: number, ptr: number, len: number) =>
          services.network?.netDatagram(
            portNumber,
            decodeSockaddr(bytes(addr, addrLen).slice()),
            bytes(ptr, len).slice()
          ),
        port_event: (pid: number, listening: number, ptr: number, len: number) =>
          services.network?.portEvent({
            addr: decodeSockaddr(bytes(ptr, len).slice()),
            pid,
            listening: listening !== 0
          })
      },
      storage_device: deviceImports(
        services.storage ?? NO_DEVICE,
        () => {
          if (memory === undefined)
            throw new KernelModuleError("the kernel called the device before instantiation finished");
          return memory;
        },
        (error) => {
          deviceError = error;
        }
      )
    };
    const instance = await WebAssembly.instantiate(module, imports);
    const exports = instance.exports;
    if (!hasExports(exports)) throw new KernelModuleError("module does not export the kernel ABI");
    memory = exports.memory;
    const status = exports.kernel_boot(services.storage === undefined ? 0 : 1);
    const failure = BOOT_STATUS[status];
    if (failure !== undefined) {
      const text = new TextDecoder().decode(bytes(exports.kernel_scratch(), exports.kernel_scratch_len()).slice());
      const cause = deviceError instanceof Error ? `; ${deviceError.message}` : "";
      throw new KernelBootError(failure, `${text}${cause}`);
    }
    if (status !== 0) throw new KernelModuleError(`kernel_boot returned unknown status ${status}`);
    return new KernelModule(exports, panic);
  }

  /** Commits `/` now; returns 0 or `-errno`. */
  sync(): number {
    return this.#exports.kernel_sync();
  }

  /** Live heap bytes of the module. */
  get heapBytes(): number {
    return unsigned(this.#exports.kernel_heap_bytes());
  }

  /** The panic message the kernel reported before it trapped, if it did. */
  get panicMessage(): string | undefined {
    return this.#panic.message;
  }

  /**
   * Submits a frame of `length` bytes whose first `head.byteLength` bytes are `head`; the rest is
   * an output tail the kernel only writes, left as earlier frames left it. On `done`, read the
   * reply with `reply()`.
   */
  submit(task: number, slot: SlotNumber, frame: FrameView, head: number, length: number): number {
    const address = unsigned(this.#exports.kernel_request(length));
    if (address === 0) throw new KernelModuleError(`frame of ${length} bytes exceeds the kernel's request buffer`);
    this.#refresh();
    if (head <= WORD_COPY_LIMIT && (address & 3) === 0) {
      const words = this.#words;
      const source = frame.words;
      const base = address >>> 2;
      const whole = head >>> 2;
      for (let at = 0; at < whole; at += 1) words[base + at] = source[at] ?? 0;
      const bytes = this.#bytes;
      for (let at = whole << 2; at < head; at += 1) bytes[address + at] = frame.bytes[at] ?? 0;
    } else {
      this.#bytes.set(frame.bytes.subarray(0, head), address);
    }
    return this.#exports.kernel_submit(task, slot, length);
  }

  /** The return value of the reply in the header. */
  replyRet(): number {
    const view = this.#refresh();
    const at = this.#replyAddress;
    return view.getInt32(at + REPLY.ret + 4, true) * TWO_POW_32 + view.getUint32(at + REPLY.ret, true);
  }

  /** Copies the output bytes that carry the reply in the header back, to `target` at `offset`. */
  copyReplyOutput(target: Uint8Array, offset: number, ret: number): void {
    const view = this.#refresh();
    const at = this.#replyAddress;
    const frameLength = view.getUint32(at + REPLY.frameLen, true);
    if (frameLength === 0) return;
    const length = replyOutputLength(this.#bytes, view.getUint32(at + REPLY.frame, true), frameLength, ret);
    if (length === 0) return;
    const output = view.getUint32(at + REPLY.output, true);
    // Writing shared memory is byte by byte unless the target offset is a multiple of 8, so
    // start at the aligned offset before the region: those bytes end the input region, which
    // the kernel holds the same copy of and the caller never reads back.
    const skew = (target.byteOffset + offset) & 7;
    const aligned = skew !== 0 && offset >= skew && ((output - skew) & 7) === 0;
    const from = aligned ? skew : 0;
    target.set(this.#bytes.subarray(output - from, output + length), offset - from);
  }

  /** The reply `submit` or `nextCompletion` left in the header. */
  reply(): Reply {
    const view = this.#refresh();
    const at = this.#replyAddress;
    const output = view.getUint32(at + REPLY.output, true);
    const ret = view.getInt32(at + REPLY.ret + 4, true) * TWO_POW_32 + view.getUint32(at + REPLY.ret, true);
    const frameLength = view.getUint32(at + REPLY.frameLen, true);
    const outputLength =
      frameLength === 0 ? 0 : replyOutputLength(this.#bytes, view.getUint32(at + REPLY.frame, true), frameLength, ret);
    return {
      task: view.getUint32(at + REPLY.task, true),
      slot: view.getUint32(at + REPLY.slot, true),
      ret,
      output: this.#bytes.subarray(output, output + outputLength)
    };
  }

  /** Replies of parked calls waiting for `nextCompletion`, as of the last submit. */
  pending(): number {
    return this.#refresh().getUint32(this.#replyAddress + REPLY.pending, true);
  }

  nextCompletion(): Reply | undefined {
    return this.#exports.kernel_next_completion() === 0 ? undefined : this.reply();
  }

  tick(): void {
    this.#exports.kernel_tick();
  }

  cancel(task: number, slot: SlotNumber): boolean {
    return this.#exports.kernel_cancel(task, slot) !== 0;
  }

  createProcess(parent: number, root = false): number | undefined {
    const task = this.#exports.kernel_create_process(parent, root ? 1 : 0);
    return task === 0 ? undefined : task;
  }

  createThread(sibling: number): number | undefined {
    const task = this.#exports.kernel_create_thread(sibling);
    return task === 0 ? undefined : task;
  }

  /** The pid of the process `task` belongs to, or `undefined` once the task has exited. */
  pidOf(task: number): number | undefined {
    const pid = this.#exports.kernel_pid_of(task);
    return pid === 0 ? undefined : pid;
  }

  /** The runner of `pid` failed after `startProcess` accepted it; the process exits with status 127. */
  startFailed(pid: number): void {
    this.#exports.kernel_start_failed(pid);
  }

  /** The runner of `task` stopped without `exit`; its process ends as killed by `SIGKILL`. */
  runnerLost(task: number): void {
    this.#exports.kernel_runner_lost(task);
  }

  /** `ENOSYS` calls by syscall number, in ascending number order. */
  enosysCounts(): Map<number, number> {
    const records = this.#exports.kernel_enosys_counts();
    const at = unsigned(this.#exports.kernel_scratch());
    const view = this.#refresh();
    const counts = new Map<number, number>();
    for (let index = 0; index < records; index += 1) {
      const record = at + index * ENOSYS_RECORD_BYTES;
      counts.set(view.getUint32(record, true), Number(view.getBigUint64(record + 8, true)));
    }
    return counts;
  }

  injectPanic(): void {
    this.#exports.kernel_inject_panic();
  }

  /** Reports how a relayed connection went; `errno` matters only for `failed`. */
  netEvent(kind: NetEventKind, conn: number, errno = 0): void {
    this.#exports.kernel_net_event(NET_EVENT[kind], conn, errno);
  }

  /** Up to `max` bytes the guest sent on `conn`, copied; `undefined` for an unknown connection. */
  netTake(conn: number, max: number): Outbound | undefined {
    const ret = this.#exports.kernel_net_take(conn, max);
    if (ret < 0) return undefined;
    const length = ret >>> 1;
    const at = unsigned(this.#exports.kernel_scratch());
    this.#refresh();
    return { data: this.#bytes.slice(at, at + length), fin: (ret & 1) === 1 };
  }

  /** Offers bytes the remote end sent on `conn`; returns how many the guest's buffer took. */
  netGive(conn: number, data: Uint8Array): number {
    this.#write(data);
    return this.#exports.kernel_net_give(conn, data.byteLength);
  }

  /** Delivers a datagram from `from` to the guest's UDP `port`; lost when nothing there takes it. */
  netDatagram(port: number, from: SockAddr, data: Uint8Array): void {
    const address = encodeSockaddr(from);
    const joined = new Uint8Array(address.byteLength + data.byteLength);
    joined.set(address);
    joined.set(data, address.byteLength);
    this.#write(joined);
    this.#exports.kernel_net_datagram(port, address.byteLength, data.byteLength);
  }

  /** A host connection to the guest listener for `dest`, from `peer`: the connection id, or `-errno`. */
  netAccept(dest: SockAddr, peer: SockAddr): number {
    const destBytes = encodeSockaddr(dest);
    const peerBytes = encodeSockaddr(peer);
    const joined = new Uint8Array(destBytes.byteLength + peerBytes.byteLength);
    joined.set(destBytes);
    joined.set(peerBytes, destBytes.byteLength);
    this.#write(joined);
    return this.#exports.kernel_net_accept(destBytes.byteLength, peerBytes.byteLength);
  }

  /** Every TCP socket listening now. */
  listeners(): PortEvent[] {
    const records = this.#exports.kernel_listeners();
    const at = unsigned(this.#exports.kernel_scratch());
    const view = this.#refresh();
    return Array.from({ length: records }, (_value, index) => {
      const record = at + index * LISTENER_RECORD_BYTES;
      const length = view.getUint32(record + 4, true);
      return {
        pid: view.getUint32(record, true),
        addr: decodeSockaddr(this.#bytes.slice(record + 8, record + 8 + length)),
        listening: true
      };
    });
  }

  /** Subscribes the host to inotify events on the absolute `path`: the subscription id, or `-errno`. */
  watch(path: string, mask: number): number {
    const encoded = utf8.encode(path);
    this.#write(encoded);
    return this.#exports.kernel_watch(encoded.byteLength, mask);
  }

  unwatch(watch: number): boolean {
    return this.#exports.kernel_unwatch(watch) !== 0;
  }

  /** Events for host subscriptions, oldest first; `wd` is the subscription id, or -1 for an overflow. */
  watchEvents(): InotifyEvent[] {
    const length = this.#exports.kernel_watch_events();
    if (length === 0) return [];
    const at = unsigned(this.#exports.kernel_scratch());
    this.#refresh();
    return inotifyEvents(this.#bytes.slice(at, at + length));
  }

  /** Installs a built-in program's placeholder at `path` in `/bin` or `/usr/bin`: 0, or `-errno`. */
  installProgram(path: string): number {
    const encoded = utf8.encode(path);
    this.#write(encoded);
    return this.#exports.kernel_install_program(encoded.byteLength);
  }

  #write(data: Uint8Array): void {
    const at = unsigned(this.#exports.kernel_buffer(data.byteLength));
    this.#refresh();
    this.#bytes.set(data, at);
  }

  /** Growing wasm memory detaches the old buffer, so an empty view is the only sign to re-read it. */
  #refresh(): DataView {
    if (this.#bytes.byteLength === 0) {
      this.#buffer = this.#exports.memory.buffer;
      this.#bytes = new Uint8Array(this.#buffer);
      this.#words = new Int32Array(this.#buffer);
      this.#view = new DataView(this.#buffer);
    }
    return this.#view;
  }
}
