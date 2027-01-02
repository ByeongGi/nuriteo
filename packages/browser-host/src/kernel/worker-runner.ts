import { CodeKeeper } from "./code-keeper.ts";
import { withArena } from "./cpu-emulator.ts";
import { SpawnRefused } from "./process-host.ts";
import type { OpenedChannel } from "../../../protocol/src/kernel-channel/index.ts";
import type { Launch, Runner, RunnerEnd, RunnerFactory, RunnerHooks } from "./process-host.ts";

/** Posted by the runner once the program's entry is about to run; a worker gone before it failed to start. */
export const RUNNER_RUNNING = "nuriteo-runner-running";

/** Posted by a browser runner once it listens for its launch; a message posted before that is lost. */
export const RUNNER_WAITING = "nuriteo-runner-waiting";

/**
 * Thread requests a process's workers send their host. `start` carries an opaque `payload` the
 * thread receives as `Launch.thread`, and the ports it holds; `stop` ends the thread `id` at once.
 * A thread worker sends `exit` right before its `exit` syscall.
 *
 * A thread ends with the worker that asked for it, as a worker of Node does, unless `start` has
 * `lasting: true`: such a thread is the process's, as a thread of Linux is, and goes on after
 * the one that started it has ended.
 */
export const RUNNER_THREAD = {
  start: "nuriteo-thread-start",
  stop: "nuriteo-thread-stop",
  exit: "nuriteo-thread-exit",
  event: "nuriteo-thread-event"
} as const;

/**
 * What the host tells the worker that asked for thread `id`: it could not start, it ended with
 * `exit(code)`, or `stop` ended it. Each thread gets exactly one.
 */
export type ThreadEvent =
  | {
      readonly kind: typeof RUNNER_THREAD.event;
      readonly id: number;
      readonly event: "failed";
      readonly message: string;
    }
  | { readonly kind: typeof RUNNER_THREAD.event; readonly id: number; readonly event: "exited"; readonly code: number }
  | { readonly kind: typeof RUNNER_THREAD.event; readonly id: number; readonly event: "stopped" };

const ENOEXEC = 8;

export type WorkerRunnerOptions = {
  /** The worker module every process runs; it receives the `Launch` and loads the program. */
  readonly entry: string;
  /** Built-in image paths the entry can run. A wasm image runs from its bytes; any other image fails `nuriteo_spawn` with `ENOEXEC`. */
  readonly programs: ReadonlySet<string>;
  /** Sent with every launch. */
  readonly shared?: unknown;
  /** Workers kept loaded ahead of demand; see `WarmPool`. Browsers default to `BROWSER_WARM`, Node to 0. */
  readonly warm?: number;
};

/**
 * In Chrome a worker loads in about 15 ms and an idle one holds about 2.4 MB of heap; with four,
 * back-to-back short processes (a script's `true`, `test`, `sh -c`) rarely wait for one to load.
 */
export const BROWSER_WARM = 4;

/**
 * Workers loaded ahead of demand. Each serves exactly one task, a process's main thread or one of
 * its threads, and never returns to the pool, so a program shares its worker only with the runner
 * module's own top-level code, never with another program or thread. `take` hands out the oldest,
 * loaded or still loading, and refills the pool after the current call; a pooled worker that fails
 * to load ends the pooling, since every other would fail the same way.
 */
class WarmPool<Slot> {
  readonly #slots: Slot[] = [];
  readonly #warm: number;
  readonly #create: (failedUnclaimed: () => void) => Slot;
  #failing = false;

  constructor(warm: number, create: (failedUnclaimed: () => void) => Slot) {
    this.#warm = warm;
    this.#create = create;
    this.#refill();
  }

  take(): Slot | undefined {
    const slot = this.#slots.shift();
    if (this.#warm > 0) setTimeout(() => this.#refill(), 0);
    return slot;
  }

  #refill(): void {
    while (!this.#failing && this.#slots.length < this.#warm) {
      const slot = this.#create(() => {
        this.#failing = true;
        const at = this.#slots.indexOf(slot);
        if (at >= 0) this.#slots.splice(at, 1);
      });
      this.#slots.push(slot);
    }
  }
}

/**
 * The entry runs a wasm image from its bytes and a script image only as one of its built-ins. An
 * ELF image needs a CPU emulator, which is `rv64` of `shared` (see
 * ./cpu-emulator.ts); without one it is refused like any unknown format.
 */
function refuseUnknown(options: WorkerRunnerOptions, launch: Launch): void {
  if (launch.image.kind === "wasm") return;
  const { shared } = options;
  if (launch.image.kind === "elf" && typeof shared === "object" && shared !== null && "rv64" in shared) return;
  if (launch.image.kind !== "script" || !options.programs.has(launch.image.path)) {
    throw new SpawnRefused(ENOEXEC, `no runner for ${launch.image.kind} image ${launch.image.path}`);
  }
}

type Fields = Readonly<Record<string, unknown>>;

function fieldsOf(data: unknown): Fields | undefined {
  return typeof data === "object" && data !== null ? (data as Fields) : undefined;
}

function isKind(data: unknown, kind: string): boolean {
  return fieldsOf(data)?.["kind"] === kind;
}

/** One started worker, as both kinds of host drive it. */
type HostedWorker = {
  readonly post: (message: unknown, transfer: readonly Transferable[]) => void;
  readonly terminate: () => void;
};

/** How a host starts a worker: `onMessage` gets every message with the ports it carried, `onFailed` a load error before it ran. */
type StartWorker = (
  onMessage: (data: unknown, ports: readonly Transferable[]) => void,
  onFailed: (message: string) => void
) => HostedWorker;

type Thread = {
  readonly id: number;
  readonly opened: OpenedChannel;
  readonly worker: HostedWorker;
  readonly parent: HostedWorker;
  /** Whether it outlives the thread that asked for it. */
  readonly lasting: boolean;
  running: boolean;
};

/**
 * The workers of one process: its main runner and the threads its workers ask for. Each thread
 * is a kernel task of the process with its own channel and worker, started with the process's
 * launch plus the requester's payload. Ending a thread ends the threads it started, except
 * those that were asked to last.
 */
class ProcessWorkers {
  readonly #launch: Launch;
  readonly #hooks: RunnerHooks;
  readonly #start: StartWorker;
  readonly #keeper: CodeKeeper;
  readonly #threads = new Set<Thread>();

  constructor(launch: Launch, hooks: RunnerHooks, start: StartWorker, keeper: CodeKeeper) {
    this.#keeper = keeper;
    this.#launch = launch;
    this.#hooks = hooks;
    this.#start = start;
  }

  /** Handles a thread request from `from`, or a module to hold; false when `data` is neither. */
  handle(from: HostedWorker, data: unknown, ports: readonly Transferable[]): boolean {
    const fields = fieldsOf(data);
    const id = fields?.["id"];
    if (fields?.["kind"] === RUNNER_THREAD.start && typeof id === "number")
      this.#open(from, id, fields["payload"], ports, fields["lasting"] === true);
    else if (fields?.["kind"] === RUNNER_THREAD.stop && typeof id === "number") this.#stop(from, id);
    else return this.#keeper.handle(data);
    return true;
  }

  terminateAll(): void {
    for (const thread of this.#threads) thread.worker.terminate();
    this.#threads.clear();
  }

  #open(parent: HostedWorker, id: number, payload: unknown, ports: readonly Transferable[], lasting: boolean): void {
    let opened;
    try {
      // The new thread starts with what the one that makes it has: its namespaces, its filters.
      const maker = [...this.#threads].find((thread) => thread.worker === parent);
      opened = this.#hooks.openThread(maker?.opened.task);
    } catch (error) {
      parent.post(
        {
          kind: RUNNER_THREAD.event,
          id,
          event: "failed",
          message: error instanceof Error ? error.message : String(error)
        } satisfies ThreadEvent,
        []
      );
      return;
    }
    const launch: Launch = { ...this.#launch, task: opened.task, endpoint: opened.endpoint, thread: payload };
    const thread: Thread = {
      id,
      opened,
      parent,
      lasting,
      running: false,
      worker: this.#start(
        (data, nested) => {
          if (isKind(data, RUNNER_WAITING)) thread.worker.post(launch, ports);
          else if (isKind(data, RUNNER_RUNNING)) thread.running = true;
          else if (isKind(data, RUNNER_THREAD.exit))
            this.#end(
              thread,
              { kind: RUNNER_THREAD.event, id, event: "exited", code: Number(fieldsOf(data)?.["code"] ?? 1) },
              true
            );
          else this.handle(thread.worker, data, nested);
        },
        (message) => this.#end(thread, { kind: RUNNER_THREAD.event, id, event: "failed", message }, false)
      )
    };
    this.#threads.add(thread);
  }

  #stop(parent: HostedWorker, id: number): void {
    const thread = [...this.#threads].find((candidate) => candidate.parent === parent && candidate.id === id);
    if (thread !== undefined) this.#end(thread, { kind: RUNNER_THREAD.event, id, event: "stopped" }, false);
  }

  #end(thread: Thread, event: ThreadEvent, exited: boolean): void {
    if (!this.#threads.delete(thread)) return;
    for (const child of [...this.#threads])
      if (child.parent === thread.worker && !child.lasting)
        this.#end(child, { kind: RUNNER_THREAD.event, id: child.id, event: "stopped" }, false);
    thread.worker.terminate();
    this.#hooks.closeThread(thread.opened, exited);
    thread.parent.post(event, []);
  }
}

type NodeWorker = import("node:worker_threads").Worker;

/** A Node worker for one task: a new one gets its launch as `workerData`, a pooled one as its first message. */
type NodeSlot = { readonly start: (message: object, transfer: readonly Transferable[]) => NodeWorker };

/** Node workers, pooled when `warm` opts in; a pooled worker does not keep the thread alive until it has a launch. */
function nodeSlots(
  WorkerClass: typeof import("node:worker_threads").Worker,
  options: WorkerRunnerOptions
): () => NodeSlot {
  const entry = new URL(options.entry);
  const pool = new WarmPool<NodeSlot>(options.warm ?? 0, (failedUnclaimed) => {
    const worker = new WorkerClass(entry);
    worker.unref();
    let claimed = false;
    worker.on("error", () => undefined);
    worker.once("exit", () => {
      if (!claimed) failedUnclaimed();
    });
    return {
      start: (message, transfer) => {
        claimed = true;
        worker.ref();
        worker.postMessage(message, [...transfer] as never[]);
        return worker;
      }
    };
  });
  const fresh: NodeSlot = {
    start: (message, transfer) =>
      new WorkerClass(entry, { workerData: message, transferList: [...transfer] as never[] })
  };
  return () => pool.take() ?? fresh;
}

/** Runs each process and thread in its own `worker_threads` worker. */
export async function nodeWorkerRunners(given: WorkerRunnerOptions): Promise<RunnerFactory> {
  const options = { ...given, shared: withArena(given.shared) };
  const { Worker } = await import("node:worker_threads");
  const slot = nodeSlots(Worker, options);
  const keeper = new CodeKeeper();
  return (launch, hooks) => {
    refuseUnknown(options, launch);
    const worker = slot().start({ ...launch, shared: options.shared }, []);
    const self: HostedWorker = {
      post: (message, list) => worker.postMessage(message, [...list] as never[]),
      terminate: () => void worker.terminate()
    };
    const threads = new ProcessWorkers(launch, hooks, nodeThreadStarter(slot, options), keeper);
    let running = false;
    worker.on("message", (data: unknown) => {
      if (isKind(data, RUNNER_RUNNING)) running = true;
      else threads.handle(self, data, transferablesIn(data));
    });
    // Without a listener an uncaught error in the worker would throw in the kernel's thread.
    worker.on("error", () => undefined);
    const gone = new Promise<RunnerEnd>((resolve) =>
      worker.once("exit", () => {
        threads.terminateAll();
        resolve(running ? "lost" : "start-failed");
      })
    );
    return {
      gone,
      terminate: () => {
        threads.terminateAll();
        void worker.terminate();
      }
    };
  };
}

/**
 * A new Node worker reads its launch from `workerData`, so the thread's launch must exist when the
 * worker starts: the first post starts it, and no `RUNNER_WAITING` comes from it.
 */
function nodeThreadStarter(slot: () => NodeSlot, options: WorkerRunnerOptions): StartWorker {
  return (onMessage, onFailed) => {
    let worker: NodeWorker | undefined;
    let running = false;
    const hosted: HostedWorker = {
      post: (message, list) => {
        if (worker === undefined) {
          worker = slot().start({ ...(message as object), shared: options.shared }, list);
          worker.on("message", (data: unknown) => {
            if (isKind(data, RUNNER_RUNNING)) running = true;
            onMessage(data, transferablesIn(data));
          });
          worker.on("error", () => undefined);
          worker.once("exit", () => {
            if (!running) onFailed("the thread's worker exited before its program ran");
          });
          return;
        }
        worker.postMessage(message, [...list] as never[]);
      },
      terminate: () => void worker?.terminate()
    };
    // The launch is the first post; ask for it as a browser worker would.
    queueMicrotask(() => onMessage({ kind: RUNNER_WAITING }, []));
    return hosted;
  };
}

/** A Node worker's message carries its ports inside the data; a thread request lists them in `ports`. */
function transferablesIn(data: unknown): readonly Transferable[] {
  const ports = fieldsOf(data)?.["ports"];
  return Array.isArray(ports) ? (ports as Transferable[]) : [];
}

/** A module worker started before its task is known; `claim` binds it to one, replaying a `RUNNER_WAITING` it already sent. */
type BrowserSlot = { readonly claim: StartWorker };

function browserSlot(entry: string, failedUnclaimed: () => void): BrowserSlot {
  const worker = new Worker(entry, { type: "module" });
  let owner:
    | {
        readonly onMessage: (data: unknown, ports: readonly Transferable[]) => void;
        readonly onFailed: (message: string) => void;
      }
    | undefined;
  let waiting = false;
  let running = false;
  worker.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (isKind(event.data, RUNNER_RUNNING)) running = true;
    if (owner === undefined) waiting ||= isKind(event.data, RUNNER_WAITING);
    else owner.onMessage(event.data, event.ports);
  });
  worker.addEventListener("error", (event) => {
    if (running) return;
    worker.terminate();
    if (owner === undefined) failedUnclaimed();
    else owner.onFailed(event.message || "the worker failed to load");
  });
  return {
    claim: (onMessage, onFailed) => {
      owner = { onMessage, onFailed };
      // The caller keeps the returned worker before it can answer, as a fresh worker's first message arrives later too.
      if (waiting) queueMicrotask(() => onMessage({ kind: RUNNER_WAITING }, []));
      return {
        post: (message, transfer) => worker.postMessage(message, [...transfer]),
        terminate: () => worker.terminate()
      };
    }
  };
}

/**
 * Runs each process and thread in its own module `Worker`, posting the launch when the worker asks
 * for it. A browser reports no worker exit, so `gone` settles only when the worker fails to load
 * before its program runs or when the host terminates it; the runner turns every other failure
 * into an exit.
 */
export function browserWorkerRunners(given: WorkerRunnerOptions): RunnerFactory {
  const options = { ...given, shared: withArena(given.shared) };
  const pool = new WarmPool<BrowserSlot>(options.warm ?? BROWSER_WARM, (failedUnclaimed) =>
    browserSlot(options.entry, failedUnclaimed)
  );
  const startWorker: StartWorker = (onMessage, onFailed) =>
    (pool.take() ?? browserSlot(options.entry, () => undefined)).claim(onMessage, onFailed);
  const keeper = new CodeKeeper();
  return (launch, hooks): Runner => {
    refuseUnknown(options, launch);
    const gone = Promise.withResolvers<RunnerEnd>();
    const threads = new ProcessWorkers({ ...launch, shared: options.shared }, hooks, startWorker, keeper);
    const self: HostedWorker = startWorker(
      (data, ports) => {
        if (isKind(data, RUNNER_WAITING)) self.post({ ...launch, shared: options.shared }, []);
        else threads.handle(self, data, ports);
      },
      () => {
        threads.terminateAll();
        gone.resolve("start-failed");
      }
    );
    return {
      gone: gone.promise,
      terminate: () => {
        threads.terminateAll();
        self.terminate();
        gone.resolve("lost");
      }
    };
  };
}
