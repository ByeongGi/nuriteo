import { SpawnRefused } from "./process-host.ts";
import type { Launch, Runner, RunnerEnd, RunnerFactory } from "./process-host.ts";

/** Posted by the runner once the program's entry is about to run; a worker gone before it failed to start. */
export const RUNNER_RUNNING = "nuriteo-runner-running";

/** Posted by a browser runner once it listens for its launch; a message posted before that is lost. */
export const RUNNER_WAITING = "nuriteo-runner-waiting";

const ENOEXEC = 8;

export type WorkerRunnerOptions = {
  /** The worker module every process runs; it receives the `Launch` and loads the program. */
  readonly entry: string;
  /** Image paths the entry can run; any other image fails `nuriteo_spawn` with `ENOEXEC`. */
  readonly programs: ReadonlySet<string>;
  /** Sent with every launch. */
  readonly shared?: unknown;
  /** Workers kept loaded ahead of demand; see `pooled`. Browsers default to `BROWSER_WARM`, Node to 0. */
  readonly warm?: number;
};

/**
 * In Chrome a worker loads in about 15 ms and an idle one holds about 2.4 MB of heap; with four,
 * back-to-back short processes (a script's `true`, `test`, `sh -c`) rarely wait for one to load.
 */
export const BROWSER_WARM = 4;

/** The launch as a runner receives it. */
type LaunchMessage = Launch & { readonly shared?: unknown };

/** A worker that will run one process: started ahead of its launch or for it. */
type ProcessWorker = { readonly launch: (message: LaunchMessage) => Runner };

/** Starts a worker; `failedUnlaunched` runs if it fails to load before it was given a launch. */
type StartWorker = (pooled: boolean, failedUnlaunched: () => void) => ProcessWorker;

function refuseUnknown(options: WorkerRunnerOptions, launch: Launch): void {
  if (launch.image.kind !== "script" || !options.programs.has(launch.image.path)) {
    throw new SpawnRefused(ENOEXEC, `no runner for ${launch.image.kind} image ${launch.image.path}`);
  }
}

function isKind(data: unknown, kind: string): boolean {
  return typeof data === "object" && data !== null && (data as { readonly kind?: unknown }).kind === kind;
}

/**
 * Gives each launch a worker of its own: the oldest pooled worker, loaded or still loading, else a
 * new one. A worker runs one process and never returns to the pool, so a program shares its
 * worker only with the runner module's own top-level code, never with another program. After each
 * launch the pool is refilled to `warm` outside the spawn call; a pooled worker that fails to load
 * ends the pooling, since every other would fail the same way.
 */
function pooled(options: WorkerRunnerOptions, warm: number, start: StartWorker): RunnerFactory {
  const pool: ProcessWorker[] = [];
  let failing = false;
  const refill = (): void => {
    while (!failing && pool.length < warm) {
      const worker = start(true, () => {
        failing = true;
        const at = pool.indexOf(worker);
        if (at >= 0) pool.splice(at, 1);
      });
      pool.push(worker);
    }
  };
  refill();
  return (launch) => {
    refuseUnknown(options, launch);
    const worker = pool.shift() ?? start(false, () => undefined);
    if (warm > 0) setTimeout(refill, 0);
    return worker.launch({ ...launch, shared: options.shared });
  };
}

/**
 * Runs each process in its own `worker_threads` worker: a new one gets the launch as `workerData`,
 * a pooled one (opt-in with `warm`) as its first message. A pooled worker does not keep the
 * thread alive until it has a launch.
 */
export async function nodeWorkerRunners(options: WorkerRunnerOptions): Promise<RunnerFactory> {
  const { Worker } = await import("node:worker_threads");
  const entry = new URL(options.entry);
  const watch = (worker: InstanceType<typeof Worker>): Runner => {
    let running = false;
    worker.on("message", (data: unknown) => {
      if (isKind(data, RUNNER_RUNNING)) running = true;
    });
    // Without a listener an uncaught error in the worker would throw in the kernel's thread.
    worker.on("error", () => undefined);
    const gone = new Promise<RunnerEnd>((resolve) => worker.once("exit", () => resolve(running ? "lost" : "start-failed")));
    return { gone, terminate: () => void worker.terminate() };
  };
  return pooled(options, options.warm ?? 0, (pooledWorker, failedUnlaunched) => {
    if (!pooledWorker) return { launch: (message) => watch(new Worker(entry, { workerData: message })) };
    const worker = new Worker(entry);
    worker.unref();
    const runner = watch(worker);
    let launched = false;
    void runner.gone.then(() => {
      if (!launched) failedUnlaunched();
    });
    return {
      launch(message) {
        launched = true;
        worker.ref();
        worker.postMessage(message);
        return runner;
      }
    };
  });
}

/**
 * Runs each process in its own module `Worker`, posting the launch once the worker asks for it
 * (a message posted before it listens is lost). A browser reports no worker exit, so `gone`
 * settles only when the worker fails to load before its program runs or when the host terminates
 * it; the runner turns every other failure into an exit.
 */
export function browserWorkerRunners(options: WorkerRunnerOptions): RunnerFactory {
  return pooled(options, options.warm ?? BROWSER_WARM, (_pooled, failedUnlaunched) => {
    const worker = new Worker(options.entry, { type: "module" });
    const gone = Promise.withResolvers<RunnerEnd>();
    let message: LaunchMessage | undefined;
    let waiting = false;
    let running = false;
    worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (isKind(event.data, RUNNER_WAITING)) {
        waiting = true;
        if (message !== undefined) worker.postMessage(message);
      }
      if (isKind(event.data, RUNNER_RUNNING)) running = true;
    });
    worker.addEventListener("error", () => {
      if (running) return;
      worker.terminate();
      if (message === undefined) failedUnlaunched();
      else gone.resolve("start-failed");
    });
    return {
      launch(launched) {
        message = launched;
        if (waiting) worker.postMessage(launched);
        return {
          gone: gone.promise,
          terminate: () => {
            worker.terminate();
            gone.resolve("lost");
          }
        };
      }
    };
  });
}
