/**
 * The Studio's virtual kernel for one open project: it boots the kernel in a frame on the
 * project's runtime origin (kernel-frame.ts), with the project's files persisted in that origin's
 * OPFS store, keeps the kernel's /workspace and the Studio workspace in step (workspace-sync.ts),
 * owns the interactive shells behind the terminal tabs, and knows which guest ports listen.
 */
import { WorkbenchError } from "@nuriteo/browser-host/kernel";
import { PROJECT_CONTENT_LIMITS } from "@nuriteo/workspace-runtime/project-limits";
import type { PortEvent, TerminalSize, WaitStatus, WorkbenchFailure } from "@nuriteo/browser-host/kernel";

import type { RuntimeTerminalFileChange, RuntimeWorkspacePort } from "#src/runtime/runtime-adapter.ts";
import { FramedWorkbench } from "#src/runtime/kernel/kernel-frame.ts";
import { NetworkBridge } from "#src/runtime/kernel/network-bridge.ts";
import { PackageCacheFrame } from "#src/runtime/kernel/package-cache-frame.ts";
import type { CacheUsage } from "#src/runtime/kernel/package-cache-frame.ts";
import type { FramedTerminal } from "#src/runtime/kernel/kernel-frame.ts";
import { acquirePackageTypes } from "#src/runtime/kernel/package-types.ts";
import type { PackageTypes } from "#src/runtime/kernel/package-types.ts";
import {
  asText,
  decodeBaseline,
  digest,
  encodeBaseline,
  isSyncedPath,
  reconcile,
  SeenRevision
} from "#src/runtime/kernel/workspace-sync.ts";

export const KERNEL_WORKSPACE = "/workspace";
const BASELINE_PATH = "/home/user/.local/state/nuriteo/studio-baseline.json";
export const SHELL_ENV = [
  "PATH=/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin",
  "HOME=/home/user",
  "TERM=xterm-256color",
  "LANG=C.UTF-8",
  "PS1=\\e[1;34m\\w\\e[0m \\$ "
] as const;
/** What "캐시 지우기" removes in the kernel: install snapshots (install-snapshot.ts), npm's cache, and node_modules' install record. */
const INSTALL_CACHE_PATHS = [
  "/home/user/.cache/nuriteo/install-snapshots",
  "/home/user/.npm/_cacache",
  `/workspace/node_modules/.nuriteo-install.json`
] as const;
/** Output kept for a terminal tab while it is not on screen. */
const SCROLLBACK_BYTES = 1 << 20;
const WORKSPACE_POLL_MS = 250;
const KERNEL_SETTLE_MS = 120;
const SIGINT = 2;
/** The largest file the workspace keeps (runtime-workspace.ts). */
const MAX_SYNCED_BYTES = PROJECT_CONTENT_LIMITS.maxFileBytes;
/** A package manager writes its lockfile once it has finished changing node_modules. */
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"]);
/**
 * node_modules' declarations are read again once its entries, the folder itself and the lockfiles
 * have been still this long, so an install's burst of entries costs one read, not one per entry.
 */
const PACKAGES_SETTLE_MS = 400;
/** What npm, pnpm and Yarn write into node_modules once an install has finished. */
const INSTALL_RECORDS = [
  "node_modules/.package-lock.json",
  "node_modules/.modules.yaml",
  "node_modules/.yarn-state.yml",
  "node_modules/.yarn-integrity"
];

export type StudioKernelFailure = WorkbenchFailure | { readonly kind: "unavailable" };

export type StudioKernelState =
  | { readonly status: "starting" }
  | { readonly status: "ready"; readonly notices: readonly StudioKernelNotice[] }
  | { readonly status: "failed"; readonly failure: StudioKernelFailure };

export type StudioKernelNotice =
  | { readonly kind: "conflict"; readonly paths: readonly string[] }
  | { readonly kind: "not-synced"; readonly paths: readonly string[] };

export type StudioKernelStorage = "persistent" | "memory";

type WorkspacePort = Pick<
  RuntimeWorkspacePort,
  "createText" | "currentRevision" | "deletePath" | "exportBundleFiles" | "getState" | "writeText"
>;

export type StudioKernelOptions = {
  /** Names the project's OPFS store and Web Lock. */
  readonly projectKey: string;
  /** The project's runtime origin (runtime-origin.ts); without one this deployment has no kernel. */
  readonly runtimeOrigin: string | undefined;
  /** The network gateway's WebSocket (network-bridge.ts), when the deployment has one; without it the kernel has only the fetch relay. */
  readonly networkGateway?: string;
  readonly workspace: () => WorkspacePort | undefined;
  /** Files a terminal process changed, already applied to the workspace. */
  readonly onWorkspaceChanged: (changes: readonly RuntimeTerminalFileChange[]) => void;
  /** The declarations node_modules holds for the project's dependencies; undefined while it holds none. */
  readonly onPackageTypes?: (types: PackageTypes | undefined) => void;
  /**
   * The project's environment variables, read each time a shell starts. They reach the shell's
   * environment only, so the dev servers and scripts it runs inherit them; no file holds them.
   */
  readonly environment?: () => readonly { readonly name: string; readonly value: string }[];
};

/** One terminal tab's shell, kept running while the tab is hidden. */
export class StudioTerminal {
  readonly exited: Promise<WaitStatus>;
  readonly #terminal: FramedTerminal;
  readonly #history: Uint8Array[] = [];
  readonly #listeners = new Set<(bytes: Uint8Array) => void>();
  #historyBytes = 0;

  constructor(terminal: FramedTerminal) {
    this.#terminal = terminal;
    this.exited = terminal.exited;
    terminal.onOutput((bytes) => {
      this.#history.push(bytes);
      this.#historyBytes += bytes.byteLength;
      while (this.#historyBytes > SCROLLBACK_BYTES && this.#history.length > 1)
        this.#historyBytes -= this.#history.shift()?.byteLength ?? 0;
      for (const listener of this.#listeners) listener(bytes);
    });
  }

  /** Whether the shell printed anything; one that exits 127 without printing never started. */
  get printed(): boolean {
    return this.#history.length > 0;
  }

  /** Resolves once the shell printed its prompt; input before that is echoed twice, by the terminal and by the shell. */
  whenPrompted(): Promise<void> {
    if (this.printed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const detach = this.attach(() => {
        detach();
        resolve();
      });
      this.exited.then(() => reject(new Error("the shell ended before its prompt")), reject);
    });
  }

  /** Replays what the tab printed so far, then streams; returns the function that detaches. */
  attach(listener: (bytes: Uint8Array) => void): () => void {
    for (const bytes of this.#history) listener(bytes);
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  input(data: string): void {
    this.#terminal.input(data);
  }

  resize(size: TerminalSize): void {
    this.#terminal.resize(size);
  }

  close(): Promise<void> {
    return this.#terminal.close();
  }
}

class UnavailableError extends Error {}

function asFailure(error: unknown): StudioKernelFailure {
  if (error instanceof UnavailableError) return { kind: "unavailable" };
  if (error instanceof WorkbenchError) return error.failure;
  return { kind: "crashed", message: error instanceof Error ? error.message : String(error) };
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? KERNEL_WORKSPACE : `${KERNEL_WORKSPACE}/${path.slice(0, slash)}`;
}

export class StudioKernel {
  readonly #options: StudioKernelOptions;
  readonly #listeners = new Set<() => void>();
  readonly #terminals = new Map<number, Promise<StudioTerminal>>();
  #state: StudioKernelState = { status: "starting" };
  #workbench: FramedWorkbench | undefined;
  /** Guest TCP ports with a listener, ascending; a new array whenever it changes. */
  #ports: readonly number[] = [];
  /** Listening sockets and the process that last listened, by port. */
  readonly #listening = new Map<number, { readonly sockets: number; readonly pid: number }>();
  #generation = 0;
  #stops: (() => void | Promise<void>)[] = [];
  /** Content both sides hold, by workspace path. */
  #agreed = new Map<string, string>();
  /** Kernel files the workspace cannot hold (binary or too large); not offered again. */
  #kernelOnly = new Set<string>();
  /** Every sync step runs here, one at a time: the one writer between workspace and kernel. */
  #queue: Promise<void> = Promise.resolve();
  readonly #revision = new SeenRevision();
  #pending = new Set<string>();
  #settle: ReturnType<typeof setTimeout> | undefined;
  /** The watch on node_modules' entries; a node_modules removed and made again needs a new one. */
  #packagesWatch: Promise<(() => Promise<void>) | undefined> = Promise.resolve(undefined);
  #packagesSettle: ReturnType<typeof setTimeout> | undefined;
  /** Whether an acquisition is running, and whether node_modules changed again since it began. */
  #acquiring = false;
  #acquireAgain = false;
  #packageTypes: PackageTypes | undefined;
  /** The shared package cache, opened with the first kernel and kept across restarts; undefined when it did not start. */
  #packageCache: Promise<PackageCacheFrame | undefined> | undefined;
  /** The running kernel's way to the network gateway, when the deployment has one. */
  #network: NetworkBridge | undefined;

  constructor(options: StudioKernelOptions) {
    this.#options = options;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getState = (): StudioKernelState => this.#state;

  /** Resolves once the kernel runs commands; rejects when this start fails. */
  whenReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      const settle = (): boolean => {
        if (this.#state.status === "starting") return false;
        if (this.#state.status === "ready") resolve();
        else reject(new Error("the kernel did not start"));
        return true;
      };
      if (settle()) return;
      const unsubscribe = this.subscribe(() => {
        if (settle()) unsubscribe();
      });
    });
  }

  /** The booted workbench, for measurements and test fixtures. */
  get workbench(): FramedWorkbench | undefined {
    return this.#workbench;
  }

  readonly getPorts = (): readonly number[] => this.#ports;

  /** What the last acquisition from node_modules found, for measurements and test fixtures. */
  get packageTypes(): PackageTypes | undefined {
    return this.#packageTypes;
  }

  /** Stops the server listening on `port` as Ctrl-C in its terminal would. */
  async stopPort(port: number): Promise<void> {
    const listener = this.#listening.get(port);
    if (listener === undefined || this.#workbench === undefined) throw new Error(`nothing listens on port ${port}`);
    await this.#workbench.signal(listener.pid, SIGINT);
  }

  /** A kernel net port for guest port `port` alone, for that port's preview. */
  netPort(port: number): Promise<MessagePort> {
    const workbench = this.#workbench;
    return workbench === undefined ? Promise.reject(new Error("the kernel is not ready")) : workbench.netPort(port);
  }

  async start(storage: StudioKernelStorage = "persistent"): Promise<void> {
    const generation = ++this.#generation;
    this.#set({ status: "starting" });
    try {
      const { runtimeOrigin } = this.#options;
      if (runtimeOrigin === undefined) throw new UnavailableError();
      this.#packageCache ??= PackageCacheFrame.open(runtimeOrigin).catch(() => undefined);
      const packageCache = await this.#packageCache;
      const { networkGateway } = this.#options;
      this.#network?.close();
      this.#network = networkGateway === undefined ? undefined : new NetworkBridge(() => new WebSocket(networkGateway));
      const workbench = await FramedWorkbench.open({
        runtimeOrigin,
        project: this.#options.projectKey,
        storage,
        ...(packageCache === undefined ? {} : { packageCache }),
        ...(this.#network === undefined ? {} : { gateway: this.#network.kernelPort })
      });
      if (generation !== this.#generation) {
        await workbench.close();
        return;
      }
      this.#workbench = workbench;
      void workbench.died.then((message) => {
        if (generation === this.#generation) this.#fail({ kind: "crashed", message });
      });
      this.#stops.push(workbench.onPortEvent((event) => this.#portChanged(event)));
      await this.#workbench.makeDirectory(KERNEL_WORKSPACE);
      const notices = await this.#reconcileOnOpen(workbench);
      this.#stops.push(await workbench.watchTree(KERNEL_WORKSPACE, (path) => this.#kernelChanged(path)));
      this.#stops.push(async () => (await this.#packagesWatch)?.());
      await this.#watchPackages(workbench);
      const poll = setInterval(() => this.#workspaceMaybeChanged(), WORKSPACE_POLL_MS);
      this.#stops.push(() => clearInterval(poll));
      if (generation === this.#generation) {
        this.#set({ status: "ready", notices });
        this.#acquirePackageTypes();
      }
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#fail(asFailure(error));
    }
  }

  /** Starts over after a failure, with a fresh kernel; `memory` keeps nothing past the page. */
  async restart(storage: StudioKernelStorage = "persistent"): Promise<void> {
    await this.#teardown();
    await this.start(storage);
  }

  /** The shell behind terminal tab `id`, started at `size` the first time. */
  terminal(id: number, size: TerminalSize): Promise<StudioTerminal> {
    const existing = this.#terminals.get(id);
    if (existing !== undefined) return existing;
    const workbench = this.#workbench;
    if (workbench === undefined || this.#state.status !== "ready")
      return Promise.reject(new Error("the kernel is not ready"));
    const env = shellEnvironment(this.#options.environment?.() ?? []);
    const opened = workbench
      .openTerminal({ ...size, cwd: KERNEL_WORKSPACE, env })
      .then((terminal) => new StudioTerminal(terminal));
    this.#terminals.set(id, opened);
    opened.catch(() => this.#terminals.delete(id));
    return opened;
  }

  /** Hangs up tab `id`'s shell; the next `terminal(id)` starts a new one. */
  async closeTerminal(id: number): Promise<void> {
    const terminal = this.#terminals.get(id);
    this.#terminals.delete(id);
    await (await terminal?.catch(() => undefined))?.close();
  }

  /** Copies workspace changes into the kernel now, as a shell command is about to read them. */
  async flushWorkspace(): Promise<void> {
    this.#workspaceMaybeChanged();
    await this.#queue;
  }

  /** The server now holds what the workspace holds: that content is the next open's baseline. */
  noteSaved(): void {
    const workbench = this.#workbench;
    const workspace = this.#options.workspace();
    if (workbench === undefined || workspace === undefined) return;
    void this.#enqueue(async () => {
      const baseline = new Map<string, string>();
      for (const file of workspace.exportBundleFiles())
        if (isSyncedPath(file.path)) baseline.set(file.path, await digest(file.bytes));
      await workbench.writeFile(BASELINE_PATH, encodeBaseline(baseline));
    }).catch(() => undefined);
  }

  /**
   * "캐시 지우기": empties the package cache every project in this browser shares, this project's
   * install snapshots and npm's own cache, and node_modules' install record, so the next run
   * installs from the registry. node_modules itself stays until that install replaces it.
   */
  async clearPackageCaches(): Promise<{ readonly shared: CacheUsage | undefined }> {
    const workbench = this.#workbench;
    if (workbench === undefined) throw new Error("the kernel is not ready");
    const packageCache = await this.#packageCache;
    const shared = await packageCache?.clear();
    for (const path of INSTALL_CACHE_PATHS) await workbench.remove(path);
    return { shared };
  }

  async dispose(): Promise<void> {
    this.#generation += 1;
    await this.#teardown();
    this.#listeners.clear();
    const packageCache = this.#packageCache;
    this.#packageCache = undefined;
    (await packageCache)?.close();
  }

  async #teardown(): Promise<void> {
    this.#network?.close();
    this.#network = undefined;
    clearTimeout(this.#settle);
    clearTimeout(this.#packagesSettle);
    for (const stop of this.#stops.splice(0)) await stop();
    const terminals = [...this.#terminals.values()];
    this.#terminals.clear();
    await this.#queue;
    await Promise.all(terminals.map(async (terminal) => (await terminal.catch(() => undefined))?.close()));
    const workbench = this.#workbench;
    this.#workbench = undefined;
    await workbench?.close();
    this.#agreed = new Map();
    this.#kernelOnly = new Set();
    this.#revision.reset();
    this.#packagesWatch = Promise.resolve(undefined);
    this.#packageTypes = undefined;
    this.#listening.clear();
    this.#setPorts();
  }

  #portChanged(event: PortEvent): void {
    if (event.addr.family === "unix") return;
    const { port } = event.addr;
    const sockets = (this.#listening.get(port)?.sockets ?? 0) + (event.listening ? 1 : -1);
    if (sockets > 0)
      this.#listening.set(port, {
        sockets,
        pid: event.listening ? event.pid : (this.#listening.get(port)?.pid ?? event.pid)
      });
    else this.#listening.delete(port);
    this.#setPorts();
  }

  #setPorts(): void {
    const ports = [...this.#listening.keys()].sort((left, right) => left - right);
    if (ports.length === this.#ports.length && ports.every((port, index) => port === this.#ports[index])) return;
    this.#ports = ports;
    for (const listener of this.#listeners) listener();
  }

  #set(state: StudioKernelState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  #fail(failure: StudioKernelFailure): void {
    this.#set({ status: "failed", failure });
  }

  #notify(notice: StudioKernelNotice): void {
    if (this.#state.status !== "ready" || notice.paths.length === 0) return;
    this.#set({
      status: "ready",
      notices: [...this.#state.notices.filter((existing) => existing.kind !== notice.kind), notice]
    });
  }

  #enqueue(step: () => Promise<void>): Promise<void> {
    const next = this.#queue.then(step);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async #reconcileOnOpen(workbench: FramedWorkbench): Promise<StudioKernelNotice[]> {
    const workspace = this.#options.workspace();
    if (workspace === undefined) return [];
    this.#revision.take(workspace.currentRevision());
    const workspaceBytes = new Map(workspace.exportBundleFiles().map((file) => [file.path, file.bytes]));
    const workspaceDigests = new Map<string, string>();
    for (const [path, bytes] of workspaceBytes) workspaceDigests.set(path, await digest(bytes));
    const kernelDigests = new Map<string, string>();
    const kernelBytes = new Map<string, Uint8Array>();
    for (const entry of await workbench.listTree(KERNEL_WORKSPACE)) {
      if (entry.kind !== "file") continue;
      const bytes = await workbench.readFile(`${KERNEL_WORKSPACE}/${entry.path}`);
      if (bytes === null) continue;
      kernelBytes.set(entry.path, bytes);
      kernelDigests.set(entry.path, await digest(bytes));
    }
    const baseline = decodeBaseline(await workbench.readFile(BASELINE_PATH));
    const actions = reconcile(baseline, workspaceDigests, kernelDigests);
    const changes: RuntimeTerminalFileChange[] = [];
    const notSynced: string[] = [];
    this.#agreed = new Map([...workspaceDigests].filter(([path, sum]) => kernelDigests.get(path) === sum));
    for (const action of actions) {
      const target = `${KERNEL_WORKSPACE}/${action.path}`;
      switch (action.kind) {
        case "to-kernel":
          await workbench.writeFile(target, workspaceBytes.get(action.path) ?? new Uint8Array());
          this.#agreed.set(action.path, workspaceDigests.get(action.path) ?? "");
          break;
        case "delete-in-kernel":
          await workbench.remove(target);
          break;
        case "to-workspace": {
          const change = this.#own(workspace, () =>
            this.#toWorkspace(workspace, action.path, kernelBytes.get(action.path) ?? new Uint8Array())
          );
          if (change === null) notSynced.push(action.path);
          else {
            changes.push(change);
            this.#agreed.set(action.path, kernelDigests.get(action.path) ?? "");
          }
          break;
        }
        case "delete-in-workspace":
          changes.push(...this.#own(workspace, () => this.#deleteInWorkspace(workspace, action.path)));
          break;
      }
    }
    await workbench.writeFile(
      BASELINE_PATH,
      encodeBaseline(new Map([...workspaceDigests].filter(([path]) => isSyncedPath(path))))
    );
    if (changes.length > 0) this.#options.onWorkspaceChanged(changes);
    const conflicts = actions.filter((action) => action.conflict).map((action) => action.path);
    return [
      ...(conflicts.length > 0 ? [{ kind: "conflict" as const, paths: conflicts }] : []),
      ...(notSynced.length > 0 ? [{ kind: "not-synced" as const, paths: notSynced }] : [])
    ];
  }

  /** Runs one synchronous workspace write that copies kernel content, which needs no push back. */
  #own<T>(workspace: WorkspacePort, write: () => T): T {
    return this.#revision.own(() => workspace.currentRevision(), write);
  }

  /** Writes kernel bytes into the workspace; null when the workspace cannot hold them. */
  #toWorkspace(workspace: WorkspacePort, path: string, bytes: Uint8Array): RuntimeTerminalFileChange | null {
    const text = bytes.byteLength <= MAX_SYNCED_BYTES ? asText(bytes) : null;
    if (text === null) {
      this.#kernelOnly.add(path);
      return null;
    }
    try {
      if (workspace.getState().files.some((file) => file.path === path)) {
        workspace.writeText(path, text);
        return { kind: "content", path };
      }
      workspace.createText(path, text);
      return { kind: "create", path };
    } catch {
      this.#kernelOnly.add(path);
      return null;
    }
  }

  /** Removes `path` and anything the workspace has under it. */
  #deleteInWorkspace(workspace: WorkspacePort, path: string): RuntimeTerminalFileChange[] {
    const changes: RuntimeTerminalFileChange[] = [];
    const state = workspace.getState();
    for (const file of state.files) {
      if (file.path !== path && !file.path.startsWith(`${path}/`)) continue;
      try {
        workspace.deletePath(file.path);
        changes.push({ kind: "delete", path: file.path });
      } catch {
        // Already gone, or the workspace refused; the next change to the path tries again.
      }
    }
    if (workspace.getState().directories.includes(path)) {
      try {
        workspace.deletePath(path);
      } catch {
        // An empty directory left behind is harmless.
      }
    }
    for (const agreed of [...this.#agreed.keys()])
      if (agreed === path || agreed.startsWith(`${path}/`)) this.#agreed.delete(agreed);
    this.#kernelOnly.delete(path);
    return changes;
  }

  #workspaceMaybeChanged(): void {
    const workspace = this.#options.workspace();
    const workbench = this.#workbench;
    if (workspace === undefined || workbench === undefined || !this.#revision.take(workspace.currentRevision())) return;
    void this.#enqueue(async () => {
      const present = new Set<string>();
      for (const file of workspace.exportBundleFiles()) {
        if (!isSyncedPath(file.path)) continue;
        present.add(file.path);
        const sum = await digest(file.bytes);
        if (this.#agreed.get(file.path) === sum) continue;
        await workbench.writeFile(`${KERNEL_WORKSPACE}/${file.path}`, file.bytes);
        this.#agreed.set(file.path, sum);
        workbench.invalidateModules({ kind: "entries", path: parentOf(file.path) });
        workbench.invalidateModules({ kind: "content", path: `${KERNEL_WORKSPACE}/${file.path}` });
      }
      for (const path of [...this.#agreed.keys()]) {
        if (present.has(path)) continue;
        await workbench.remove(`${KERNEL_WORKSPACE}/${path}`);
        this.#agreed.delete(path);
        workbench.invalidateModules({ kind: "entries", path: parentOf(path) });
      }
    }).catch(() => undefined);
  }

  #kernelChanged(path: string): void {
    if (path === "node_modules") void this.#watchPackages(this.#workbench);
    if (path === "node_modules" || LOCKFILES.has(path)) this.#packagesChanged();
    this.#pending.add(path);
    clearTimeout(this.#settle);
    // A build writes many files in a burst; take them in one pass once it pauses.
    this.#settle = setTimeout(() => {
      const paths = [...this.#pending].sort();
      this.#pending.clear();
      void this.#enqueue(() => this.#pullFromKernel(paths)).catch(() => undefined);
    }, KERNEL_SETTLE_MS);
  }

  async #pullFromKernel(paths: readonly string[]): Promise<void> {
    const workspace = this.#options.workspace();
    const workbench = this.#workbench;
    if (workspace === undefined || workbench === undefined) return;
    const changes: RuntimeTerminalFileChange[] = [];
    const notSynced: string[] = [];
    const visit = async (path: string): Promise<void> => {
      if (!isSyncedPath(path)) return;
      const absolute = `${KERNEL_WORKSPACE}/${path}`;
      workbench.invalidateModules({ kind: "entries", path: parentOf(path) });
      workbench.invalidateModules({ kind: "content", path: absolute });
      const bytes = await workbench.readFile(absolute);
      if (bytes === null) {
        const inside = await workbench.listTree(absolute).catch(() => null);
        if (inside === null) changes.push(...this.#own(workspace, () => this.#deleteInWorkspace(workspace, path)));
        else for (const entry of inside) if (entry.kind === "file") await visit(`${path}/${entry.path}`);
        return;
      }
      const sum = await digest(bytes);
      if (this.#agreed.get(path) === sum || this.#kernelOnly.has(path)) return;
      const change = this.#own(workspace, () => this.#toWorkspace(workspace, path, bytes));
      if (change === null) notSynced.push(path);
      else {
        this.#agreed.set(path, sum);
        changes.push(change);
      }
    };
    for (const path of paths) await visit(path);
    if (changes.length > 0) this.#options.onWorkspaceChanged(changes);
    if (notSynced.length > 0) this.#notify({ kind: "not-synced", paths: notSynced });
  }

  /** node_modules changed or may have; its declarations are read once the changes pause. */
  #packagesChanged(): void {
    clearTimeout(this.#packagesSettle);
    this.#packagesSettle = setTimeout(() => this.#acquirePackageTypes(), PACKAGES_SETTLE_MS);
  }

  /** Reads the declarations node_modules holds; a change while it reads starts one more pass after it. */
  #acquirePackageTypes(): void {
    const workbench = this.#workbench;
    const deliver = this.#options.onPackageTypes;
    if (workbench === undefined || deliver === undefined) return;
    if (this.#acquiring) {
      this.#acquireAgain = true;
      return;
    }
    const generation = this.#generation;
    const read = (paths: readonly string[]) => workbench.readTexts(paths.map((path) => `${KERNEL_WORKSPACE}/${path}`));
    this.#acquiring = true;
    void (async () => {
      const manifest = await workbench.readFile(`${KERNEL_WORKSPACE}/package.json`);
      const [types, records] = await Promise.all([
        acquirePackageTypes(manifest === null ? undefined : (asText(manifest) ?? undefined), read),
        read(INSTALL_RECORDS)
      ]);
      if (generation !== this.#generation || this.#workbench !== workbench) return;
      // npm makes every package's folder before it unpacks any; until it records the install as
      // finished, what is there is half written, and the record's arrival starts the next pass.
      if (types.files.size > 0 && records.every((record) => record === null)) return;
      this.#packageTypes = types.files.size === 0 ? undefined : types;
      deliver(this.#packageTypes);
    })()
      .catch(() => undefined)
      .finally(() => {
        this.#acquiring = false;
        if (!this.#acquireAgain) return;
        this.#acquireAgain = false;
        this.#acquirePackageTypes();
      });
  }

  /**
   * Installs change node_modules' entries, which the module service's resolver caches and the
   * editor's declarations come from; watched from whenever it is made, since a removed one takes
   * its watch with it.
   */
  async #watchPackages(workbench: FramedWorkbench | undefined): Promise<void> {
    if (workbench === undefined) return;
    const modules = `${KERNEL_WORKSPACE}/node_modules`;
    const changed = (): void => {
      workbench.invalidateModules({ kind: "entries", path: modules });
      this.#packagesChanged();
    };
    this.#packagesWatch = this.#packagesWatch.then(async (stop) => {
      await stop?.();
      return workbench.watchEntries(modules, changed).catch(() => undefined);
    });
    await this.#packagesWatch;
    workbench.invalidateModules({ kind: "entries", path: modules });
  }
}

/**
 * A shell's `NAME=value` list: the kernel's own variables, then the project's. A project variable
 * never replaces one of the kernel's (the server refuses those names too).
 */
export function shellEnvironment(variables: readonly { readonly name: string; readonly value: string }[]): string[] {
  const taken = new Set(SHELL_ENV.map((entry) => entry.slice(0, entry.indexOf("="))));
  return [
    ...SHELL_ENV,
    ...variables.filter((variable) => !taken.has(variable.name)).map(({ name, value }) => `${name}=${value}`)
  ];
}
