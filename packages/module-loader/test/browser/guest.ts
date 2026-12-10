/**
 * A guest process worker: blocking syscalls to the kernel, the ESM runtime, and the fake
 * CommonJS loader. Runs one entry per request and reports its default export's result.
 */
import { attachChannel, SyncClient } from "../../../protocol/src/kernel-channel/index.ts";
import type { ChannelEndpoint } from "../../../protocol/src/kernel-channel/index.ts";
import { syncSys } from "../../../protocol/src/sys/index.ts";
import { syncKernelFs } from "../../src/kernel-fs.ts";
import { initSync as initCjsLexer } from "../../vendor/cjs-module-lexer/lexer.mjs";
import { Resolver } from "../../src/resolver/resolver.ts";
import { EsmRuntime } from "../../src/runtime/runtime.ts";
import { FakeCommonJs } from "./fake-commonjs.ts";
import { runEntry } from "./outcome.ts";
import type { Outcome } from "./outcome.ts";

export type GuestInit = {
  readonly kind: "init";
  readonly endpoint: ChannelEndpoint;
  readonly cwd: string;
  readonly platform: string;
  readonly arch: string;
  readonly stubAddons: boolean;
};

/** `asMain` runs the file as the process entry (`import.meta.main`); otherwise it is imported, as `import()` from the oracle does. */
export type GuestRun = { readonly kind: "run"; readonly id: number; readonly filename: string; readonly asMain: boolean };

export type GuestResult = {
  readonly kind: "result";
  readonly id: number;
  readonly outcome: Outcome;
  readonly ms: number;
  readonly exportKeys: number;
  readonly stats: Record<string, number>;
  readonly touched: readonly (readonly [string, number])[];
};

let runtime: EsmRuntime | undefined;
let commonJs: FakeCommonJs | undefined;
let resolver: Resolver | undefined;

function init(message: GuestInit): void {
  // The lexers decode their inlined wasm with Buffer when one exists; compile them before guest globals replace it.
  initCjsLexer();
  const fs = syncKernelFs(syncSys(new SyncClient(attachChannel(message.endpoint))));
  resolver = new Resolver({ cwd: message.cwd });
  commonJs = new FakeCommonJs({ fs, resolver, stubAddons: message.stubAddons });
  runtime = new EsmRuntime({ fs, resolver, commonJs }).install();
  commonJs.esm = runtime;
  const loader = commonJs;
  const fakeProcess = loader.withStub("process", [], {
    env: { ...runtime.substitutionEnv },
    platform: message.platform,
    arch: message.arch,
    version: "v24.17.0",
    versions: { node: "24.17.0" },
    argv: ["/usr/local/bin/node", "/entry.js"],
    execArgv: [],
    pid: 2,
    ppid: 1,
    cwd: () => message.cwd,
    nextTick: (callback: (...args: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => callback(...args)),
    hrtime: Object.assign(() => [0, 0], { bigint: () => BigInt(Math.round(performance.now() * 1e6)) }),
    getBuiltinModule: (name: string) => loader.builtin(name.replace(/^node:/, "")),
    on() {
      return this;
    },
    once() {
      return this;
    },
    off() {
      return this;
    },
    emit: () => false,
    emitWarning: () => undefined,
    release: { name: "node" },
    features: {}
  });
  Reflect.set(globalThis, "process", fakeProcess);
  Reflect.set(globalThis, "global", globalThis);
  if (!("setImmediate" in globalThis)) Reflect.set(globalThis, "setImmediate", (callback: () => void) => setTimeout(callback, 0));
  if (!("Buffer" in globalThis)) Reflect.set(globalThis, "Buffer", loader.stub("Buffer"));
}

async function run(message: GuestRun): Promise<GuestResult> {
  if (runtime === undefined || commonJs === undefined || resolver === undefined) throw new Error("guest is not initialized");
  commonJs.touched.clear();
  const before = { resolves: resolver.stats.resolves, fs: resolver.stats.fsRequests, requires: commonJs.requires, registered: runtime.registeredModules };
  const started = performance.now();
  const stats = () => ({
    resolves: resolver === undefined ? 0 : resolver.stats.resolves - before.resolves,
    fsRequests: resolver === undefined ? 0 : resolver.stats.fsRequests - before.fs,
    requires: (commonJs?.requires ?? 0) - before.requires,
    registered: (runtime?.registeredModules ?? 0) - before.registered
  });
  const touched = () => [...(commonJs?.touched ?? [])].sort((a, b) => b[1] - a[1]).slice(0, 40);
  const esm = runtime;
  let exportKeys = 0;
  const outcome = await runEntry(async () => {
    const namespace = message.asMain ? await esm.runMain(message.filename) : await esm.importModule(message.filename, undefined);
    exportKeys = Object.keys(namespace).length;
    return namespace;
  });
  return { kind: "result", id: message.id, outcome, ms: performance.now() - started, exportKeys, stats: stats(), touched: touched() };
}

addEventListener("message", (event: MessageEvent<GuestInit | GuestRun>) => {
  const message = event.data;
  if (message.kind === "init") {
    init(message);
    postMessage({ kind: "ready" });
  } else {
    void run(message).then((result) => postMessage(result));
  }
});
