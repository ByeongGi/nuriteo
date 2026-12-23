/**
 * The Chrome test page: boots the real wasm kernel in a worker with Node's process worker as its
 * runner, starts the module service (the helper in its own worker, or on this page for
 * comparison), loads host trees into the kernel filesystem, and runs `node` as kernel processes.
 * Playwright drives it through `window.vk`.
 */
import { AsyncClient, attachChannel, ERRNO, SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys, waitStatus } from "../../../protocol/src/sys/index.ts";
import type { AsyncSys } from "../../../protocol/src/sys/index.ts";
import { KernelWorkerClient } from "../../../browser-host/src/kernel/kernel-worker-client.ts";
import type { ProcessSnapshot } from "../../../browser-host/src/kernel/process-host.ts";
import type { StorageConfig } from "../../../browser-host/src/kernel/kernel-worker-protocol.ts";
import type { RelayEvent } from "../../../browser-host/src/net/fetch-relay.ts";
import type { RelayPolicy } from "../../../browser-host/src/net/relay-policy.ts";
import { NODE_PATH } from "../../../process-runtime/src/exec.ts";
import { shareLibTable } from "../../../node-layer/src/lib-table.ts";
import { PROGRAM_PATHS } from "../../../node-layer/test/programs.ts";
import { installNpm } from "../../../node-layer/src/npm-image.ts";
import { connectServiceWorker, servePort } from "../../src/helper/bridge.ts";
import { ModuleHost } from "../../src/helper/module-host.ts";
import { startModuleService } from "../../src/helper/service.ts";
import type { ModuleService } from "../../src/helper/service.ts";
import { asyncKernelFs } from "../../src/kernel-fs.ts";
import { Resolver } from "../../src/resolver/resolver.ts";
import type { FsChange } from "../../src/resolver/resolver.ts";
import type { HostTimings, ModuleRequest, ModuleResponse } from "../../src/helper/module-host.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

/** Where the module helper runs: its own worker (the product's choice) or this page. */
export type HelperPlacement = "worker" | "page";
/** `serviceWorker` defaults to "/sw.js"; "/sw.js?cache=storage" is the code-cache experiment (server.ts). */
/** `warm` is the runner's count of workers loaded ahead of demand; unset leaves the runner's default. */
/** `network` boots the kernel with the fetch relay under `policy` and tells Node it has a network. */
export type BootOptions = {
  readonly helper?: HelperPlacement;
  readonly processWorker?: string;
  readonly serviceWorker?: string;
  readonly warm?: number;
  readonly network?: { readonly policy?: Partial<RelayPolicy> };
  /** Where `/` persists; without it `/` lives in the kernel's memory. */
  readonly storage?: StorageConfig;
};
export type NodeRun = {
  readonly status: ReturnType<typeof waitStatus>;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
  readonly page: { readonly lateMs: number; readonly longestMs: number };
};
/** Wall-clock marks a process of the marked runner posts (node-layer/test/marked-process-worker.ts). */
export type SpawnMarks = {
  readonly begun: number;
  readonly loaded: number;
  readonly entered: number;
  readonly exited: number;
};
/** One spawn: from the `nuriteo_spawn` call to `wait4`'s return, and the marks between, on the shared wall clock. */
export type SpawnSample = { readonly start: number; readonly reaped: number; readonly marks?: SpawnMarks };
export type SpawnBatch = {
  readonly samples: readonly SpawnSample[];
  readonly errors: number;
  readonly firstError?: string;
};
export type HostStats = HostTimings & {
  readonly served: Record<string, number>;
  readonly cacheEntries: number;
  readonly cacheBytes: number;
};
export type TreeEntry =
  | { readonly kind: "dir"; readonly mode: number }
  | { readonly kind: "file"; readonly mode: number; readonly sha256: string }
  | { readonly kind: "link"; readonly target: string };
type PackEntry = { readonly p: string; readonly k: "d" | "f" | "l"; readonly n?: number; readonly t?: string };

let kernel: KernelWorkerClient | undefined;
let sys: AsyncSys | undefined;
const netEvents: RelayEvent[] = [];
/** Records every request it answers, so a benchmark can replay the same list serially. */
class RecordingHost extends ModuleHost {
  readonly requests: ModuleRequest[] = [];
  override load(request: ModuleRequest): Promise<ModuleResponse> {
    this.requests.push({ pathname: request.pathname, search: request.search });
    return super.load(request);
  }
}

let host: RecordingHost | undefined;
let service: ModuleService | undefined;
let serviceWorkerUrl = "/sw.js";

async function startHelperWorker(client: KernelWorkerClient): Promise<ModuleService> {
  return startModuleService({
    endpoint: (await client.spawn()).endpoint,
    serviceWorkerUrl,
    helperWorkerUrl: "/packages/module-loader/src/helper/helper-worker.ts"
  });
}

/**
 * How long this page's thread could not run while a process ran: the time each 4 ms tick came
 * late, counted only past 10 ms of lateness (a dropped frame or worse), and the longest gap.
 */
function watchPageThread(): () => { readonly lateMs: number; readonly longestMs: number } {
  let last = performance.now();
  let lateMs = 0;
  let longestMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const gap = now - last;
    last = now;
    longestMs = Math.max(longestMs, gap);
    if (gap > 14) lateMs += gap - 4;
  }, 4);
  return () => {
    clearInterval(timer);
    return { lateMs, longestMs };
  };
}
let disconnect: (() => void) | undefined;
const spawnMarks = new Map<string, SpawnMarks>();
new BroadcastChannel("vk-spawn-marks").addEventListener(
  "message",
  (event: MessageEvent<SpawnMarks & { readonly id: string }>) => {
    const { id, ...marks } = event.data;
    spawnMarks.set(id, marks);
  }
);
let lastMark = 0;
/** Two threads of the page's process, so stdout and stderr drain at once without one blocking read queuing behind the other. */
let readers: readonly [AsyncSys, AsyncSys] | undefined;

function booted(): {
  readonly kernel: KernelWorkerClient;
  readonly sys: AsyncSys;
  readonly readers: readonly [AsyncSys, AsyncSys];
} {
  if (kernel === undefined || sys === undefined || readers === undefined) throw new Error("vk.boot() first");
  return { kernel, sys, readers };
}

function pageHost(): RecordingHost {
  if (host === undefined) throw new Error('this probe needs vk.boot({ helper: "page" })');
  return host;
}

async function drain(from: AsyncSys, owner: AsyncSys, fd: number): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for (let part = await from.read(fd, 65536); part.byteLength > 0; part = await from.read(fd, 65536))
    text += decoder.decode(part.slice(), { stream: true });
  await owner.close(fd);
  return text + decoder.decode();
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

async function writeFile(target: AsyncSys, path: string, bytes: Uint8Array, mode = 0o644): Promise<void> {
  const fd = await target.openat(AT.AT_FDCWD, path, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, mode);
  try {
    // O_CREAT's mode applies only to a new file.
    await target.fchmod(fd, mode);
    for (let done = 0; done < bytes.byteLength;) done += await target.write(fd, bytes.subarray(done));
  } finally {
    await target.close(fd);
  }
}

const vk = {
  async boot(options: BootOptions = {}): Promise<{ readonly isolated: boolean; readonly controlled: boolean }> {
    const worker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
    const client = new KernelWorkerClient({
      postMessage: (command, transfer) => worker.postMessage(command, transfer ?? []),
      onMessage: (listener) => worker.addEventListener("message", (event) => listener(event.data))
    });
    const native = await WebAssembly.compileStreaming(fetch("/packages/node-layer/native/node-native.wasm"));
    const lib = shareLibTable(
      new Uint8Array(await (await fetch("/packages/node-layer/dist/node-lib.bin")).arrayBuffer())
    );
    const entry = new URL(options.processWorker ?? "/packages/node-layer/dist/test-process-worker.js", location.href)
      .href;
    const network =
      options.network === undefined
        ? undefined
        : { native, ...(options.network.policy === undefined ? {} : { policy: options.network.policy }) };
    client.onNetEvent((event) => netEvents.push(event));
    await client.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")), {
      runner: {
        entry,
        programs: [...PROGRAM_PATHS],
        shared: { native, lib, ...(network === undefined ? {} : { network: "bridge" }) },
        ...(options.warm === undefined ? {} : { warm: options.warm })
      },
      ...(network === undefined ? {} : { network }),
      ...(options.storage === undefined ? {} : { storage: options.storage })
    });
    kernel = client;
    const opened = await client.spawn();
    sys = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
    const thread = async (): Promise<AsyncSys> =>
      asyncSys(new AsyncClient(attachChannel((await client.thread(opened.task)).endpoint)));
    readers = [await thread(), await thread()];
    for (let fd = 0; fd < 3; fd += 1) await sys.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0);
    const container = navigator.serviceWorker;
    serviceWorkerUrl = options.serviceWorker ?? serviceWorkerUrl;
    if ((options.helper ?? "worker") === "worker") {
      service = await startHelperWorker(client);
    } else {
      const pageSys = asyncSys(new AsyncClient(attachChannel((await client.spawn()).endpoint)));
      const created = new RecordingHost({ files: asyncKernelFs(pageSys), resolver: new Resolver() });
      host = created;
      disconnect = connectServiceWorker((port) => servePort(created, port), container);
      await container.register(serviceWorkerUrl, { type: "module", scope: "/" });
      await container.ready;
      if (container.controller === null)
        await new Promise((resolve) => container.addEventListener("controllerchange", resolve, { once: true }));
    }
    return { isolated: crossOriginIsolated, controlled: container.controller !== null };
  },

  /** `node ...argv` as a kernel process with piped stdout and stderr; resolves when it exits. */
  node(
    argv: readonly string[],
    options: { readonly cwd?: string; readonly env?: readonly string[] } = {}
  ): Promise<NodeRun> {
    return vk.exec(NODE_PATH, ["node", ...argv], options);
  },

  /** The program at `path` with `argv`, stdout and stderr piped; resolves when it exits. */
  async exec(
    path: string,
    argv: readonly string[],
    options: { readonly cwd?: string; readonly env?: readonly string[] } = {}
  ): Promise<NodeRun> {
    const {
      sys: main,
      readers: [outSide, errSide]
    } = booted();
    const [outRead, outWrite] = await main.pipe2(O.O_CLOEXEC);
    const [errRead, errWrite] = await main.pipe2(O.O_CLOEXEC);
    const started = performance.now();
    const watch = watchPageThread();
    const pid = await main.nuriteo_spawn(AT.AT_FDCWD, path, {
      argv: [...argv],
      envp: ["HOME=/home/user", "PATH=/usr/local/bin:/usr/bin:/bin", ...(options.env ?? [])],
      actions: [
        { kind: "dup2", from: outWrite, to: 1 },
        { kind: "dup2", from: errWrite, to: 2 },
        { kind: "chdir", path: options.cwd ?? "/workspace" }
      ]
    });
    await main.close(outWrite);
    await main.close(errWrite);
    const [stdout, stderr] = await Promise.all([drain(outSide, main, outRead), drain(errSide, main, errRead)]);
    const status = waitStatus((await outSide.wait4(pid, 0)).wstatus ?? 0);
    const ms = performance.now() - started;
    return { status, stdout, stderr, ms, page: watch() };
  },

  /**
   * `count` sequential spawns of `path` with `argv`, stdout and stderr piped and drained. A spawn
   * counts as an error unless it exits 0 with `stdout` as given.
   */
  async spawnBatch(
    path: string,
    argv: readonly string[],
    count: number,
    options: { readonly cwd?: string; readonly env?: readonly string[]; readonly stdout?: string } = {}
  ): Promise<SpawnBatch> {
    const {
      sys: main,
      readers: [outSide, errSide]
    } = booted();
    const timed: { readonly id: string; readonly start: number; readonly reaped: number }[] = [];
    let errors = 0;
    let firstError: string | undefined;
    for (let index = 0; index < count; index += 1) {
      lastMark += 1;
      const id = String(lastMark);
      const [outRead, outWrite] = await main.pipe2(O.O_CLOEXEC);
      const [errRead, errWrite] = await main.pipe2(O.O_CLOEXEC);
      const start = performance.timeOrigin + performance.now();
      const pid = await main.nuriteo_spawn(AT.AT_FDCWD, path, {
        argv: [...argv],
        envp: ["HOME=/home/user", "PATH=/usr/local/bin:/usr/bin:/bin", `VK_SPAWN_MARK=${id}`, ...(options.env ?? [])],
        actions: [
          { kind: "dup2", from: outWrite, to: 1 },
          { kind: "dup2", from: errWrite, to: 2 },
          { kind: "chdir", path: options.cwd ?? "/workspace" }
        ]
      });
      await main.close(outWrite);
      await main.close(errWrite);
      const [stdout, stderr] = await Promise.all([drain(outSide, main, outRead), drain(errSide, main, errRead)]);
      const status = waitStatus((await outSide.wait4(pid, 0)).wstatus ?? 0);
      const reaped = performance.timeOrigin + performance.now();
      if (
        status.kind !== "exited" ||
        status.code !== 0 ||
        (options.stdout !== undefined && stdout !== options.stdout)
      ) {
        errors += 1;
        firstError ??= `${argv.join(" ")}: ${JSON.stringify(status)} stdout ${JSON.stringify(stdout.slice(0, 200))} stderr ${JSON.stringify(stderr.slice(0, 400))}`;
      }
      timed.push({ id, start, reaped });
    }
    // A broadcast posted just before exit_group can arrive after the reap.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const samples = timed.map(({ id, start, reaped }): SpawnSample => {
      const marks = spawnMarks.get(id);
      spawnMarks.delete(id);
      return marks === undefined ? { start, reaped } : { start, reaped, marks };
    });
    return firstError === undefined ? { samples, errors } : { samples, errors, firstError };
  },

  /** `count` spawns of `path` at once, on the page's /dev/null descriptors; ms from the first spawn to each reap, in pid order, and the failures. */
  async burst(
    path: string,
    argv: readonly string[],
    count: number
  ): Promise<{ readonly reaped: readonly number[]; readonly errors: number }> {
    const {
      sys: main,
      readers: [waiter]
    } = booted();
    const started = performance.now();
    const pids = await Promise.all(
      Array.from({ length: count }, () =>
        main.nuriteo_spawn(AT.AT_FDCWD, path, { argv: [...argv], envp: ["PATH=/usr/bin:/bin"] })
      )
    );
    const reaped: number[] = [];
    let errors = 0;
    for (const pid of pids) {
      const status = waitStatus((await waiter.wait4(pid, 0)).wstatus ?? 0);
      if (status.kind !== "exited" || status.code !== 0) errors += 1;
      reaped.push(performance.now() - started);
    }
    return { reaped, errors };
  },

  /** What a long session could accumulate: the kernel's heap and what the host holds for processes. */
  async counters(): Promise<{
    readonly kernelHeap: number;
    readonly processes: number;
    readonly channels: number;
    readonly runners: number;
    readonly threads: number;
  }> {
    const { kernel: client } = booted();
    const [storage, snapshot] = await Promise.all([client.storageStats(), client.processes()]);
    return {
      kernelHeap: storage.heapBytes,
      processes: snapshot.processes.length,
      channels: snapshot.channels,
      runners: snapshot.runners,
      threads: snapshot.threads
    };
  },

  async readText(path: string): Promise<string> {
    const { sys: target } = booted();
    const fd = await target.openat(AT.AT_FDCWD, path, O.O_RDONLY, 0);
    const decoder = new TextDecoder();
    let text = "";
    try {
      for (let part = await target.read(fd, 65536); part.byteLength > 0; part = await target.read(fd, 65536))
        text += decoder.decode(part.slice(), { stream: true });
    } finally {
      await target.close(fd);
    }
    return text + decoder.decode();
  },

  /** Copies a host directory (served packed by the test server) to `mount` in the kernel. */
  async load(
    dir: string,
    mount: string
  ): Promise<{ readonly files: number; readonly links: number; readonly bytes: number; readonly ms: number }> {
    const { sys: target } = booted();
    const body = new Uint8Array(
      await (await fetch(`/pack?dir=${encodeURIComponent(dir)}&mount=${encodeURIComponent(mount)}`)).arrayBuffer()
    );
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

  /** Every regular file under `dir` in the kernel, by path relative to it, as hex SHA-256 and size. */
  async digests(dir: string): Promise<Record<string, { readonly sha256: string; readonly size: number }>> {
    const { sys: target } = booted();
    const out: Record<string, { readonly sha256: string; readonly size: number }> = {};
    const walk = async (relative: string): Promise<void> => {
      const fd = await target.openat(AT.AT_FDCWD, `${dir}/${relative}`, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
      const names: { name: string; directory: boolean }[] = [];
      try {
        for (
          let batch = await target.getdents64(fd, 65536);
          batch.length > 0;
          batch = await target.getdents64(fd, 65536)
        ) {
          for (const entry of batch)
            if (entry.d_name !== "." && entry.d_name !== "..")
              names.push({ name: entry.d_name, directory: entry.d_type === 4 });
        }
      } finally {
        await target.close(fd);
      }
      for (const { name, directory } of names) {
        const path = relative === "" ? name : `${relative}/${name}`;
        if (directory) {
          await walk(path);
          continue;
        }
        const file = await target.openat(AT.AT_FDCWD, `${dir}/${path}`, O.O_RDONLY | O.O_CLOEXEC, 0);
        const parts: Uint8Array<ArrayBuffer>[] = [];
        try {
          for (
            let part = await target.read(file, 1 << 20);
            part.byteLength > 0;
            part = await target.read(file, 1 << 20)
          )
            parts.push(new Uint8Array(part));
        } finally {
          await target.close(file);
        }
        const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        out[path] = {
          sha256: [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
          size: bytes.byteLength
        };
      }
    };
    await walk("");
    return out;
  },

  /** Unpacks dist/npm-image.bin (build-npm-image.ts) into the user's prefix. */
  async installNpm(): Promise<{ readonly files: number; readonly bytes: number; readonly ms: number }> {
    const image = new Uint8Array(await (await fetch("/packages/node-layer/dist/npm-image.bin")).arrayBuffer());
    const started = performance.now();
    const installed = await installNpm(booted().sys, image);
    return { ...installed, ms: performance.now() - started };
  },

  /**
   * Every entry under `dir` in the kernel, by path relative to it: directories, regular files with
   * their permission bits and hex SHA-256, and symlinks with their targets. Symlinks are not followed.
   */
  async tree(dir: string): Promise<Record<string, TreeEntry>> {
    const { sys: target } = booted();
    const out: Record<string, TreeEntry> = {};
    const walk = async (relative: string): Promise<void> => {
      const fd = await target.openat(
        AT.AT_FDCWD,
        relative === "" ? dir : `${dir}/${relative}`,
        O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC,
        0
      );
      const names: string[] = [];
      try {
        for (
          let batch = await target.getdents64(fd, 65536);
          batch.length > 0;
          batch = await target.getdents64(fd, 65536)
        ) {
          for (const entry of batch) if (entry.d_name !== "." && entry.d_name !== "..") names.push(entry.d_name);
        }
      } finally {
        await target.close(fd);
      }
      for (const name of names.sort()) {
        const path = relative === "" ? name : `${relative}/${name}`;
        const full = `${dir}/${path}`;
        const stat = await target.newfstatat(AT.AT_FDCWD, full, AT.AT_SYMLINK_NOFOLLOW);
        const type = stat.st_mode & 0o170000;
        if (type === 0o040000) {
          out[path] = { kind: "dir", mode: stat.st_mode & 0o7777 };
          await walk(path);
        } else if (type === 0o120000) {
          out[path] = {
            kind: "link",
            target: new TextDecoder().decode((await target.readlinkat(AT.AT_FDCWD, full, 4096)).slice())
          };
        } else {
          const file = await target.openat(AT.AT_FDCWD, full, O.O_RDONLY | O.O_CLOEXEC, 0);
          const parts: Uint8Array<ArrayBuffer>[] = [];
          try {
            for (
              let part = await target.read(file, 1 << 20);
              part.byteLength > 0;
              part = await target.read(file, 1 << 20)
            )
              parts.push(new Uint8Array(part));
          } finally {
            await target.close(file);
          }
          const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await new Blob(parts).arrayBuffer()));
          out[path] = {
            kind: "file",
            mode: stat.st_mode & 0o7777,
            sha256: [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("")
          };
        }
      }
    };
    await walk("");
    return out;
  },

  /** The host's processes, threads, channels and runners, for leak checks. */
  processes(): Promise<ProcessSnapshot> {
    return booted().kernel.processes();
  },

  /** A kernel net control port, for the preview (browser-host/src/preview). */
  netPort(): Promise<MessagePort> {
    return booted().kernel.netPort();
  },

  /** `node ...argv` left running, its stdout and stderr appended to `log`; resolves to its pid. */
  async spawnNode(
    argv: readonly string[],
    options: { readonly cwd?: string; readonly env?: readonly string[]; readonly log: string }
  ): Promise<number> {
    const { sys: main } = booted();
    const log = await main.openat(AT.AT_FDCWD, options.log, O.O_WRONLY | O.O_CREAT | O.O_APPEND | O.O_CLOEXEC, 0o644);
    const pid = await main.nuriteo_spawn(AT.AT_FDCWD, NODE_PATH, {
      argv: ["node", ...argv],
      envp: ["HOME=/home/user", "PATH=/usr/local/bin:/usr/bin:/bin", ...(options.env ?? [])],
      actions: [
        { kind: "dup2", from: log, to: 1 },
        { kind: "dup2", from: log, to: 2 },
        { kind: "chdir", path: options.cwd ?? "/workspace" }
      ]
    });
    await main.close(log);
    return pid;
  },

  /** Sends `signal` (default SIGKILL) to `pid` and reaps it. */
  async kill(pid: number, signal = 9): Promise<void> {
    const { sys: main } = booted();
    await main.kill(pid, signal);
    await main.wait4(pid, 0);
  },

  async mkdirs(path: string): Promise<void> {
    await mkdirs(booted().sys, path);
  },

  async symlink(target: string, path: string): Promise<void> {
    await booted().sys.symlinkat(target, AT.AT_FDCWD, path);
  },

  /** What the relay did since the last call: every request it fetched or refused. */
  takeNetEvents(): RelayEvent[] {
    return netEvents.splice(0);
  },

  /** Kernel calls the server answered so far, for counting the calls a command makes. */
  kernelStats() {
    return booted().kernel.stats();
  },

  /** The kernel's heap and the storage device's calls so far. */
  storageStats() {
    return booted().kernel.storageStats();
  },

  /** Commits `/` to its device. */
  sync(): Promise<void> {
    return booted().kernel.sync();
  },

  async write(path: string, text: string, change: FsChange["kind"] = "content", mode = 0o644): Promise<void> {
    const { sys: target } = booted();
    await writeFile(target, path, new TextEncoder().encode(text), mode);
    host?.invalidate({ kind: change, path });
    service?.invalidate({ kind: change, path });
  },

  /** As `write`, for a binary file: `base64` holds its bytes. */
  async writeBytes(path: string, base64: string, mode = 0o644): Promise<void> {
    const { sys: target } = booted();
    await writeFile(
      target,
      path,
      Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)),
      mode
    );
    host?.invalidate({ kind: "content", path });
    service?.invalidate({ kind: "content", path });
  },

  async hostStats(): Promise<HostStats> {
    if (service !== undefined) return (await service.stats()) as HostStats;
    const helper = pageHost();
    return {
      ...helper.timings,
      served: Object.fromEntries(helper.served),
      cacheEntries: helper.cacheEntries,
      cacheBytes: helper.cacheBytes
    };
  },

  /**
   * Replays the requests the current helper answered, one at a time, on a fresh helper: the
   * phase timings are then exclusive. Runs the list twice, cold then warm.
   */
  async replay(): Promise<{
    readonly requests: number;
    readonly cold: Record<string, number>;
    readonly warm: Record<string, number>;
  }> {
    const { sys: target } = booted();
    const recorded = pageHost();
    const replayed = new ModuleHost({ files: asyncKernelFs(target), resolver: new Resolver() });
    const pass = async (): Promise<Record<string, number>> => {
      Object.assign(replayed.timings, {
        loads: 0,
        loadMs: 0,
        cacheHits: 0,
        readMs: 0,
        resolveMs: 0,
        transformMs: 0,
        readBytes: 0,
        servedBytes: 0
      });
      const started = performance.now();
      for (const request of recorded.requests) await replayed.load(request);
      return {
        wallMs: performance.now() - started,
        ...replayed.timings,
        transformOnlyMs: replayed.timings.transformMs - replayed.timings.resolveMs
      };
    };
    const cold = await pass();
    const warm = await pass();
    return { requests: recorded.requests.length, cold, warm };
  },

  /** Serial fetches of one module URL through the service worker, against the helper's own time for the same loads. */
  async hopProbe(url: string, count: number): Promise<{ readonly fetchMs: number; readonly helperMs: number }> {
    const helper = pageHost();
    await (await fetch(url)).arrayBuffer();
    const helperBefore = helper.timings.loadMs;
    const started = performance.now();
    for (let at = 0; at < count; at += 1) await (await fetch(url)).arrayBuffer();
    return { fetchMs: (performance.now() - started) / count, helperMs: (helper.timings.loadMs - helperBefore) / count };
  },

  /** One large file through the helper and through the service worker: the copy-heavy path. */
  async largeFileProbe(path: string): Promise<{
    readonly bytes: number;
    readonly helperRawMs: number;
    readonly helperReadMs: number;
    readonly fetchRawMs: number;
    readonly helperModuleMs: number;
  }> {
    const helper = pageHost();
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
    return {
      bytes: response.body.byteLength,
      helperRawMs,
      helperReadMs,
      fetchRawMs,
      helperModuleMs: performance.now() - started
    };
  },

  resetHostStats(): void {
    const helper = pageHost();
    Object.assign(helper.timings, {
      loads: 0,
      loadMs: 0,
      cacheHits: 0,
      readMs: 0,
      resolveMs: 0,
      transformMs: 0,
      readBytes: 0,
      servedBytes: 0
    });
    helper.served.clear();
    helper.requests.length = 0;
  },

  /** A new helper with empty caches, granted to the service worker in place of the old one. */
  async resetHost(): Promise<void> {
    const { sys: target, kernel: client } = booted();
    if (service !== undefined) {
      service.stop();
      service = await startHelperWorker(client);
      return;
    }
    pageHost();
    disconnect?.();
    const created = new RecordingHost({ files: asyncKernelFs(target), resolver: new Resolver() });
    host = created;
    disconnect = connectServiceWorker((port) => servePort(created, port), navigator.serviceWorker);
  },

  swStats(): Promise<{
    readonly id: string;
    readonly requests: number;
    readonly portRequests: number;
    readonly retries: number;
    readonly respondMs: number;
  }> {
    const controller = navigator.serviceWorker.controller;
    if (controller === null) throw new Error("page is not controlled");
    const channel = new MessageChannel();
    const reply = new Promise<{
      id: string;
      requests: number;
      portRequests: number;
      retries: number;
      respondMs: number;
    }>((resolve) => {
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
