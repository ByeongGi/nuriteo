/**
 * Turbopack's webpack loaders (PostCSS, `turbopack.rules`) under the WASI build of Next's bindings.
 *
 * Turbopack runs loaders in worker threads it asks Next to start (next/dist/build/swc/
 * loaderWorkerPool.js). Each worker `require`s the bindings at `workerData.bindingPath` and talks to
 * Turbopack through them: `workerCreated(threadId)`, then `recvTaskMessageInWorker` and
 * `sendTaskMessage`. With the native addon that works because the shared library is loaded once
 * per process, so the worker's calls reach the channels in the same Rust statics Turbopack waits
 * on. @swissspidy/next-turbopack-wasi is a module that instantiates WebAssembly when it loads: in
 * the worker it makes a second instance with its own memory, own statics and own Turbopack, and the
 * worker registers with that one. Turbopack in the main instance never hears from its worker, and
 * the first page that needs a loader waits on `○ Compiling / ...` forever, on host Node as here.
 *
 * The bridge starts each such worker with the path of a small module in place of the bindings. The
 * module forwards every call over the worker's own message channel (Turbopack's worker code posts
 * nothing on it) to this thread, which makes it on the bindings Turbopack runs in and posts the
 * result back: the worker's calls reach the instance that waits for them.
 */
import { TURBOPACK_WASI } from "./next-bundler.ts";

/** The binding's entry, as Next resolves `__INTERNAL_CUSTOM_TURBOPACK_BINDINGS`. */
const WASI_BINDING = /[\\/]@swissspidy[\\/]next-turbopack-wasi[\\/]index\.cjs$/u;
/** Marks the bridge's messages on the worker's channel. */
const TAG = "nuriteoTurbopackBinding";

/** The module a loader worker loads for the bindings: each property is a call made on the main thread's bindings. */
export const WORKER_BINDING_SOURCE = `'use strict';
// Written by the node layer (packages/node-layer/src/turbopack-loader-bridge.ts): Turbopack's
// bindings as a loader worker sees them, each call made on the main thread's instance.
const { parentPort } = require('node:worker_threads');
const pending = new Map();
let last = 0;
parentPort.on('message', (message) => {
  const reply = message?.${TAG};
  if (reply === undefined) return;
  const call = pending.get(reply.id);
  pending.delete(reply.id);
  if (call !== undefined) reply.failed ? call.reject(reply.error) : call.resolve(reply.value);
});
module.exports = new Proxy({}, {
  get(_, name) {
    if (typeof name !== 'string' || name === 'then') return undefined;
    return (...args) => new Promise((resolve, reject) => {
      last += 1;
      pending.set(last, { resolve, reject });
      parentPort.postMessage({ ${TAG}: { id: last, name, args } });
    });
  },
});
`;

type Call = { readonly id: number; readonly name: string; readonly args: unknown[] };
type WorkerOptions = { readonly workerData?: unknown } & Record<string, unknown>;
type WorkerThreads = {
  Worker: new (
    filename: unknown,
    options?: WorkerOptions
  ) => { on(event: "message", listener: (message: unknown) => void): unknown; postMessage(message: unknown): void };
};
type Fs = {
  writeFileSync(file: string, text: string): void;
  renameSync(from: string, to: string): void;
  readFileSync(file: string, encoding: "utf8"): string;
};

/** Whether this process loads the WASI bindings for Turbopack, as next-bundler.ts set it up. */
export function usesTurbopackWasi(env: Readonly<Record<string, string | undefined>>): boolean {
  return env["__INTERNAL_CUSTOM_TURBOPACK_BINDINGS"] === TURBOPACK_WASI;
}

/** Makes `worker_threads.Worker` start Turbopack's loader workers on the bridge; the worker's module goes to the temporary directory. */
export function installTurbopackLoaderBridge(requireBuiltin: (id: string) => unknown): void {
  const threads = requireBuiltin("worker_threads") as WorkerThreads;
  const fs = requireBuiltin("fs") as Fs;
  const { createRequire } = requireBuiltin("module") as { createRequire(from: string): (id: string) => unknown };
  const workerModule = `${(requireBuiltin("os") as { tmpdir(): string }).tmpdir()}/nuriteo-turbopack-loader-binding.cjs`;
  const Base = threads.Worker;
  let written = false;
  const ensureModule = (): void => {
    if (written) return;
    let current = "";
    try {
      current = fs.readFileSync(workerModule, "utf8");
    } catch {
      // Not written yet.
    }
    if (current !== WORKER_BINDING_SOURCE) {
      // Another process may read it meanwhile: it sees the old file or the new one, never half of one.
      const partial = `${workerModule}.${Math.random().toString(36).slice(2)}`;
      fs.writeFileSync(partial, WORKER_BINDING_SOURCE);
      fs.renameSync(partial, workerModule);
    }
    written = true;
  };
  class Worker extends Base {
    constructor(filename: unknown, options?: WorkerOptions) {
      const data = options?.workerData as { bindingPath?: unknown } | undefined;
      const bindingPath = data?.bindingPath;
      if (typeof bindingPath !== "string" || !WASI_BINDING.test(bindingPath)) {
        super(filename, options);
        return;
      }
      ensureModule();
      super(filename, { ...options, workerData: { ...data, bindingPath: workerModule } });
      // The instance Next loaded on this thread, from the module cache.
      const binding = createRequire(bindingPath)(bindingPath) as Record<string, (...args: unknown[]) => unknown>;
      this.on("message", (message) => {
        const call = (message as Record<string, Call | undefined> | null)?.[TAG];
        if (call === undefined) return;
        void (async () => {
          try {
            const method = binding[call.name];
            if (typeof method !== "function") throw new TypeError(`Turbopack's bindings have no function ${call.name}`);
            this.postMessage({ [TAG]: { id: call.id, value: await Reflect.apply(method, binding, call.args) } });
          } catch (error) {
            this.postMessage({ [TAG]: { id: call.id, error, failed: true } });
          }
        })();
      });
    }
  }
  threads.Worker = Worker;
}
