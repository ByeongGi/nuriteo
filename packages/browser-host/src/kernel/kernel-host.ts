import { BLOCKED, done, EXITED, FRAME, FRAME_FIELD, isTaskId, KernelServer, retSizedTailStart } from "../../../protocol/src/kernel-channel/index.ts";
import type { KernelHandler, OpenedChannel, Outcome, SlotName, TaskId } from "../../../protocol/src/kernel-channel/index.ts";
import type { FrameView } from "../../../protocol/src/kernel-channel/frame.ts";
import { KernelModule, SLOT_NUMBER, SUBMIT_OUTCOME } from "./kernel-module.ts";
import type { Reply } from "./kernel-module.ts";
import type { ProcessServices } from "./process-image.ts";

/** The kernel's initial process (pid 1). It has no worker and no channel. */
export const INIT_TASK = 1;

/** Runner outcomes the host reports outside a kernel call, through `server.postHostEvent`. */
export type HostEvent =
  | { readonly kind: "start-failed"; readonly pid: number }
  | { readonly kind: "runner-lost"; readonly task: number };

export type KernelHostOptions = {
  readonly cpuCount?: number;
  readonly memoryBytes?: bigint;
  readonly processes?: ProcessServices;
  readonly onDeath?: (error: unknown, panicMessage: string | undefined) => void;
};

const SLOT_NAME: Readonly<Record<number, SlotName>> = Object.freeze({ [SLOT_NUMBER.sync]: "sync", [SLOT_NUMBER.park]: "park" });

/** Rounds a kernel deadline up to the next microsecond so the server never fires before the kernel's clock agrees. */
function deadlineMs(deadlineNs: bigint): number {
  return Math.ceil(Number(deadlineNs) / 1_000) / 1_000;
}

function monotonicNs(): bigint {
  return BigInt(Math.round(performance.now() * 1e6));
}

function u32At(frame: Uint8Array, at: number): number {
  return ((frame[at] ?? 0) | ((frame[at + 1] ?? 0) << 8) | ((frame[at + 2] ?? 0) << 16) | ((frame[at + 3] ?? 0) << 24)) >>> 0;
}

/** The bytes the header claims, capped at the slot; the kernel rejects a frame that lies. */
function frameLength(frame: Uint8Array): number {
  return Math.min(FRAME.headerLength + u32At(frame, FRAME_FIELD.inLen) + u32At(frame, FRAME_FIELD.outLen), frame.byteLength);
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
  readonly #module: KernelModule;
  readonly #onDeath: KernelHostOptions["onDeath"];
  #deadlineNs: bigint | undefined;
  #dead = false;

  private constructor(module: KernelModule, onDeath: KernelHostOptions["onDeath"]) {
    this.#module = module;
    this.#onDeath = onDeath;
  }

  static async boot(source: WebAssembly.Module | BufferSource, options: KernelHostOptions = {}): Promise<KernelHost> {
    let wakeAt: ((deadline: bigint) => void) | undefined;
    const module = await KernelModule.instantiate(source, {
      wakeAt: (deadline) => wakeAt?.(deadline),
      monotonicNs,
      cpuCount: options.cpuCount ?? navigator.hardwareConcurrency,
      memoryBytes: options.memoryBytes ?? 4n << 30n,
      ...(options.processes === undefined ? {} : { processes: options.processes })
    });
    const host = new KernelHost(module, options.onDeath);
    wakeAt = (deadline) => host.#wakeAt(deadline);
    return host;
  }

  get dead(): boolean {
    return this.#dead;
  }

  run(): Promise<void> {
    return this.server.run(this);
  }

  /** Creates a process under `parent` and opens its channel. */
  spawn(parent: number = INIT_TASK): OpenedChannel {
    return this.#open(this.#call(() => this.#module.createProcess(parent)), `parent task ${parent}`);
  }

  /** Adds a thread to the process of `sibling` and opens its channel. */
  thread(sibling: number): OpenedChannel {
    return this.#open(this.#call(() => this.#module.createThread(sibling)), `sibling task ${sibling}`);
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
    this.#call(() => {
      if (event.kind === "start-failed") this.#module.startFailed(event.pid);
      else this.#module.runnerLost(event.task);
      this.#drain();
    });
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
    if (!isTaskId(reply.task) || slot === undefined) throw new Error(`kernel completed unknown task ${reply.task} slot ${reply.slot}`);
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
