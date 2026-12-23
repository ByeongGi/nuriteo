import { RUNNER_THREAD } from "../../browser-host/src/kernel/worker-runner.ts";
import type { ThreadEvent } from "../../browser-host/src/kernel/worker-runner.ts";
import type { HostLink } from "../../process-runtime/src/runner.ts";

import type { PortHub } from "./bindings/messaging.ts";

/** What every thread of one process shares: the last thread id given out, and the prefix of its broadcast channel names. */
export type ThreadShared = { readonly ids: Int32Array; readonly broadcastScope: string };

/**
 * A worker thread's start, as its parent's `Worker` sends it through the host (`Launch.thread`).
 * `envPort` is the far end of the parent's `worker.messagePort`; `env` is the thread's own
 * variables, or for `SHARE_ENV` the memory every sharing thread reads and writes.
 */
export type ThreadPayload = {
  readonly threadId: number;
  readonly name: string;
  readonly env: Readonly<Record<string, string>> | SharedArrayBuffer;
  readonly execArgv: readonly string[];
  readonly resourceLimits: readonly number[];
  readonly isInternal: boolean;
  readonly shared: ThreadShared;
  readonly envPort: object;
  /** The inboxes of `envPort`, which the parent made with it. */
  readonly envBoxes: readonly [SharedArrayBuffer, SharedArrayBuffer] | null;
};

/** Which thread of its process a runtime is. */
export type ThreadRole = { readonly kind: "main" } | { readonly kind: "worker"; readonly payload: ThreadPayload };

export type Threads = {
  readonly role: ThreadRole;
  readonly shared: ThreadShared;
  /** Undefined in a Node worker host, whose ports are not the engine's. */
  readonly ports: PortHub | undefined;
  readonly client: ThreadClient;
  /** This thread's environment in shared memory, for a `SHARE_ENV` worker. */
  readonly shareEnv: () => SharedArrayBuffer;
};

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Checks a thread's payload; it crossed two thread boundaries as plain data. */
export function parseThreadPayload(value: unknown): ThreadPayload {
  if (typeof value !== "object" || value === null) throw new TypeError("thread payload must be an object");
  const { threadId, name, env, execArgv, resourceLimits, isInternal, shared, envPort, envBoxes } = value as Record<
    string,
    unknown
  >;
  if (typeof threadId !== "number" || typeof name !== "string" || typeof isInternal !== "boolean")
    throw new TypeError("thread payload needs an id, a name and isInternal");
  if (
    !(env instanceof SharedArrayBuffer) &&
    (typeof env !== "object" || env === null || !Object.values(env).every((item) => typeof item === "string"))
  ) {
    throw new TypeError("thread env must map names to strings");
  }
  if (!strings(execArgv) || !Array.isArray(resourceLimits) || !resourceLimits.every((item) => typeof item === "number"))
    throw new TypeError("thread payload needs execArgv and resourceLimits");
  const { ids, broadcastScope } = (shared ?? {}) as Record<string, unknown>;
  if (!(ids instanceof Int32Array) || !(ids.buffer instanceof SharedArrayBuffer) || typeof broadcastScope !== "string")
    throw new TypeError("thread payload needs the process's shared thread state");
  if (typeof envPort !== "object" || envPort === null) throw new TypeError("thread payload needs its port");
  return {
    threadId,
    name,
    env: env as Record<string, string> | SharedArrayBuffer,
    execArgv,
    resourceLimits,
    isInternal,
    shared: { ids, broadcastScope },
    envPort,
    envBoxes: envBoxes as ThreadPayload["envBoxes"]
  };
}

/** The main thread's share: thread id 0 is its own. */
export function mainThreadShared(pid: number, nonce: string): ThreadShared {
  return { ids: new Int32Array(new SharedArrayBuffer(4)), broadcastScope: `nuriteo-${pid}-${nonce}` };
}

function threadEvent(data: unknown): ThreadEvent | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const fields = data as Record<string, unknown>;
  return fields["kind"] === RUNNER_THREAD.event && typeof fields["id"] === "number" ? (data as ThreadEvent) : undefined;
}

/** The host's thread service as one thread sees it: starts and stops the threads it asks for. */
export class ThreadClient {
  readonly #host: HostLink;
  readonly #listeners = new Map<number, (event: ThreadEvent) => void>();

  constructor(host: HostLink) {
    this.#host = host;
    host.listen((data) => {
      const event = threadEvent(data);
      if (event === undefined) return;
      const listener = this.#listeners.get(event.id);
      this.#listeners.delete(event.id);
      listener?.(event);
    });
  }

  start(payload: ThreadPayload, onEvent: (event: ThreadEvent) => void): void {
    this.#listeners.set(payload.threadId, onEvent);
    this.#host.post({ kind: RUNNER_THREAD.start, id: payload.threadId, payload, ports: [payload.envPort] }, [
      payload.envPort as Transferable
    ]);
  }

  stop(id: number): void {
    this.#host.post({ kind: RUNNER_THREAD.stop, id });
  }
}
