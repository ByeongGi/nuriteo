import { SpawnRefused } from "./process-host.ts";
import type { Launch, Runner, RunnerEnd, RunnerFactory } from "./process-host.ts";

/** Posted by the runner once the program's entry is about to run; a worker gone before it failed to start. */
export const RUNNER_RUNNING = "nuriteo-runner-running";

const ENOEXEC = 8;

export type WorkerRunnerOptions = {
  /** The worker module every process runs; it receives the `Launch` and loads the program. */
  readonly entry: string;
  /** Image paths the entry can run; any other image fails `nuriteo_spawn` with `ENOEXEC`. */
  readonly programs: ReadonlySet<string>;
};

function refuseUnknown(options: WorkerRunnerOptions, launch: Launch): void {
  if (launch.image.kind !== "script" || !options.programs.has(launch.image.path)) {
    throw new SpawnRefused(ENOEXEC, `no runner for ${launch.image.kind} image ${launch.image.path}`);
  }
}

function isRunning(data: unknown): boolean {
  return typeof data === "object" && data !== null && (data as { readonly kind?: unknown }).kind === RUNNER_RUNNING;
}

/** Runs each process in its own `worker_threads` worker with the launch as `workerData`. */
export async function nodeWorkerRunners(options: WorkerRunnerOptions): Promise<RunnerFactory> {
  const { Worker } = await import("node:worker_threads");
  return (launch) => {
    refuseUnknown(options, launch);
    const worker = new Worker(new URL(options.entry), { workerData: launch });
    let running = false;
    worker.on("message", (data: unknown) => {
      if (isRunning(data)) running = true;
    });
    // Without a listener an uncaught error in the worker would throw in the kernel's thread.
    worker.on("error", () => undefined);
    const gone = new Promise<RunnerEnd>((resolve) => worker.once("exit", () => resolve(running ? "lost" : "start-failed")));
    return { gone, terminate: () => void worker.terminate() };
  };
}

/**
 * Runs each process in its own module `Worker`, posting the launch as its first message. A
 * browser reports no worker exit, so `gone` settles only when the worker fails to load before its
 * program runs or when the host terminates it; the runner turns every other failure into an exit.
 */
export function browserWorkerRunners(options: WorkerRunnerOptions): RunnerFactory {
  return (launch): Runner => {
    refuseUnknown(options, launch);
    const worker = new Worker(options.entry, { type: "module" });
    const gone = Promise.withResolvers<RunnerEnd>();
    let running = false;
    worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (isRunning(event.data)) running = true;
    });
    worker.addEventListener("error", () => {
      if (running) return;
      worker.terminate();
      gone.resolve("start-failed");
    });
    worker.postMessage(launch);
    return {
      gone: gone.promise,
      terminate: () => {
        worker.terminate();
        gone.resolve("lost");
      }
    };
  };
}
