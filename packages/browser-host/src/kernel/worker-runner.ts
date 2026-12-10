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
 */
export const RUNNER_THREAD = { start: "nuriteo-thread-start", stop: "nuriteo-thread-stop", exit: "nuriteo-thread-exit", event: "nuriteo-thread-event" } as const;

/**
 * What the host tells the worker that asked for thread `id`: it could not start, it ended with
 * `exit(code)`, or `stop` ended it. Each thread gets exactly one.
 */
export type ThreadEvent =
  | { readonly kind: typeof RUNNER_THREAD.event; readonly id: number; readonly event: "failed"; readonly message: string }
  | { readonly kind: typeof RUNNER_THREAD.event; readonly id: number; readonly event: "exited"; readonly code: number }
  | { readonly kind: typeof RUNNER_THREAD.event; readonly id: number; readonly event: "stopped" };

const ENOEXEC = 8;

export type WorkerRunnerOptions = {
  /** The worker module every process runs; it receives the `Launch` and loads the program. */
  readonly entry: string;
  /** Image paths the entry can run; any other image fails `nuriteo_spawn` with `ENOEXEC`. */
  readonly programs: ReadonlySet<string>;
  /** Sent with every launch. */
  readonly shared?: unknown;
};

function refuseUnknown(options: WorkerRunnerOptions, launch: Launch): void {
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
type StartWorker = (onMessage: (data: unknown, ports: readonly Transferable[]) => void, onFailed: (message: string) => void) => HostedWorker;

type Thread = { readonly id: number; readonly opened: OpenedChannel; readonly worker: HostedWorker; readonly parent: HostedWorker; running: boolean };

/**
 * The workers of one process: its main runner and the threads its workers ask for. Each thread
 * is a kernel task of the process with its own channel and worker, started with the process's
 * launch plus the requester's payload. Ending a thread ends the threads it started.
 */
class ProcessWorkers {
  readonly #launch: Launch;
  readonly #hooks: RunnerHooks;
  readonly #start: StartWorker;
  readonly #threads = new Set<Thread>();

  constructor(launch: Launch, hooks: RunnerHooks, start: StartWorker) {
    this.#launch = launch;
    this.#hooks = hooks;
    this.#start = start;
  }

  /** Handles a thread request from `from`; false when `data` is not one. */
  handle(from: HostedWorker, data: unknown, ports: readonly Transferable[]): boolean {
    const fields = fieldsOf(data);
    const id = fields?.["id"];
    if (fields?.["kind"] === RUNNER_THREAD.start && typeof id === "number") this.#open(from, id, fields["payload"], ports);
    else if (fields?.["kind"] === RUNNER_THREAD.stop && typeof id === "number") this.#stop(from, id);
    else return false;
    return true;
  }

  terminateAll(): void {
    for (const thread of this.#threads) thread.worker.terminate();
    this.#threads.clear();
  }

  #open(parent: HostedWorker, id: number, payload: unknown, ports: readonly Transferable[]): void {
    let opened;
    try {
      opened = this.#hooks.openThread();
    } catch (error) {
      parent.post({ kind: RUNNER_THREAD.event, id, event: "failed", message: error instanceof Error ? error.message : String(error) } satisfies ThreadEvent, []);
      return;
    }
    const launch: Launch = { ...this.#launch, task: opened.task, endpoint: opened.endpoint, thread: payload };
    const thread: Thread = {
      id,
      opened,
      parent,
      running: false,
      worker: this.#start(
        (data, nested) => {
          if (isKind(data, RUNNER_WAITING)) thread.worker.post(launch, ports);
          else if (isKind(data, RUNNER_RUNNING)) thread.running = true;
          else if (isKind(data, RUNNER_THREAD.exit)) this.#end(thread, { kind: RUNNER_THREAD.event, id, event: "exited", code: Number(fieldsOf(data)?.["code"] ?? 1) }, true);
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
    for (const child of [...this.#threads]) if (child.parent === thread.worker) this.#end(child, { kind: RUNNER_THREAD.event, id: child.id, event: "stopped" }, false);
    thread.worker.terminate();
    this.#hooks.closeThread(thread.opened, exited);
    thread.parent.post(event, []);
  }
}

/** Runs each process in its own `worker_threads` worker with the launch as `workerData`. */
export async function nodeWorkerRunners(options: WorkerRunnerOptions): Promise<RunnerFactory> {
  const { Worker } = await import("node:worker_threads");
  return (launch, hooks) => {
    refuseUnknown(options, launch);
    const worker = new Worker(new URL(options.entry), { workerData: { ...launch, shared: options.shared } });
    const self: HostedWorker = { post: (message, list) => worker.postMessage(message, [...list] as never[]), terminate: () => void worker.terminate() };
    const threads = new ProcessWorkers(launch, hooks, nodeThreadStarter(Worker, options));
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
 * A Node worker reads its launch from `workerData`, so the thread's launch must exist when the
 * worker is constructed: the starter posts nothing and answers no `RUNNER_WAITING`.
 */
function nodeThreadStarter(WorkerClass: typeof import("node:worker_threads").Worker, options: WorkerRunnerOptions): StartWorker {
  return (onMessage, onFailed) => {
    let worker: import("node:worker_threads").Worker | undefined;
    let running = false;
    const hosted: HostedWorker = {
      post: (message, list) => {
        if (worker === undefined) {
          worker = new WorkerClass(new URL(options.entry), { workerData: { ...(message as object), shared: options.shared }, transferList: [...list] as never[] });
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

/**
 * Runs each process in its own module `Worker`, posting the launch when the worker asks for it. A
 * browser reports no worker exit, so `gone` settles only when the worker fails to load before its
 * program runs or when the host terminates it; the runner turns every other failure into an exit.
 */
export function browserWorkerRunners(options: WorkerRunnerOptions): RunnerFactory {
  const startWorker: StartWorker = (onMessage, onFailed) => {
    const worker = new Worker(options.entry, { type: "module" });
    let running = false;
    worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (isKind(event.data, RUNNER_RUNNING)) running = true;
      onMessage(event.data, event.ports);
    });
    worker.addEventListener("error", (event) => {
      if (running) return;
      worker.terminate();
      onFailed(event.message || "the worker failed to load");
    });
    return { post: (message, transfer) => worker.postMessage(message, [...transfer]), terminate: () => worker.terminate() };
  };
  return (launch, hooks): Runner => {
    refuseUnknown(options, launch);
    const gone = Promise.withResolvers<RunnerEnd>();
    const threads = new ProcessWorkers({ ...launch, shared: options.shared }, hooks, startWorker);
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
