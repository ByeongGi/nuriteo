/**
 * The Chrome test page: boots the real wasm kernel in a worker, runs the module helper on the
 * main thread over the async syscall client, registers the service worker, loads host trees
 * into the kernel filesystem, and starts guest workers. Playwright drives it through `window.vk`.
 */
import { AsyncClient, attachChannel, ERRNO, SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys } from "../../../protocol/src/sys/index.ts";
import type { AsyncSys } from "../../../protocol/src/sys/index.ts";
import { KernelWorkerClient } from "../../../browser-host/src/kernel/kernel-worker-client.ts";
import { connectServiceWorker } from "../../src/helper/bridge.ts";
import { ModuleHost } from "../../src/helper/module-host.ts";
import { asyncKernelFs } from "../../src/kernel-fs.ts";
import { Resolver } from "../../src/resolver/resolver.ts";
import type { FsChange } from "../../src/resolver/resolver.ts";
import type { ModuleRequest, ModuleResponse } from "../../src/helper/module-host.ts";
import type { GuestInit, GuestResult, GuestRun } from "./guest.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

type GuestOptions = { readonly cwd?: string; readonly platform?: string; readonly arch?: string; readonly stubAddons?: boolean };
type PackEntry = { readonly p: string; readonly k: "d" | "f" | "l"; readonly n?: number; readonly t?: string };

let kernel: KernelWorkerClient | undefined;
let sys: AsyncSys | undefined;
/** Records every request it answers, so a benchmark can replay the same list serially. */
class RecordingHost extends ModuleHost {
  readonly requests: ModuleRequest[] = [];
  override load(request: ModuleRequest): Promise<ModuleResponse> {
    this.requests.push({ pathname: request.pathname, search: request.search });
    return super.load(request);
  }
}

let host: RecordingHost | undefined;
let disconnect: (() => void) | undefined;
const guests = new Map<number, Worker>();
let nextGuest = 1;
let nextRun = 1;

function booted(): { readonly kernel: KernelWorkerClient; readonly sys: AsyncSys; readonly host: RecordingHost } {
  if (kernel === undefined || sys === undefined || host === undefined) throw new Error("vk.boot() first");
  return { kernel, sys, host };
}

async function ignoreExists(call: Promise<unknown>): Promise<void> {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof SyscallError && error.errno === ERRNO.EEXIST)) throw error;
  }
}

async function mkdirs(target: AsyncSys, path: string): Promise<void> {
  let current = "";
  for (const part of path.split("/").filter((segment) => segment !== "")) {
    current += `/${part}`;
    await ignoreExists(target.mkdirat(AT.AT_FDCWD, current, 0o755));
  }
}

async function writeFile(target: AsyncSys, path: string, bytes: Uint8Array): Promise<void> {
  const fd = await target.openat(AT.AT_FDCWD, path, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, 0o644);
  try {
    for (let done = 0; done < bytes.byteLength; ) done += await target.write(fd, bytes.subarray(done));
  } finally {
    await target.close(fd);
  }
}

const vk = {
  async boot(): Promise<{ readonly isolated: boolean; readonly controlled: boolean }> {
    const worker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
    const client = new KernelWorkerClient({
      postMessage: (command) => worker.postMessage(command),
      onMessage: (listener) => worker.addEventListener("message", (event) => listener(event.data))
    });
    await client.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")));
    kernel = client;
    sys = asyncSys(new AsyncClient(attachChannel((await client.spawn()).endpoint)));
    const files = asyncKernelFs(sys);
    host = new RecordingHost({ files, resolver: new Resolver() });
    const container = navigator.serviceWorker;
    disconnect = connectServiceWorker(host, container);
    await container.register("/sw.js", { type: "module", scope: "/" });
    await container.ready;
    if (container.controller === null) await new Promise((resolve) => container.addEventListener("controllerchange", resolve, { once: true }));
    return { isolated: crossOriginIsolated, controlled: container.controller !== null };
  },

  /** Copies a host directory (served packed by the test server) to `mount` in the kernel. */
  async load(dir: string, mount: string): Promise<{ readonly files: number; readonly links: number; readonly bytes: number; readonly ms: number }> {
    const { sys: target } = booted();
    const body = new Uint8Array(await (await fetch(`/pack?dir=${encodeURIComponent(dir)}&mount=${encodeURIComponent(mount)}`)).arrayBuffer());
    const started = performance.now();
    const manifestLength = new DataView(body.buffer).getUint32(0, true);
    const entries: PackEntry[] = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + manifestLength)));
    await mkdirs(target, mount);
    let at = 4 + manifestLength;
    let files = 0;
    let links = 0;
    for (const entry of entries) {
      if (entry.k === "d") await ignoreExists(target.mkdirat(AT.AT_FDCWD, entry.p, 0o755));
      else if (entry.k === "l") {
        await target.symlinkat(entry.t ?? "", AT.AT_FDCWD, entry.p);
        links += 1;
      } else {
        const size = entry.n ?? 0;
        await writeFile(target, entry.p, body.subarray(at, at + size));
        at += size;
        files += 1;
      }
    }
    return { files, links, bytes: at - 4 - manifestLength, ms: performance.now() - started };
  },

  async mkdirs(path: string): Promise<void> {
    await mkdirs(booted().sys, path);
  },

  async write(path: string, text: string, change: FsChange["kind"] = "content"): Promise<void> {
    const { sys: target, host: helper } = booted();
    await writeFile(target, path, new TextEncoder().encode(text));
    helper.invalidate({ kind: change, path });
  },

  async guest(options: GuestOptions = {}): Promise<number> {
    const { kernel: client } = booted();
    const worker = new Worker("/packages/module-loader/test/browser/guest.ts", { type: "module" });
    const ready = new Promise<void>((resolve, reject) => {
      worker.addEventListener("message", (event) => (event.data?.kind === "ready" ? resolve() : undefined));
      worker.addEventListener("error", (event) => reject(new Error(`guest failed to start: ${event.message}`)));
    });
    const init: GuestInit = {
      kind: "init",
      endpoint: (await client.spawn()).endpoint,
      cwd: options.cwd ?? "/",
      platform: options.platform ?? "linux",
      arch: options.arch ?? "wasm32",
      stubAddons: options.stubAddons ?? false
    };
    worker.postMessage(init);
    await ready;
    const id = nextGuest++;
    guests.set(id, worker);
    return id;
  },

  run(guest: number, filename: string, asMain = false): Promise<GuestResult> {
    const worker = guests.get(guest);
    if (worker === undefined) throw new Error(`no guest ${guest}`);
    const id = nextRun++;
    return new Promise((resolve) => {
      const listener = (event: MessageEvent<GuestResult>) => {
        if (event.data.kind !== "result" || event.data.id !== id) return;
        worker.removeEventListener("message", listener);
        resolve(event.data);
      };
      worker.addEventListener("message", listener);
      worker.postMessage({ kind: "run", id, filename, asMain } satisfies GuestRun);
    });
  },

  kill(guest: number): void {
    guests.get(guest)?.terminate();
    guests.delete(guest);
  },

  hostStats() {
    const { host: helper } = booted();
    return { ...helper.timings, served: Object.fromEntries(helper.served), cacheEntries: helper.cacheEntries, cacheBytes: helper.cacheBytes };
  },

  /**
   * Replays the requests the current helper answered, one at a time, on a fresh helper: the
   * phase timings are then exclusive. Runs the list twice, cold then warm.
   */
  async replay(): Promise<{ readonly requests: number; readonly cold: Record<string, number>; readonly warm: Record<string, number> }> {
    const { sys: target, host: recorded } = booted();
    const replayed = new ModuleHost({ files: asyncKernelFs(target), resolver: new Resolver() });
    const pass = async (): Promise<Record<string, number>> => {
      Object.assign(replayed.timings, { loads: 0, loadMs: 0, cacheHits: 0, readMs: 0, resolveMs: 0, transformMs: 0, readBytes: 0, servedBytes: 0 });
      const started = performance.now();
      for (const request of recorded.requests) await replayed.load(request);
      return { wallMs: performance.now() - started, ...replayed.timings, transformOnlyMs: replayed.timings.transformMs - replayed.timings.resolveMs };
    };
    const cold = await pass();
    const warm = await pass();
    return { requests: recorded.requests.length, cold, warm };
  },

  /** Serial fetches of one module URL through the service worker, against the helper's own time for the same loads. */
  async hopProbe(url: string, count: number): Promise<{ readonly fetchMs: number; readonly helperMs: number }> {
    const { host: helper } = booted();
    await (await fetch(url)).arrayBuffer();
    const helperBefore = helper.timings.loadMs;
    const started = performance.now();
    for (let at = 0; at < count; at += 1) await (await fetch(url)).arrayBuffer();
    return { fetchMs: (performance.now() - started) / count, helperMs: (helper.timings.loadMs - helperBefore) / count };
  },

  /** One large file through the helper and through the service worker: the copy-heavy path. */
  async largeFileProbe(path: string): Promise<{ readonly bytes: number; readonly helperRawMs: number; readonly helperReadMs: number; readonly fetchRawMs: number; readonly helperModuleMs: number }> {
    const { host: helper } = booted();
    const raw = new URL(`/__vfs-raw${path}`, location.origin);
    const module = new URL(`/__vfs${path}`, location.origin);
    let started = performance.now();
    const readBefore = helper.timings.readMs;
    const response = await helper.load({ pathname: raw.pathname, search: "" });
    const helperRawMs = performance.now() - started;
    const helperReadMs = helper.timings.readMs - readBefore;
    started = performance.now();
    await (await fetch(raw)).arrayBuffer();
    const fetchRawMs = performance.now() - started;
    const fresh = new ModuleHost({ files: asyncKernelFs(booted().sys), resolver: new Resolver() });
    started = performance.now();
    await fresh.load({ pathname: module.pathname, search: "" });
    return { bytes: response.body.byteLength, helperRawMs, helperReadMs, fetchRawMs, helperModuleMs: performance.now() - started };
  },

  resetHostStats(): void {
    const { host: helper } = booted();
    Object.assign(helper.timings, { loads: 0, loadMs: 0, cacheHits: 0, readMs: 0, resolveMs: 0, transformMs: 0, readBytes: 0, servedBytes: 0 });
    helper.served.clear();
    helper.requests.length = 0;
  },

  /** A new helper with empty caches, granted to the service worker in place of the old one. */
  resetHost(): void {
    const { sys: target } = booted();
    disconnect?.();
    host = new RecordingHost({ files: asyncKernelFs(target), resolver: new Resolver() });
    disconnect = connectServiceWorker(host, navigator.serviceWorker);
  },

  swStats(): Promise<{ readonly id: string; readonly requests: number; readonly portRequests: number; readonly retries: number; readonly respondMs: number }> {
    const controller = navigator.serviceWorker.controller;
    if (controller === null) throw new Error("page is not controlled");
    const channel = new MessageChannel();
    const reply = new Promise<{ id: string; requests: number; portRequests: number; retries: number; respondMs: number }>((resolve) => {
      channel.port1.onmessage = (event) => resolve(event.data);
    });
    controller.postMessage({ type: "vk-test-stats" }, [channel.port2]);
    return reply;
  }
};

declare global {
  interface Window {
    vk: typeof vk;
  }
}

Reflect.set(globalThis, "vk", vk);
Reflect.set(globalThis, "__vkPageReady", true);
