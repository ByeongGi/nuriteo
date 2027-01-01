import { attachChannel, isTaskId } from "../../../protocol/src/kernel-channel/index.ts";
import type { ChannelEndpoint, OpenedChannel, TaskId } from "../../../protocol/src/kernel-channel/index.ts";
import { CHANNEL_WORD, readInstructions } from "../../../protocol/src/kernel-channel/layout.ts";
import { INIT_TASK, KernelHost } from "./kernel-host.ts";
import type { KernelHostOptions } from "./kernel-host.ts";
import type { ProcessImage } from "./process-image.ts";

/** What a runner gets to start process `pid`: its channel, bound to the main task, and the image. */
export type Launch = {
  readonly pid: number;
  readonly task: TaskId;
  readonly endpoint: ChannelEndpoint;
  readonly image: ProcessImage;
  /** The runner configuration's shared value, the same for every process. */
  readonly shared?: unknown;
  /** For a thread of the process: what the worker that asked for it sent along, opaque to the host. */
  readonly thread?: unknown;
};

/** How a runner ended without the kernel stopping it: before its program started, or after. */
export type RunnerEnd = "start-failed" | "lost";

/** One running program, typically a worker. */
export type Runner = {
  /** Settles once the runner can make no more calls on its own; never rejects. */
  readonly gone: Promise<RunnerEnd>;
  terminate(): void;
};

/** What a runner may ask of the host for its process: more threads, each a kernel task with its own channel. */
export type RunnerHooks = {
  readonly openThread: (maker?: TaskId) => OpenedChannel;
  /** Closes the channel of a thread whose worker is gone; `exited` when it called `exit` first. */
  readonly closeThread: (thread: OpenedChannel, exited: boolean) => void;
};

/**
 * Starts a runner for a launch. Throw `SpawnRefused` to fail `nuriteo_spawn` with an errno; any
 * other error lets the spawn succeed and the child exit with status 127.
 */
export type RunnerFactory = (launch: Launch, hooks: RunnerHooks) => Runner;

export class SpawnRefused extends Error {
  readonly errno: number;

  constructor(errno: number, message = `spawn refused with errno ${errno}`) {
    super(message);
    this.name = "SpawnRefused";
    this.errno = errno;
  }
}

/** A process the host knows: its tasks' channels and, unless the main thread drives it, its runner. */
type HostedProcess = {
  readonly pid: number;
  readonly tasks: Map<TaskId, Int32Array>;
  /** Threads the runner opened, by task; the kernel reuses the id of a task that exited. */
  readonly threads: Map<TaskId, OpenedChannel>;
  runner: Runner | undefined;
};

export type ProcessSnapshot = {
  readonly processes: readonly { readonly pid: number; readonly tasks: readonly number[]; readonly runner: boolean }[];
  readonly channels: number;
  /** Runners started whose `gone` has not settled: workers that still exist, whether or not the kernel still knows their process. */
  readonly runners: number;
  /** Threads runners opened that are still open. */
  readonly threads: number;
};

/**
 * V8 does not count a SharedArrayBuffer's memory toward collecting the heap that holds it, and the
 * kernel worker's own heap grows too slowly to need a collection: the channel of every exited
 * process (about 1.1 MB, 1 MiB of it the sync slot) stayed allocated until one happened, so a long
 * session ran a tab out of memory. Each time 64 MiB of channels closed, this allocates and drops an
 * ordinary ArrayBuffer of that size, which V8 does count; its pages are never touched, so it costs
 * address space, not memory.
 */
class ClosedChannels {
  static readonly #REPORT_BYTES = 64 << 20;
  #bytes = 0;

  closed(bytes: number): void {
    this.#bytes += bytes;
    if (this.#bytes < ClosedChannels.#REPORT_BYTES) return;
    void new ArrayBuffer(this.#bytes);
    this.#bytes = 0;
  }
}

export type ProcessHostOptions = Omit<KernelHostOptions, "processes"> & { readonly factory: RunnerFactory };

/**
 * Gives every process the kernel starts a runner and a channel, and takes them away when the
 * kernel stops it. A runner that disappears on its own is reported back to the kernel, which
 * turns its process into a zombie for the parent to reap.
 */
export class ProcessHost {
  readonly kernel: KernelHost;
  readonly #factory: RunnerFactory;
  readonly #processes = new Map<number, HostedProcess>();
  readonly #closed = new ClosedChannels();
  #runners = 0;

  private constructor(kernel: KernelHost, factory: RunnerFactory) {
    this.kernel = kernel;
    this.#factory = factory;
  }

  static async boot(source: WebAssembly.Module | BufferSource, options: ProcessHostOptions): Promise<ProcessHost> {
    let host: ProcessHost | undefined;
    const ENOSYS = 38;
    const kernel = await KernelHost.boot(source, {
      ...options,
      onDeath: (error, panic) => {
        if (host !== undefined) host.#stopAll();
        options.onDeath?.(error, panic);
      },
      processes: {
        startProcess: (pid, image) => (host === undefined ? ENOSYS : host.#start(pid, image)),
        stopProcess: (pid) => {
          if (host !== undefined) host.#stop(pid);
        },
        signalPending: (task, pending) => {
          if (host !== undefined) host.#signal(task, pending);
        },
        instructions: (task) => (host === undefined ? 0 : host.#instructions(task))
      }
    });
    host = new ProcessHost(kernel, options.factory);
    return host;
  }

  /**
   * A process with no runner, under `parent` (default: init), for a client such as the main thread.
   * With `root` it runs as root.
   */
  spawn(parent: number = INIT_TASK, root = false): OpenedChannel {
    const opened = this.kernel.spawn(parent, root);
    this.#processes.set(opened.task, {
      pid: opened.task,
      tasks: new Map([[opened.task, words(opened.endpoint)]]),
      threads: new Map(),
      runner: undefined
    });
    return opened;
  }

  /** A thread in the process of `sibling` with its own channel; the caller runs it. */
  thread(sibling: number): OpenedChannel {
    const opened = this.kernel.thread(sibling);
    const pid = this.kernel.pidOf(opened.task);
    const process = pid === undefined ? undefined : this.#processes.get(pid);
    process?.tasks.set(opened.task, words(opened.endpoint));
    return opened;
  }

  /**
   * A client of `task` went away. A process with no runner ends as if killed by `SIGKILL`; a
   * thread's channel closes and its parked calls are dropped. Idempotent.
   */
  release(task: TaskId): boolean {
    const process = this.#processes.get(task);
    if (process === undefined || process.runner !== undefined) {
      let bytes = 0;
      for (const hosted of this.#processes.values()) {
        bytes += hosted.tasks.get(task)?.buffer.byteLength ?? 0;
        hosted.tasks.delete(task);
      }
      const released = this.kernel.release(task);
      if (released) this.#closed.closed(bytes);
      return released;
    }
    this.#forget(process);
    this.kernel.server.postHostEvent({ kind: "runner-lost", task });
    return true;
  }

  snapshot(): ProcessSnapshot {
    const processes = [...this.#processes.values()].map((process) => ({
      pid: process.pid,
      tasks: [...process.tasks.keys()],
      runner: process.runner !== undefined
    }));
    const threads = [...this.#processes.values()].reduce((sum, process) => sum + process.threads.size, 0);
    return { processes, channels: this.kernel.server.channelCount, runners: this.#runners, threads };
  }

  #start(pid: number, image: ProcessImage): number {
    if (!isTaskId(pid)) throw new RangeError(`kernel started invalid pid ${pid}`);
    const opened = this.kernel.server.openChannel(undefined, pid);
    const process: HostedProcess = {
      pid,
      tasks: new Map([[pid, words(opened.endpoint)]]),
      threads: new Map(),
      runner: undefined
    };
    const hooks: RunnerHooks = {
      openThread: (maker = pid) => {
        const thread = this.thread(this.kernel.pidOf(maker) === pid ? maker : pid);
        process.threads.set(thread.task, thread);
        return thread;
      },
      closeThread: (thread, exited) => this.#closeThread(process, thread, exited ? THREAD_EXIT_TURNS : 0)
    };
    try {
      process.runner = this.#factory({ pid, task: pid, endpoint: opened.endpoint, image }, hooks);
    } catch (error) {
      if (error instanceof SpawnRefused) {
        this.#closeChannel(pid, opened.endpoint.channel.byteLength);
        return error.errno;
      }
      this.#processes.set(pid, process);
      this.#ended(process, "start-failed");
      return 0;
    }
    this.#processes.set(pid, process);
    this.#runners += 1;
    void process.runner.gone.then((end) => {
      this.#runners -= 1;
      this.#ended(process, end);
    });
    return 0;
  }

  /** Runs outside kernel calls or posts to the kernel loop, so it never re-enters the kernel. */
  #ended(process: HostedProcess, end: RunnerEnd): void {
    if (this.#processes.get(process.pid) !== process) return;
    this.#forget(process);
    this.kernel.server.postHostEvent(
      end === "start-failed" ? { kind: "start-failed", pid: process.pid } : { kind: "runner-lost", task: process.pid }
    );
  }

  /**
   * The thread's `exit` reached its channel just before the worker said so; the kernel loop runs
   * on this thread, so waiting a few turns lets it take the call before the channel closes.
   */
  #closeThread(process: HostedProcess, thread: OpenedChannel, turns: number): void {
    const { task } = thread;
    // A new thread with the same id means the kernel already took this one's exit.
    if (process.threads.get(task) !== thread) return;
    if (turns > 0 && this.kernel.pidOf(task) !== undefined) {
      setTimeout(() => this.#closeThread(process, thread, turns - 1), 1);
      return;
    }
    process.threads.delete(task);
    if (this.#processes.get(process.pid) === process) this.release(task);
  }

  #stop(pid: number): void {
    const process = this.#processes.get(pid);
    if (process !== undefined) this.#forget(process);
  }

  #instructions(task: number): number {
    if (!isTaskId(task)) return 0;
    for (const process of this.#processes.values()) {
      const channel = process.tasks.get(task);
      if (channel !== undefined) return readInstructions(channel);
    }
    return 0;
  }

  #signal(task: number, pending: boolean): void {
    for (const process of this.#processes.values()) {
      const signal = isTaskId(task) ? process.tasks.get(task) : undefined;
      if (signal === undefined) continue;
      Atomics.store(signal, CHANNEL_WORD.signal, pending ? 1 : 0);
      Atomics.notify(signal, CHANNEL_WORD.signal);
      return;
    }
  }

  #forget(process: HostedProcess): void {
    this.#processes.delete(process.pid);
    for (const [task, words] of process.tasks) this.#closeChannel(task, words.buffer.byteLength);
    process.runner?.terminate();
  }

  #closeChannel(task: TaskId, bytes: number): void {
    if (this.kernel.server.closeChannel(task)) this.#closed.closed(bytes);
  }

  #stopAll(): void {
    for (const process of [...this.#processes.values()]) process.runner?.terminate();
  }
}

const THREAD_EXIT_TURNS = 50;

function words(endpoint: ChannelEndpoint): Int32Array {
  return attachChannel(endpoint).words;
}
