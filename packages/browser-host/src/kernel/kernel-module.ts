/** One instance of `kernel_wasm.wasm`: frames in, replies out, host services through imports. */

import { decodeProcessImage } from "./process-image.ts";
import type { ProcessServices } from "./process-image.ts";

export const SLOT_NUMBER = Object.freeze({ sync: 0, park: 1 });

export type SlotNumber = (typeof SLOT_NUMBER)[keyof typeof SLOT_NUMBER];

export const SUBMIT_OUTCOME = Object.freeze({ done: 0, blocked: 1, exited: 2 });

/** Services the kernel asks of the worker that hosts it. */
export type KernelServices = {
  readonly wakeAt: (deadlineNs: bigint) => void;
  readonly monotonicNs: () => bigint;
  readonly cpuCount: number;
  readonly memoryBytes: bigint;
  /** Without it the kernel cannot start processes: `nuriteo_spawn` fails with `ENOSYS`. */
  readonly processes?: ProcessServices;
};

/** A reply as the module left it: `output` is a view into wasm memory, valid until the next call. */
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
  readonly kernel_boot: () => void;
  readonly kernel_reply: () => number;
  readonly kernel_request: (len: number) => number;
  readonly kernel_submit: (task: number, slot: number, len: number) => number;
  readonly kernel_next_completion: () => number;
  readonly kernel_tick: () => number;
  readonly kernel_cancel: (task: number, slot: number) => number;
  readonly kernel_create_process: (parent: number) => number;
  readonly kernel_create_thread: (sibling: number) => number;
  readonly kernel_pid_of: (task: number) => number;
  readonly kernel_start_failed: (pid: number) => number;
  readonly kernel_runner_lost: (task: number) => number;
  readonly kernel_enosys_counts: () => number;
  readonly kernel_scratch: () => number;
  readonly kernel_inject_panic: () => void;
};

const EXPORTED_FUNCTIONS = [
  "kernel_boot",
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
  "kernel_inject_panic"
] as const;

/** Byte offsets of `ReplyHeader` in crates/kernel-wasm/src/lib.rs. */
const REPLY = Object.freeze({ ret: 0, task: 8, slot: 12, output: 16, outputLen: 20, pending: 24 });
const ENOSYS_RECORD_BYTES = 16;
const RANDOM_CHUNK = 65_536;
const TWO_POW_32 = 2 ** 32;
const ENOSYS = 38;

type PanicCell = { message: string | undefined };

function hasExports(exports: WebAssembly.Exports): exports is WebAssembly.Exports & Exports {
  return exports["memory"] instanceof WebAssembly.Memory && EXPORTED_FUNCTIONS.every((name) => typeof exports[name] === "function");
}

function wallClockNs(): bigint {
  const origin = performance.timeOrigin;
  const whole = Math.trunc(origin);
  return BigInt(whole) * 1_000_000n + BigInt(Math.round((origin - whole + performance.now()) * 1e6));
}

export class KernelModule {
  readonly #exports: Exports;
  readonly #replyAddress: number;
  #buffer: ArrayBuffer;
  #bytes: Uint8Array;
  #view: DataView;
  readonly #panic: PanicCell;

  private constructor(exports: Exports, panic: PanicCell) {
    this.#exports = exports;
    this.#buffer = exports.memory.buffer;
    this.#bytes = new Uint8Array(this.#buffer);
    this.#view = new DataView(this.#buffer);
    exports.kernel_boot();
    this.#replyAddress = exports.kernel_reply();
    this.#panic = panic;
  }

  /** Compiles or instantiates the module and boots its kernel. */
  static async instantiate(source: WebAssembly.Module | BufferSource, services: KernelServices): Promise<KernelModule> {
    const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
    let memory: WebAssembly.Memory | undefined;
    const bytes = (ptr: number, len: number): Uint8Array<ArrayBuffer> => {
      const buffer = memory?.buffer;
      if (!(buffer instanceof ArrayBuffer)) throw new KernelModuleError("kernel memory is missing or shared");
      return new Uint8Array(buffer, ptr, len);
    };
    const panic: PanicCell = { message: undefined };
    const imports = {
      nuriteo_kernel_host: {
        now_ns: wallClockNs,
        monotonic_ns: services.monotonicNs,
        random: (ptr: number, len: number) => {
          for (let at = 0; at < len; at += RANDOM_CHUNK) crypto.getRandomValues(bytes(ptr + at, Math.min(RANDOM_CHUNK, len - at)));
        },
        wake_at_ns: services.wakeAt,
        cpu_count: () => services.cpuCount,
        memory_bytes: () => BigInt.asIntN(64, services.memoryBytes),
        storage_commit: () => 0,
        panic: (ptr: number, len: number) => {
          panic.message = new TextDecoder().decode(bytes(ptr, len).slice());
        },
        start_process: (pid: number, ptr: number, len: number) =>
          services.processes?.startProcess(pid, decodeProcessImage(bytes(ptr, len))) ?? ENOSYS,
        stop_process: (pid: number) => services.processes?.stopProcess(pid),
        signal_pending: (task: number, pending: number) => services.processes?.signalPending(task, pending !== 0)
      }
    };
    const instance = await WebAssembly.instantiate(module, imports);
    const exports = instance.exports;
    if (!hasExports(exports)) throw new KernelModuleError("module does not export the kernel ABI");
    memory = exports.memory;
    return new KernelModule(exports, panic);
  }

  /** The panic message the kernel reported before it trapped, if it did. */
  get panicMessage(): string | undefined {
    return this.#panic.message;
  }

  /** Copies `frame` into the module and submits it. On `done`, read the reply with `reply()`. */
  submit(task: number, slot: SlotNumber, frame: Uint8Array): number {
    const address = this.#exports.kernel_request(frame.byteLength);
    if (address === 0) throw new KernelModuleError(`frame of ${frame.byteLength} bytes exceeds the kernel's request buffer`);
    this.#memory().set(frame, address);
    return this.#exports.kernel_submit(task, slot, frame.byteLength);
  }

  /** The reply `submit` or `nextCompletion` left in the header. */
  reply(): Reply {
    const view = this.#refresh();
    const at = this.#replyAddress;
    const output = view.getUint32(at + REPLY.output, true);
    return {
      task: view.getUint32(at + REPLY.task, true),
      slot: view.getUint32(at + REPLY.slot, true),
      ret: view.getInt32(at + REPLY.ret + 4, true) * TWO_POW_32 + view.getUint32(at + REPLY.ret, true),
      output: this.#bytes.subarray(output, output + view.getUint32(at + REPLY.outputLen, true))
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

  createProcess(parent: number): number | undefined {
    const task = this.#exports.kernel_create_process(parent);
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
    const at = this.#exports.kernel_scratch();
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

  #memory(): Uint8Array {
    this.#refresh();
    return this.#bytes;
  }

  /** Growing wasm memory detaches the old buffer, so an empty view is the only sign to re-read it. */
  #refresh(): DataView {
    if (this.#bytes.byteLength === 0) {
      this.#buffer = this.#exports.memory.buffer;
      this.#bytes = new Uint8Array(this.#buffer);
      this.#view = new DataView(this.#buffer);
    }
    return this.#view;
  }
}
