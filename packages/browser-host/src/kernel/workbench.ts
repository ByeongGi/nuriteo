/**
 * One project's kernel on a page: the kernel worker with `/` persisted in the project's OPFS store,
 * the bundled process worker for every guest process, the module service its guests import
 * through, the fetch relay under DEFAULT_POLICY for guest connections out of the kernel, a page
 * process for file access, and interactive terminals. This is the piece a product
 * page holds; it knows nothing of editors or React.
 */
import { configureResolver } from "../net/resolver-config.ts";
import { compileEmulator } from "./cpu-emulator.ts";
import { AsyncClient, attachChannel, ERRNO, SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys } from "../../../protocol/src/sys/index.ts";
import type { AsyncSys, InotifyEvent } from "../../../protocol/src/sys/index.ts";
import { shareLibTable } from "../../../node-layer/src/lib-table.ts";
import { installNpm, NPM_RELEASE } from "../../../node-layer/src/npm-image.ts";
import { activateModuleServiceWorker, startModuleService } from "../../../module-loader/src/helper/service.ts";
import type { ModuleService } from "../../../module-loader/src/helper/service.ts";
import type { FsChange } from "../../../module-loader/src/resolver/resolver.ts";
import { KernelBootError } from "./kernel-module.ts";
import type { BootFailure, PortEvent } from "./kernel-module.ts";
import { KernelTerminal } from "./kernel-terminal.ts";
import type { TerminalOptions } from "./kernel-terminal.ts";
import { KernelWorkerClient } from "./kernel-worker-client.ts";
import type { StorageConfig } from "./kernel-worker-protocol.ts";
import type { RelayPolicy } from "../net/relay-policy.ts";

export { KernelTerminal } from "./kernel-terminal.ts";
export type { TerminalOptions, TerminalSize } from "./kernel-terminal.ts";
export type { WaitStatus } from "../../../protocol/src/sys/index.ts";
export type { PortEvent } from "./kernel-module.ts";

const { at: AT, open: O, mode: MODE, inotify: IN } = SYSCALL_FLAGS;

/** URLs of the kernel runtime assets, all on the page's origin. */
export type WorkbenchAssets = {
  readonly kernelWorker: string;
  readonly kernelWasm: string;
  /** crates/rv64-emu's module; with it the kernel runs riscv64 Linux binaries, without it they are refused. */
  readonly cpuEmulator?: string;
  /** The bundled process worker; it is also the module service worker's scope, so make it unique per project. */
  readonly processWorker: string;
  readonly nodeLib: string;
  readonly nodeNative: string;
  readonly moduleHelper: string;
  readonly moduleServiceWorker: string;
  /** npm's image (node-layer's build-npm-image.ts), installed in the user's prefix on the first boot. */
  readonly npmImage: string;
  /** Image paths the process worker has programs for; boot installs a placeholder at each. */
  readonly programs: readonly string[];
  /** `nuriteo-install` (node-layer's install-snapshot.ts), put on PATH at every boot when given. */
  readonly installTool?: string;
};

export type WorkbenchOptions = {
  readonly assets: WorkbenchAssets;
  readonly storage: { readonly kind: "opfs"; readonly project: string } | { readonly kind: "memory" };
  /** How long a reload waits for the previous page's kernel worker to let go of the project's lock. */
  readonly lockWaitMs?: number;
  /** The fetch relay's policy, DEFAULT_POLICY's value for each field it leaves out; `allow: ["registry.npmjs.org"]` drops Google Fonts. */
  readonly policy?: Partial<RelayPolicy>;
  /** A port to the shared package cache (net/package-cache.ts); the relay takes registry tarballs from it. */
  readonly packageCache?: MessagePort;
  /** A port to the network gateway (net/gateway-wire.ts); with it programs reach real addresses. */
  readonly gateway?: MessagePort;
};

/** Why a workbench could not start or stopped, in the terms a person can act on. */
export type WorkbenchFailure =
  | { readonly kind: "not-isolated" }
  | { readonly kind: "held-elsewhere" }
  | { readonly kind: "storage"; readonly reason: Exclude<BootFailure, "held-elsewhere">; readonly message: string }
  | { readonly kind: "assets"; readonly message: string }
  | { readonly kind: "crashed"; readonly message: string };

export class WorkbenchError extends Error {
  readonly failure: WorkbenchFailure;

  constructor(failure: WorkbenchFailure) {
    super("message" in failure ? `${failure.kind}: ${failure.message}` : failure.kind);
    this.name = "WorkbenchError";
    this.failure = failure;
  }
}

export type TreeEntry = { readonly path: string; readonly kind: "file" | "directory" };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoOf(error: unknown): number | undefined {
  return error instanceof SyscallError ? error.errno : undefined;
}

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

/** A worker that failed to load reports it as an `error` event, and a kernel that panicked through `died`. */
function workerFailure(worker: Worker): Promise<string> {
  return new Promise((resolve) =>
    worker.addEventListener("error", (event) => resolve(event.message || "the kernel worker failed to load"), {
      once: true
    })
  );
}

const NPM_MARKER = "/home/user/.local/state/nuriteo/npm-tree";
/** Where `nuriteo-install` goes: the npm prefix's bin, first on the terminal's PATH. */
export const INSTALL_TOOL_PATH = "/home/user/.local/bin/nuriteo-install";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What `attach` needs beyond a booted kernel client: the parts a page has and a Node test does not. */
export type WorkbenchParts = {
  readonly died: Promise<string>;
  readonly modules?: ModuleService;
  /** Ends the kernel's worker once the kernel has stopped. */
  readonly terminate: () => void;
  readonly pageHide?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
};

export class KernelWorkbench {
  /** Resolves with a message once the kernel has died; every call after that fails. */
  readonly died: Promise<string>;
  readonly #client: KernelWorkerClient;
  readonly #sys: AsyncSys;
  readonly #parts: WorkbenchParts;
  readonly #stopSyncOnHide: () => void;
  #closed = false;

  private constructor(client: KernelWorkerClient, sys: AsyncSys, parts: WorkbenchParts) {
    this.#client = client;
    this.#sys = sys;
    this.#parts = parts;
    this.died = parts.died;
    this.#stopSyncOnHide = parts.pageHide === undefined ? () => undefined : client.syncOnPageHide(parts.pageHide);
  }

  /** A workbench on a kernel that is already booted, with a page process of its own for file access. */
  static async attach(client: KernelWorkerClient, parts: WorkbenchParts): Promise<KernelWorkbench> {
    const sys = asyncSys(new AsyncClient(attachChannel((await client.spawn()).endpoint)));
    for (let fd = 0; fd < 3; fd += 1) await sys.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0);
    return new KernelWorkbench(client, sys, parts);
  }

  /** @throws `WorkbenchError` with the failure a person can act on. */
  static async open(options: WorkbenchOptions): Promise<KernelWorkbench> {
    if (!globalThis.crossOriginIsolated) throw new WorkbenchError({ kind: "not-isolated" });
    const { assets } = options;
    const worker = new Worker(assets.kernelWorker, { type: "module", name: "nuriteo-kernel" });
    const client = new KernelWorkerClient({
      postMessage: (command, transfer = []) => worker.postMessage(command, transfer),
      onMessage: (listener) => worker.addEventListener("message", (event) => listener(event.data))
    });
    const died = Promise.race([client.died, workerFailure(worker)]);
    try {
      const [wasm, native, lib, , rv64] = await Promise.race([
        Promise.all([
          WebAssembly.compileStreaming(fetchOk(assets.kernelWasm)),
          WebAssembly.compileStreaming(fetchOk(assets.nodeNative)),
          fetchOk(assets.nodeLib).then(async (response) => shareLibTable(new Uint8Array(await response.arrayBuffer()))),
          // Before the boot below, which already loads process workers ahead of demand.
          activateModuleServiceWorker({ serviceWorkerUrl: assets.moduleServiceWorker, scope: assets.processWorker }),
          assets.cpuEmulator === undefined
            ? undefined
            : fetchOk(assets.cpuEmulator).then(async (response) =>
                compileEmulator(new Uint8Array(await response.arrayBuffer()))
              )
        ]),
        died.then((message) => Promise.reject(new Error(message)))
      ]).catch((error: unknown) => {
        throw new WorkbenchError({ kind: "assets", message: describe(error) });
      });
      const storage: StorageConfig =
        options.storage.kind === "opfs" ? { kind: "opfs", project: options.storage.project } : { kind: "memory" };
      const network = {
        native,
        ...(options.policy === undefined ? {} : { policy: options.policy }),
        ...(options.packageCache === undefined ? {} : { packageCache: options.packageCache }),
        ...(options.gateway === undefined ? {} : { gateway: options.gateway })
      };
      await KernelWorkbench.#boot(
        client,
        wasm,
        {
          storage,
          network,
          runner: {
            entry: assets.processWorker,
            programs: assets.programs,
            shared: { native, lib, network: "bridge", ...(rv64 === undefined ? {} : { rv64 }) }
          }
        },
        options.lockWaitMs ?? 3_000
      );
      const root = (await client.spawn(undefined, { root: true })).endpoint;
      await configureResolver(asyncSys(new AsyncClient(attachChannel(root))), options.gateway !== undefined);
      const modules = await startModuleService({
        endpoint: (await client.spawn()).endpoint,
        serviceWorkerUrl: assets.moduleServiceWorker,
        helperWorkerUrl: assets.moduleHelper,
        scope: assets.processWorker
      }).catch((error: unknown) => {
        throw new WorkbenchError({ kind: "assets", message: `module service: ${describe(error)}` });
      });
      const workbench = await KernelWorkbench.attach(client, {
        died,
        modules,
        terminate: () => worker.terminate(),
        pageHide: globalThis
      });
      await workbench.#installNpm(assets.npmImage).catch((error: unknown) => {
        throw new WorkbenchError({ kind: "assets", message: `npm: ${describe(error)}` });
      });
      if (assets.installTool !== undefined) {
        await workbench.#installProgram(assets.installTool, INSTALL_TOOL_PATH).catch((error: unknown) => {
          throw new WorkbenchError({ kind: "assets", message: `nuriteo-install: ${describe(error)}` });
        });
      }
      return workbench;
    } catch (error) {
      worker.terminate();
      throw error;
    }
  }

  /**
   * A page that reloads starts its kernel while the previous page's worker may still hold the
   * project's lock, so `held-elsewhere` is retried for `lockWaitMs` before it is believed.
   */
  static async #boot(
    client: KernelWorkerClient,
    wasm: WebAssembly.Module,
    options: Parameters<KernelWorkerClient["boot"]>[1],
    lockWaitMs: number
  ): Promise<void> {
    const deadline = performance.now() + lockWaitMs;
    for (let attempt = options ?? {}; ;) {
      try {
        await client.boot(wasm, attempt);
        return;
      } catch (error) {
        if (!(error instanceof KernelBootError))
          throw new WorkbenchError({ kind: "crashed", message: describe(error) });
        if (error.failure !== "held-elsewhere")
          throw new WorkbenchError({ kind: "storage", reason: error.failure, message: error.message });
        if (performance.now() >= deadline) throw new WorkbenchError({ kind: "held-elsewhere" });
        // The first request transferred the network's ports to the worker, which keeps them for the retry.
        if (attempt.network !== undefined) {
          const { packageCache: _cache, gateway: _gateway, ...network } = attempt.network;
          attempt = { ...attempt, network };
        }
        await sleep(200);
      }
    }
  }

  /** The marker holds the tree's digest and is written last, so an interrupted or older install is redone. */
  async #installNpm(url: string): Promise<void> {
    const installed = await this.readFile(NPM_MARKER);
    if (installed !== null && new TextDecoder().decode(installed) === NPM_RELEASE.treeSha256) return;
    await installNpm(this.#sys, new Uint8Array(await (await fetchOk(url)).arrayBuffer()));
    await this.writeFile(NPM_MARKER, new TextEncoder().encode(NPM_RELEASE.treeSha256));
  }

  /** Writes a guest program at `path` unless the same bytes are there already. */
  async #installProgram(url: string, path: string): Promise<void> {
    const bytes = new Uint8Array(await (await fetchOk(url)).arrayBuffer());
    const installed = await this.readFile(path);
    if (
      installed !== null &&
      installed.byteLength === bytes.byteLength &&
      installed.every((byte, at) => byte === bytes[at])
    )
      return;
    await this.remove(`${path}.new`);
    await this.writeFile(`${path}.new`, bytes, 0o755);
    await this.rename(`${path}.new`, path);
  }

  openTerminal(options: TerminalOptions): Promise<KernelTerminal> {
    return KernelTerminal.open(this.#client, options);
  }

  /** The file's bytes, or null when it is not a regular file. */
  async readFile(path: string): Promise<Uint8Array | null> {
    try {
      const stat = await this.#sys.newfstatat(AT.AT_FDCWD, path, 0);
      if ((stat.st_mode & MODE.S_IFMT) !== MODE.S_IFREG) return null;
      const first = await this.#sys.nuriteo_readfile(AT.AT_FDCWD, path, 0, stat.st_size);
      if (first.buf.byteLength >= first.statbuf.st_size) return first.buf.slice(0, first.statbuf.st_size);
      const fd = await this.#sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
      try {
        const parts: Uint8Array[] = [];
        for (
          let part = await this.#sys.read(fd, 1 << 20);
          part.byteLength > 0;
          part = await this.#sys.read(fd, 1 << 20)
        )
          parts.push(part.slice());
        const bytes = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
        let at = 0;
        for (const part of parts) {
          bytes.set(part, at);
          at += part.byteLength;
        }
        return bytes;
      } finally {
        await this.#sys.close(fd);
      }
    } catch (error) {
      if (errnoOf(error) === ERRNO.ENOENT || errnoOf(error) === ERRNO.ENOTDIR) return null;
      throw error;
    }
  }

  /**
   * Writes the whole file, creating missing parent directories; `mode` applies to a new file.
   *
   * One kernel call truncates it and writes its first MiB, so a watcher hears of one change and
   * finds the new text. With a call for each, a watcher that looked between the two read an empty
   * file, and one that drops what follows closely on a change, as chokidar does, kept that.
   */
  async writeFile(path: string, bytes: Uint8Array, mode = 0o644): Promise<void> {
    await this.makeDirectory(path.slice(0, path.lastIndexOf("/")));
    let done = 0;
    do {
      done += await this.#sys.nuriteo_writefile(AT.AT_FDCWD, path, mode, bytes.subarray(done), done);
    } while (done < bytes.byteLength);
  }

  /** `mkdir -p`. */
  async makeDirectory(path: string): Promise<void> {
    let current = "";
    for (const part of path.split("/").filter((segment) => segment !== "")) {
      current += `/${part}`;
      try {
        await this.#sys.mkdirat(AT.AT_FDCWD, current, 0o755);
      } catch (error) {
        if (errnoOf(error) !== ERRNO.EEXIST) throw error;
      }
    }
  }

  /** `rm -rf`. */
  async remove(path: string): Promise<void> {
    let stat;
    try {
      stat = await this.#sys.newfstatat(AT.AT_FDCWD, path, AT.AT_SYMLINK_NOFOLLOW);
    } catch (error) {
      if (errnoOf(error) === ERRNO.ENOENT) return;
      throw error;
    }
    if ((stat.st_mode & MODE.S_IFMT) !== MODE.S_IFDIR) {
      await this.#sys.unlinkat(AT.AT_FDCWD, path, 0);
      return;
    }
    for (const name of await this.#names(path)) await this.remove(`${path}/${name}`);
    await this.#sys.unlinkat(AT.AT_FDCWD, path, AT.AT_REMOVEDIR);
  }

  async symlink(target: string, path: string): Promise<void> {
    await this.makeDirectory(path.slice(0, path.lastIndexOf("/")));
    await this.#sys.symlinkat(target, AT.AT_FDCWD, path);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.makeDirectory(to.slice(0, to.lastIndexOf("/")));
    await this.#sys.renameat2(AT.AT_FDCWD, from, AT.AT_FDCWD, to, 0);
  }

  /** Every file and directory under `root`, relative to it, skipping directories `skip` names. */
  async listTree(root: string, skip: (name: string) => boolean): Promise<TreeEntry[]> {
    const out: TreeEntry[] = [];
    const walk = async (relative: string): Promise<void> => {
      for (const entry of await this.#entries(relative === "" ? root : `${root}/${relative}`)) {
        const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (entry.directory) {
          if (skip(entry.name)) continue;
          out.push({ path, kind: "directory" });
          await walk(path);
        } else if (entry.regular) out.push({ path, kind: "file" });
      }
    };
    await walk("");
    return out;
  }

  /**
   * Reports paths under `root` (relative to it) that were created, written, removed or renamed,
   * watching each directory as inotify does, one level at a time, and new directories as they
   * appear. `skip` names directories left unwatched. `onChange` may get a path more than once.
   * Resolves to the function that stops watching.
   */
  async watchTree(
    root: string,
    skip: (name: string) => boolean,
    onChange: (path: string) => void
  ): Promise<() => Promise<void>> {
    const stops = new Map<string, () => Promise<void>>();
    const mask =
      IN.IN_CREATE | IN.IN_DELETE | IN.IN_CLOSE_WRITE | IN.IN_MOVED_FROM | IN.IN_MOVED_TO | IN.IN_DELETE_SELF;
    let stopped = false;
    const watchDirectory = async (relative: string): Promise<void> => {
      if (stopped || stops.has(relative)) return;
      const absolute = relative === "" ? root : `${root}/${relative}`;
      let stop: () => Promise<void>;
      try {
        stop = await this.#client.watch(absolute, mask, (event: InotifyEvent) => {
          if ((event.mask & IN.IN_DELETE_SELF) !== 0 || (event.mask & IN.IN_IGNORED) !== 0) {
            stops.delete(relative);
            return;
          }
          if (event.name === "") return;
          const path = relative === "" ? event.name : `${relative}/${event.name}`;
          onChange(path);
          if (
            (event.mask & IN.IN_ISDIR) !== 0 &&
            (event.mask & (IN.IN_CREATE | IN.IN_MOVED_TO)) !== 0 &&
            !skip(event.name)
          ) {
            // Files created before the new watch took hold are reported by the scan.
            void watchDirectory(path)
              .then(() => this.listTree(`${root}/${path}`, skip))
              .then(
                (entries) => {
                  for (const entry of entries) onChange(`${path}/${entry.path}`);
                },
                () => undefined
              );
          }
        });
      } catch {
        return;
      }
      stops.set(relative, stop);
      for (const entry of await this.#entries(absolute).catch(() => [])) {
        if (entry.directory && !skip(entry.name))
          await watchDirectory(relative === "" ? entry.name : `${relative}/${entry.name}`);
      }
    };
    await watchDirectory("");
    return async () => {
      stopped = true;
      const all = [...stops.values()];
      stops.clear();
      await Promise.all(all.map((stop) => stop().catch(() => undefined)));
    };
  }

  /** Watches one existing directory's entries, as `node_modules` is watched so the module service sees installs. */
  watchEntries(path: string, onChange: () => void): Promise<() => Promise<void>> {
    return this.#client.watch(path, IN.IN_CREATE | IN.IN_DELETE | IN.IN_MOVED_FROM | IN.IN_MOVED_TO, () => onChange());
  }

  /** Calls `listener` whenever a guest TCP listener starts or stops; returns the function that stops listening. */
  onPortEvent(listener: (event: PortEvent) => void): () => void {
    return this.#client.onPortEvent(listener);
  }

  /** A kernel net control port (`net/connection.ts`) that sees and reaches guest port `only` alone. */
  netPort(only: number): Promise<MessagePort> {
    return this.#client.netPort(only);
  }

  /** The module service caches resolutions until it is told a directory's entries or a package.json changed. */
  invalidateModules(change: FsChange): void {
    this.#parts.modules?.invalidate(change);
  }

  /** `kill(pid, sig)` from the page's own process, as a person stopping a server from a ports list does. */
  async signal(pid: number, sig: number): Promise<void> {
    await this.#sys.kill(pid, sig);
  }

  /** Memory the kernel's wasm heap holds now. */
  async kernelHeapBytes(): Promise<number> {
    return (await this.#client.storageStats()).heapBytes;
  }

  async processCount(): Promise<{ readonly processes: number; readonly runners: number }> {
    const snapshot = await this.#client.processes();
    return { processes: snapshot.processes.length, runners: snapshot.runners };
  }

  async sync(): Promise<void> {
    await this.#client.sync();
  }

  /** Fault injection: the kernel panics as a bug would make it. */
  injectPanic(): void {
    this.#client.injectPanic();
  }

  /** Commits `/`, stops the kernel and its workers; terminals hang up with it. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopSyncOnHide();
    this.#parts.modules?.stop();
    await Promise.race([this.#client.stop(), this.died, sleep(2_000)]).catch(() => undefined);
    this.#parts.terminate();
  }

  async #names(path: string): Promise<string[]> {
    return (await this.#entries(path)).map((entry) => entry.name);
  }

  async #entries(
    path: string
  ): Promise<{ readonly name: string; readonly directory: boolean; readonly regular: boolean }[]> {
    const fd = await this.#sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
    const out: { name: string; directory: boolean; regular: boolean }[] = [];
    try {
      for (
        let batch = await this.#sys.getdents64(fd, 65536);
        batch.length > 0;
        batch = await this.#sys.getdents64(fd, 65536)
      ) {
        for (const entry of batch) {
          if (entry.d_name === "." || entry.d_name === "..") continue;
          out.push({ name: entry.d_name, directory: entry.d_type === DT_DIR, regular: entry.d_type === DT_REG });
        }
      }
    } finally {
      await this.#sys.close(fd);
    }
    return out;
  }
}

const DT_DIR = 4;
const DT_REG = 8;
