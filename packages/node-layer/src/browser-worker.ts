// A process worker in the browser: the first message names the kernel channel, the program, and
// where Node's lib/ table is served; the worker then belongs to that guest until it exits.
import type { ChannelEndpoint } from "../../protocol/src/kernel-channel/index.ts";

import type { ResourceProbe } from "./bindings/process.ts";
import type { BuiltinSources } from "./builtins.ts";
import { captureHost } from "./host.ts";
import { runNode } from "./run-node.ts";

/** Ends the worker's JS after `exit`: `close()` stops new tasks but not the running stack. */
class ProcessExited extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`process exited with code ${code}`);
    this.name = "ProcessExited";
    this.code = code;
  }
}

export type BrowserProcessStart = {
  readonly kind: "start";
  readonly endpoint: ChannelEndpoint;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly stdio: readonly [string, string, string];
  readonly libUrl: string;
  /** Where native/node-native.wasm is served, as application/wasm. */
  readonly nativeUrl: string;
};

export type BrowserProcessEvent =
  | { readonly kind: "loaded"; readonly at: number }
  | { readonly kind: "bootstrapped"; readonly at: number; readonly libLoadMs: number; readonly bootMs: number }
  | { readonly kind: "started" }
  | { readonly kind: "debug"; readonly text: string }
  | { readonly kind: "exit"; readonly code: number };

function isStart(value: unknown): value is BrowserProcessStart {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "start" && "endpoint" in value && "libUrl" in value && "nativeUrl" in value;
}

function isSources(value: unknown): value is BuiltinSources {
  return typeof value === "object" && value !== null && Object.values(value).every((source) => typeof source === "string");
}

// Captured before Node's bootstrap installs its own `performance`.
const hostPerformance = performance;
const now = hostPerformance.now.bind(hostPerformance);
const epoch = (): number => hostPerformance.timeOrigin + now();
const post = (event: BrowserProcessEvent): void => postMessage(event);

/** Chrome's non-standard heap numbers; zeros elsewhere. */
function memoryUsage(): ReturnType<ResourceProbe["memoryUsage"]> {
  const memory: unknown = Reflect.get(hostPerformance, "memory");
  const used = Number(Reflect.get(Object(memory), "usedJSHeapSize") ?? 0);
  const total = Number(Reflect.get(Object(memory), "totalJSHeapSize") ?? 0);
  return { rss: total, heapTotal: total, heapUsed: used, external: 0, arrayBuffers: 0 };
}

const host = captureHost(
  {
    onRejection(hooks) {
      addEventListener("unhandledrejection", (event) => {
        event.preventDefault();
        hooks.unhandled(event.promise, event.reason);
      });
      addEventListener("rejectionhandled", (event) => hooks.handled(event.promise));
    },
    onEscapedError(handler) {
      addEventListener("error", (event) => {
        if (event.error instanceof ProcessExited) return;
        event.preventDefault();
        handler(event.error);
      });
    },
    exit(code) {
      post({ kind: "exit", code });
      close();
      throw new ProcessExited(code);
    }
  },
  (text) => post({ kind: "debug", text })
);

post({ kind: "loaded", at: epoch() });

addEventListener(
  "message",
  (event: MessageEvent<unknown>) => {
    const start = event.data;
    if (!isStart(start)) return;
    const t0 = now();
    const native = WebAssembly.compileStreaming(fetch(start.nativeUrl));
    native.catch(() => {});
    void fetch(start.libUrl)
      .then((response) => response.json())
      .then(async (lib: unknown) => {
        if (!isSources(lib)) throw new TypeError(`${start.libUrl} is not a module source table`);
        const nativeModule = await native;
        const tLib = now();
        runNode({
          argv: start.argv,
          env: start.env,
          cwd: start.cwd,
          channel: start.endpoint,
          lib,
          native: nativeModule,
          host,
          probe: { memoryUsage },
          stdio: start.stdio,
          onBootstrapped: () => post({ kind: "bootstrapped", at: epoch(), libLoadMs: tLib - t0, bootMs: now() - tLib })
        });
        post({ kind: "started" });
      })
      .catch((error: unknown) => {
        if (error instanceof ProcessExited) return;
        post({ kind: "debug", text: error instanceof Error ? (error.stack ?? error.message) : String(error) });
        post({ kind: "exit", code: 10 });
      });
  },
  { once: true }
);
