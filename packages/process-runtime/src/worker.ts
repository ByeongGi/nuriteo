import { isTaskId } from "../../protocol/src/kernel-channel/index.ts";
import type { Launch } from "../../browser-host/src/kernel/process-host.ts";
import { IMAGE_KINDS } from "../../browser-host/src/kernel/process-image.ts";
import type { ImageKind } from "../../browser-host/src/kernel/process-image.ts";
import { RUNNER_RUNNING, RUNNER_WAITING } from "../../browser-host/src/kernel/worker-runner.ts";
import { ProcessGone, runProcess } from "./runner.ts";
import type { Faults, HostLink, Process, Programs } from "./runner.ts";

function strings(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string"))
    throw new TypeError(`launch ${what} must be strings`);
  return value;
}

function imageKind(value: unknown): ImageKind {
  const kind = IMAGE_KINDS.find((candidate) => candidate === value);
  if (kind === undefined) throw new TypeError(`launch has unknown image kind ${String(value)}`);
  return kind;
}

/** Checks the launch a host posted; it crossed a thread boundary as plain data. */
export function parseLaunch(value: unknown): Launch {
  if (typeof value !== "object" || value === null) throw new TypeError("launch must be an object");
  const { pid, task, endpoint, image, shared, thread } = value as Record<string, unknown>;
  if (typeof pid !== "number" || typeof task !== "number" || !isTaskId(task))
    throw new TypeError("launch needs a pid and a task id");
  if (typeof endpoint !== "object" || endpoint === null || typeof image !== "object" || image === null)
    throw new TypeError("launch needs an endpoint and an image");
  const { channel, doorbell } = endpoint as Record<string, unknown>;
  if (!(channel instanceof SharedArrayBuffer) || !(doorbell instanceof SharedArrayBuffer))
    throw new TypeError("launch endpoint needs two SharedArrayBuffers");
  const fields = image as Record<string, unknown>;
  if (typeof fields["path"] !== "string") throw new TypeError("launch image needs a path");
  return {
    pid,
    task,
    endpoint: { channel, doorbell },
    image: {
      path: fields["path"],
      ...(typeof fields["called"] === "string" ? { called: fields["called"] } : {}),
      argv: strings(fields["argv"], "argv"),
      envp: strings(fields["envp"], "envp"),
      kind: imageKind(fields["kind"]),
      ...(typeof fields["called"] === "string" ? { called: fields["called"] } : {}),
      ...(typeof fields["resume"] === "number" ? { resume: fields["resume"] } : {})
    },
    shared,
    ...(thread === undefined ? {} : { thread })
  };
}

/**
 * The entry of a process worker: receives the launch (Node `workerData` or first message, or in a
 * browser the message that answers its request for it), reports uncaught errors as exit status 1, and runs the program from `programs`.
 */
export async function runWorker(programs: Programs): Promise<never> {
  let attached: Process | undefined;
  const fail = (error: unknown): void => {
    if (attached === undefined) throw error;
    attached.fail(error);
  };
  let faults: Faults = {
    error: fail,
    unhandledRejection: (_promise, reason) => fail(reason),
    rejectionHandled: () => undefined
  };
  const trapFaults = (trapped: Faults): void => {
    faults = trapped;
  };
  if (typeof process === "object" && typeof process.versions?.node === "string") {
    const { parentPort, workerData } = await import("node:worker_threads");
    if (parentPort === null) throw new Error("a process runner must run in a worker thread");
    process.on("uncaughtException", (error) => {
      if (!(error instanceof ProcessGone)) faults.error(error);
    });
    process.on("unhandledRejection", (reason, promise) => {
      if (!(reason instanceof ProcessGone)) faults.unhandledRejection(promise, reason);
    });
    process.on("rejectionHandled", (promise: Promise<unknown>) => faults.rejectionHandled(promise));
    // A pooled worker starts before its process exists and gets the launch as its first message.
    const launch: unknown = workerData ?? (await new Promise((resolve) => parentPort.once("message", resolve)));
    const host: HostLink = {
      post: (message, transfer = []) => parentPort.postMessage(message, [...transfer] as never[]),
      listen: (listener) => parentPort.on("message", (data: unknown) => listener(data))
    };
    return runProcess(
      parseLaunch(launch),
      host,
      programs,
      (running) => {
        attached = running;
        parentPort.postMessage({ kind: RUNNER_RUNNING });
      },
      trapFaults
    );
  }
  addEventListener("error", (event: ErrorEvent) => {
    event.preventDefault();
    if (!(event.error instanceof ProcessGone)) faults.error(event.error);
  });
  addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
    event.preventDefault();
    if (!(event.reason instanceof ProcessGone)) faults.unhandledRejection(event.promise, event.reason);
  });
  addEventListener("rejectionhandled", (event: PromiseRejectionEvent) => faults.rejectionHandled(event.promise));
  const launch = await new Promise<Launch>((resolve) => {
    addEventListener("message", (event: MessageEvent<unknown>) => resolve(parseLaunch(event.data)), { once: true });
    postMessage({ kind: RUNNER_WAITING });
  });
  const post = globalThis.postMessage.bind(globalThis);
  const listen = globalThis.addEventListener.bind(globalThis);
  const host: HostLink = {
    post: (message, transfer = []) => post(message, { transfer: [...transfer] }),
    listen: (listener) => listen("message", (event: MessageEvent<unknown>) => listener(event.data))
  };
  return runProcess(
    launch,
    host,
    programs,
    (running) => {
      attached = running;
      postMessage({ kind: RUNNER_RUNNING });
    },
    trapFaults
  );
}
