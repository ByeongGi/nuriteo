import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { Program } from "../../process-runtime/src/runner.ts";

import { EsmNotSupportedError } from "./bindings/modules.ts";
import type { ResourceProbe } from "./bindings/process.ts";
import type { BuiltinSources } from "./builtins.ts";
import { captureHost } from "./host.ts";
import { libSources } from "./lib-table.ts";
import { runNode } from "./run-node.ts";
import type { LayerUsage } from "./run-node.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

/**
 * Names a kernel file the layer writes as it exits: binding members read and missing, builtins
 * compiled, and boot timings. The layer consumes the variable; the guest never sees it.
 */
export const REPORT_ENV = "NURITEO_NODE_LAYER_REPORT";

export type NodeLayerReport = {
  readonly code: number;
  readonly timings: { readonly libLoadMs: number; readonly bootMs: number; readonly totalMs: number };
  readonly touched: Record<string, string[]>;
  readonly missing: Record<string, string[]>;
  readonly compiled: number;
  readonly heapUsedAtBoot: number;
};

const isNodeWorker = typeof process === "object" && typeof process.versions?.node === "string";

/** Fetches (or, in a Node worker, reads) the lib table build-lib.ts writes; sources decode as modules compile. */
export function libLoader(url: URL): () => Promise<BuiltinSources> {
  return async () =>
    libSources(
      url.protocol === "file:"
        ? (await import("node:fs")).readFileSync(url)
        : new Uint8Array(await (await fetch(url)).arrayBuffer())
    );
}

/** Compiles node-native.wasm from `url`; for a host that sends no compiled module in its shared data. */
export function nativeLoader(url: URL): () => Promise<WebAssembly.Module> {
  return async () =>
    WebAssembly.compile(
      url.protocol === "file:" ? (await import("node:fs")).readFileSync(url) : await (await fetch(url)).arrayBuffer()
    );
}

function sharedField(shared: unknown, name: string): unknown {
  return typeof shared === "object" && shared !== null ? Reflect.get(shared, name) : undefined;
}

/** The compiled node-native.wasm a host shares with every runner as `{ native }`, if it does. */
function sharedNative(shared: unknown): WebAssembly.Module | undefined {
  const native = sharedField(shared, "native");
  return native instanceof WebAssembly.Module ? native : undefined;
}

/** The lib table a host shares with every runner as `{ lib }` (see lib-table.ts `shareLibTable`), if it does. */
function sharedLib(shared: unknown): BuiltinSources | undefined {
  const lib = sharedField(shared, "lib");
  return lib instanceof SharedArrayBuffer ? libSources(new Uint8Array(lib)) : undefined;
}

/** The worker's heap numbers: Node's `process.memoryUsage`, or Chrome's non-standard `performance.memory`. */
function hostProbe(): ResourceProbe {
  if (isNodeWorker) {
    const memoryUsage = process.memoryUsage.bind(process);
    const { getHeapStatistics } = process.getBuiltinModule("node:v8");
    return { memoryUsage: () => ({ ...memoryUsage() }), heapSizeLimit: () => getHeapStatistics().heap_size_limit };
  }
  const { performance } = globalThis;
  const memory = (): object => Object(Reflect.get(performance, "memory"));
  return {
    memoryUsage: () => {
      const used = Number(Reflect.get(memory(), "usedJSHeapSize") ?? 0);
      const total = Number(Reflect.get(memory(), "totalJSHeapSize") ?? 0);
      return { rss: total, heapTotal: total, heapUsed: used, external: 0, arrayBuffers: 0 };
    },
    // Chrome reports its limit; an engine that does not gets V8's 64-bit default of 4 GiB.
    heapSizeLimit: () => Number(Reflect.get(memory(), "jsHeapSizeLimit") ?? 0) || 4 * 2 ** 30
  };
}

/** In a Node worker, guest `import()` would otherwise load modules from the host disk through the worker's own loader. */
async function sealHostLoader(): Promise<void> {
  if (!isNodeWorker) return;
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier) {
      throw new EsmNotSupportedError(
        specifier,
        "import() of",
        "ES modules link through the browser's module service, and a Node worker has none"
      );
    }
  });
}

function writeFile(sys: Parameters<Program>[0]["sys"], path: string, text: string): void {
  try {
    const fd = sys.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
    const bytes = new TextEncoder().encode(text);
    for (let done = 0; done < bytes.byteLength;) done += sys.write(fd, bytes.subarray(done));
    sys.close(fd);
  } catch {
    // A report that cannot be written is simply missing.
  }
}

const plain = (map: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string[]> =>
  Object.fromEntries([...map].map(([name, members]) => [name, [...members].sort()]));

/**
 * The `node` program: Node's lib/ booted against the kernel process it runs as. Call it when the
 * worker loads, before any guest code: it captures the web APIs Node's bootstrap replaces. `lib`
 * and `native` run only when the host's shared data carries no lib table or compiled node-native.wasm.
 */
export function nodeProgram(lib: () => Promise<BuiltinSources>, native: () => Promise<WebAssembly.Module>): Program {
  const host = captureHost();
  const probe = hostProbe();
  const now = host.clock.now;
  return async (context) => {
    const started = now();
    const sources = sharedLib(context.shared) ?? (await lib());
    const module = sharedNative(context.shared) ?? (await native());
    const loaded = now();
    await sealHostLoader();
    const { [REPORT_ENV]: reportPath, ...env } = context.env;
    let booted = Number.NaN;
    let heapUsedAtBoot = Number.NaN;
    const report = (code: number, usage: LayerUsage): void => {
      if (reportPath === undefined) return;
      const use = usage.bindingUse();
      const body: NodeLayerReport = {
        code,
        timings: { libLoadMs: loaded - started, bootMs: booted - loaded, totalMs: now() - started },
        touched: plain(use.touched),
        missing: plain(use.missing),
        compiled: usage.compiledBuiltins().length,
        heapUsedAtBoot
      };
      writeFile(context.sys, reportPath, JSON.stringify(body));
    };
    runNode({
      process: { ...context, env },
      lib: sources,
      native: module,
      host,
      probe,
      onBootstrapped: () => {
        booted = now();
        heapUsedAtBoot = probe.memoryUsage().heapUsed;
      },
      onExit: report
    });
    return new Promise<number>(() => undefined);
  };
}
