import type { ThreadEvent } from "../../../browser-host/src/kernel/worker-runner.ts";

import { NodeCliError, parseNodeCommand } from "../cli.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import type { ThreadPayload } from "../threads.ts";
import { AsyncWrap } from "./async-wrap.ts";

/** node_worker.h's resource limit slots. */
const LIMITS = {
  kMaxYoungGenerationSizeMb: 0,
  kMaxOldGenerationSizeMb: 1,
  kCodeRangeSizeMb: 2,
  kStackSizeMb: 3,
  kTotalResourceLimitCount: 4
} as const;
/** How long a parent waits, after the exit code, for the last messages on the other ports a thread was given. */
const FIN_GRACE_MS = 200;

/** Where a started thread stands, from its parent's side. */
type WorkerPhase =
  | { readonly kind: "created" }
  | {
      readonly kind: "running";
      code: number | undefined;
      readonly awaiting: Set<object>;
      grace: { cancel(): void } | undefined;
    }
  | { readonly kind: "exited" };

/**
 * internalBinding('worker'): this thread's identity, and `Worker`, the handle lib/internal/worker.js
 * drives. A worker thread is a kernel thread of the same process (its own task and channel, the
 * same pid, descriptors and cwd) running a second Node layer in its own engine worker.
 */
export function workerBinding(rt: Runtime): BindingObject {
  const { role, shared, ports, client } = rt.threads;
  const payload: ThreadPayload | undefined = role.kind === "worker" ? role.payload : undefined;
  let envPort: object | undefined;

  const binding: BindingObject = {
    isMainThread: payload === undefined,
    isInternalThread: payload?.isInternal ?? false,
    ownsProcessState: payload === undefined,
    threadId: payload?.threadId ?? 0,
    threadName: payload?.name ?? "main",
    resourceLimits: Float64Array.from(payload?.resourceLimits ?? [0, 0, 0, 0]),
    ...LIMITS,
    getEnvMessagePort: () => {
      if (payload === undefined || ports === undefined) return undefined;
      envPort ??= ports.adopt(payload.envPort, "port", payload.envBoxes);
      return envPort;
    }
  };
  if (ports === undefined) return binding;

  class Worker extends AsyncWrap {
    readonly messagePort: object;
    readonly threadId: number;
    readonly threadName: string;
    onexit: ((code: number, customErr?: string, customErrReason?: string) => void) | null = null;
    invalidExecArgv: string[] | undefined;
    readonly #far: object;
    readonly #env: Readonly<Record<string, string>> | SharedArrayBuffer;
    readonly #execArgv: readonly string[];
    readonly #limits: Float64Array;
    readonly #isInternal: boolean;
    #phase: WorkerPhase = { kind: "created" };
    #refed = true;

    constructor(
      _url: unknown,
      env: unknown,
      execArgv: unknown,
      resourceLimits: unknown,
      _trackUnmanagedFds: unknown,
      isInternal: unknown,
      name: unknown
    ) {
      super();
      this.threadId = Atomics.add(shared.ids, 0, 1) + 1;
      this.threadName = String(name);
      const [near, far] = ports!.channel();
      this.messagePort = ports!.adopt(near);
      this.#far = far;
      // An object is the thread's own environment, null a copy of this one's, undefined SHARE_ENV.
      if (env === undefined) this.#env = rt.threads.shareEnv();
      else this.#env = { ...((env ?? rt.process["env"]) as Record<string, string>) };
      this.#execArgv = Array.isArray(execArgv) ? execArgv.map(String) : rt.config.execArgv;
      this.invalidExecArgv = invalidOptions(this.#execArgv);
      this.#limits =
        resourceLimits instanceof Float64Array ? resourceLimits : new Float64Array(LIMITS.kTotalResourceLimitCount);
      this.#isInternal = isInternal === true;
    }

    startThread(): void {
      if (this.#phase.kind !== "created") return;
      // Ports lib sent through messagePort before the start: their ends here hear the thread's last word.
      const awaiting = new Set<object>([this.messagePort, ...ports!.peersSentThrough(this.messagePort)]);
      const running: WorkerPhase = { kind: "running", code: undefined, awaiting, grace: undefined };
      this.#phase = running;
      for (const port of awaiting) {
        ports!.awaitFin(port, (code) => {
          if (port === this.messagePort && code !== undefined) running.code = code;
          awaiting.delete(port);
          this.#settle();
        });
      }
      if (this.#refed) rt.loop.ref(this);
      client.start(
        {
          threadId: this.threadId,
          name: this.threadName,
          env: this.#env,
          execArgv: this.#execArgv,
          resourceLimits: [...this.#limits],
          isInternal: this.#isInternal,
          shared,
          envPort: this.#far,
          envBoxes: ports!.boxesOf(this.#far)
        },
        (event) => this.#onHostEvent(event)
      );
    }

    stopThread(): void {
      if (this.#phase.kind === "running") client.stop(this.threadId);
    }

    ref(): void {
      this.#refed = true;
      if (this.#phase.kind === "running") rt.loop.ref(this);
    }

    unref(): void {
      this.#refed = false;
      rt.loop.unref(this);
    }

    hasRef(): boolean {
      return this.#refed && this.#phase.kind === "running";
    }

    getResourceLimits(): Float64Array {
      return Float64Array.from(this.#limits);
    }

    loopStartTime(): number {
      return -1;
    }

    loopIdleTime(): number {
      return 0;
    }

    #onHostEvent(event: ThreadEvent): void {
      const phase = this.#phase;
      if (phase.kind !== "running") return;
      switch (event.event) {
        case "stopped":
          return this.#exit(1);
        case "failed":
          return this.#exit(1, "ERR_WORKER_INIT_FAILED", event.message);
        case "exited":
          // The thread's last messages may still be on their way through ports the host never saw.
          phase.code ??= event.code;
          phase.grace ??= rt.host.setTimer(() => this.#exit(phase.code ?? event.code), FIN_GRACE_MS);
          return this.#settle();
      }
    }

    #settle(): void {
      const phase = this.#phase;
      if (phase.kind === "running" && phase.code !== undefined && phase.awaiting.size === 0) this.#exit(phase.code);
    }

    #exit(code: number, customErr?: string, reason?: string): void {
      const phase = this.#phase;
      if (phase.kind !== "running") return;
      phase.grace?.cancel();
      this.#phase = { kind: "exited" };
      rt.loop.post(() =>
        rt.loop.callback(this, () => {
          rt.loop.unref(this);
          this.onexit?.(code, customErr, reason);
          // A stopped thread's engine worker can still run, and post, until the browser ends it; lib/internal/worker.js expects nothing after 'exit'.
          ports!.close(this.messagePort, false);
        })
      );
    }
  }

  binding["Worker"] = Worker;
  return binding;
}

/** Options node_options.cc would refuse for a worker; here, any word the layer's parser refuses. */
function invalidOptions(execArgv: readonly string[]): string[] | undefined {
  try {
    parseNodeCommand(["node", ...execArgv, "-e", ""]);
    return undefined;
  } catch (error) {
    if (!(error instanceof NodeCliError)) throw error;
    const bad = execArgv.find((word) => error.message.endsWith(word));
    return [bad ?? execArgv[0] ?? ""];
  }
}
