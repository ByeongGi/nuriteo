/**
 * The app page's hold on a project's kernel: a hidden iframe on the project's runtime origin
 * (kernel-frame-main.ts) and the one MessagePort to it. Offers what the Studio needs of a
 * KernelWorkbench (files, watches, terminals, port events, preview grants) and treats every
 * message from the frame as untrusted: it is parsed, bounded, and dropped when malformed.
 */
import { WorkbenchError } from "@nuriteo/browser-host/kernel";
import type { PortEvent, TerminalOptions, TerminalSize, TreeEntry, WaitStatus } from "@nuriteo/browser-host/kernel";

import {
  FRAME_CONNECT,
  FRAME_PROTOCOL_VERSION,
  isReady,
  parseEvent,
  ProtocolError,
  replies
} from "#src/runtime/kernel/kernel-frame-protocol.ts";
import type {
  BootPort,
  FrameEvent,
  FrameRequest,
  FrameStats,
  FrameStorage,
  FsChange
} from "#src/runtime/kernel/kernel-frame-protocol.ts";
import type { PackageCacheFrame } from "#src/runtime/kernel/package-cache-frame.ts";
import { RUNTIME_FRAME_PATH } from "#src/runtime/kernel/runtime-origin.ts";

/** A cold frame loads its document and script before it says it is ready. */
const READY_TIMEOUT_MS = 30_000;

type Pending = {
  readonly resolve: (event: Extract<FrameEvent, { kind: "reply"; ok: true }>) => void;
  readonly reject: (error: Error) => void;
};
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type FramedWorkbenchOptions = {
  /** `https://k-<label>.<runtime domain>`, from the server (runtime-origin.ts). */
  readonly runtimeOrigin: string;
  readonly project: string;
  readonly storage: FrameStorage;
  /** Where the hidden iframe goes; the document body by default. */
  readonly container?: HTMLElement;
  /** The shared package cache; the kernel gets a port of its own to it. */
  readonly packageCache?: PackageCacheFrame;
  /** The kernel's end of the way to the network gateway (network-bridge.ts). */
  readonly gateway?: MessagePort;
};

/** A terminal in the frame: the slice of KernelTerminal the Studio uses. */
export class FramedTerminal {
  readonly exited: Promise<WaitStatus>;
  readonly #workbench: FramedWorkbench;
  readonly #id: number;
  readonly #listeners = new Set<(bytes: Uint8Array) => void>();
  readonly #exit = Promise.withResolvers<WaitStatus>();

  constructor(workbench: FramedWorkbench, id: number) {
    this.#workbench = workbench;
    this.#id = id;
    this.exited = this.#exit.promise;
  }

  onOutput(listener: (bytes: Uint8Array) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  input(data: string): void {
    this.#workbench.send({ op: "terminal-input", terminal: this.#id, data });
  }

  resize(size: TerminalSize): void {
    this.#workbench.send({ op: "terminal-resize", terminal: this.#id, cols: size.cols, rows: size.rows });
  }

  async close(): Promise<void> {
    await this.#workbench.call({ op: "terminal-close", terminal: this.#id }, replies.none).catch(() => undefined);
  }

  /** @internal Output and exit as the frame reports them. */
  deliver(event: Extract<FrameEvent, { kind: "output" | "exit" }>): void {
    if (event.kind === "exit") this.#exit.resolve(event.status);
    else for (const listener of this.#listeners) listener(event.bytes);
  }

  /** @internal The kernel died: a shell that was running will not report its exit. */
  abandon(error: Error): void {
    this.#exit.reject(error);
  }
}

export class FramedWorkbench {
  /** Resolves with a message once the kernel has died or the frame went away. */
  readonly died: Promise<string>;
  readonly #frame: HTMLIFrameElement;
  readonly #port: MessagePort;
  readonly #pending = new Map<number, Pending>();
  readonly #terminals = new Map<number, FramedTerminal>();
  readonly #watches = new Map<number, (path?: string) => void>();
  readonly #portListeners = new Set<(event: PortEvent) => void>();
  readonly #died = Promise.withResolvers<string>();
  #nextId = 1;
  #closed = false;
  #rejected = 0;

  private constructor(frame: HTMLIFrameElement, port: MessagePort) {
    this.#frame = frame;
    this.#port = port;
    this.died = this.#died.promise;
    port.addEventListener("message", (message) => this.#receive(message));
    // Chrome reports the other end going away (the frame's process crashed or it navigated).
    port.addEventListener("close", () => this.#die("the kernel frame went away"));
    port.start();
  }

  /** @throws `WorkbenchError` with the failure a person can act on. */
  static async open(options: FramedWorkbenchOptions): Promise<FramedWorkbench> {
    if (!globalThis.crossOriginIsolated) throw new WorkbenchError({ kind: "not-isolated" });
    const runtime = new URL(options.runtimeOrigin);
    const frame = document.createElement("iframe");
    const src = new URL(RUNTIME_FRAME_PATH, runtime);
    src.searchParams.set("app", location.origin);
    frame.src = src.href;
    frame.title = "프로젝트 실행 환경";
    frame.hidden = true;
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.setAttribute("allow", "cross-origin-isolated");
    frame.setAttribute("referrerpolicy", "no-referrer");
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        removeEventListener("message", listen);
        reject(new WorkbenchError({ kind: "assets", message: "the kernel frame did not start" }));
      }, READY_TIMEOUT_MS);
      const listen = (event: MessageEvent): void => {
        if (event.source !== frame.contentWindow || event.origin !== runtime.origin || !isReady(event.data)) return;
        clearTimeout(timer);
        removeEventListener("message", listen);
        resolve();
      };
      addEventListener("message", listen);
    });
    (options.container ?? document.body).append(frame);
    try {
      await ready;
      const channel = new MessageChannel();
      frame.contentWindow?.postMessage({ kind: FRAME_CONNECT, version: FRAME_PROTOCOL_VERSION }, runtime.origin, [
        channel.port2
      ]);
      const workbench = new FramedWorkbench(frame, channel.port1);
      const ports: Partial<Record<BootPort, MessagePort | undefined>> = {
        packageCache: options.packageCache?.kernelPort(),
        gateway: options.gateway
      };
      const transfers = (["packageCache", "gateway"] as const).filter((name) => ports[name] !== undefined);
      await workbench.call(
        { op: "boot", storage: options.storage, project: options.project, transfers },
        replies.none,
        transfers.flatMap((name) => ports[name] ?? [])
      );
      return workbench;
    } catch (error) {
      frame.remove();
      throw error;
    }
  }

  /** Messages from the frame that failed to parse and were dropped. */
  get rejectedMessages(): number {
    return this.#rejected;
  }

  /** @internal */
  send(request: Extract<FrameRequest, { op: "invalidate" | "terminal-input" | "terminal-resize" | "panic" }>): void {
    if (!this.#closed) this.#port.postMessage(request);
  }

  /** @internal Sends a request and parses its reply with `parse`. */
  async call<T>(
    request: DistributiveOmit<Extract<FrameRequest, { id: number }>, "id">,
    parse: (value: unknown) => T,
    transfer: Transferable[] = []
  ): Promise<T> {
    return parse((await this.#request(request, transfer)).value);
  }

  #request(
    request: DistributiveOmit<Extract<FrameRequest, { id: number }>, "id">,
    transfer: Transferable[] = []
  ): Promise<Extract<FrameEvent, { kind: "reply"; ok: true }>> {
    if (this.#closed) return Promise.reject(new Error("the kernel frame is closed"));
    const id = this.#nextId++;
    const reply = Promise.withResolvers<Extract<FrameEvent, { kind: "reply"; ok: true }>>();
    this.#pending.set(id, reply);
    this.#port.postMessage({ ...request, id }, transfer);
    return reply.promise;
  }

  #receive(message: MessageEvent): void {
    let event: FrameEvent;
    try {
      event = parseEvent(message.data, message.ports);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      this.#rejected += 1;
      for (const port of message.ports) port.close();
      return;
    }
    switch (event.kind) {
      case "reply": {
        const pending = this.#pending.get(event.id);
        if (pending === undefined) {
          this.#rejected += 1;
          if (event.ok) event.port?.close();
          return;
        }
        this.#pending.delete(event.id);
        if (event.ok) pending.resolve(event);
        else pending.reject(new WorkbenchError(event.failure));
        return;
      }
      case "output":
      case "exit": {
        const terminal = this.#terminals.get(event.terminal);
        if (terminal === undefined) this.#rejected += 1;
        else terminal.deliver(event);
        return;
      }
      case "changed": {
        const watch = this.#watches.get(event.watch);
        if (watch === undefined) this.#rejected += 1;
        else watch(event.path);
        return;
      }
      case "port":
        for (const listener of this.#portListeners) listener(event.event);
        return;
      case "died":
        this.#die(event.message);
        return;
      default: {
        const exhaustive: never = event;
        throw new Error(`unhandled frame event ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  #die(message: string): void {
    this.#died.resolve(message);
    const error = new Error(message);
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    for (const terminal of this.#terminals.values()) terminal.abandon(error);
  }

  async openTerminal(options: TerminalOptions): Promise<FramedTerminal> {
    const id = await this.call(
      {
        op: "terminal-open",
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd ?? "/",
        env: [...(options.env ?? [])]
      },
      replies.handle
    );
    const terminal = new FramedTerminal(this, id);
    this.#terminals.set(id, terminal);
    void terminal.exited.finally(() => this.#terminals.delete(id)).catch(() => undefined);
    return terminal;
  }

  /** The file's bytes, or null when it is not a regular file. */
  readFile(path: string): Promise<Uint8Array | null> {
    return this.call({ op: "read", path }, replies.bytesOrNull);
  }

  /** Each file's UTF-8 text, or null when it is not a regular file or not text. */
  async readTexts(paths: readonly string[]): Promise<(string | null)[]> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const all = await Promise.all(paths.map((path) => this.readFile(path).catch(() => null)));
    return all.map((bytes) => {
      if (bytes === null) return null;
      try {
        return decoder.decode(bytes);
      } catch {
        return null;
      }
    });
  }

  /** Writes the whole file, creating missing parent directories; `mode` applies to a new file. */
  writeFile(path: string, bytes: Uint8Array, mode?: number): Promise<void> {
    // Copied, never transferred: the bytes may be the workspace's own.
    return this.call(
      { op: "write", path, bytes: new Uint8Array(bytes), ...(mode === undefined ? {} : { mode }) },
      replies.none
    );
  }

  makeDirectory(path: string): Promise<void> {
    return this.call({ op: "mkdir", path }, replies.none);
  }

  remove(path: string): Promise<void> {
    return this.call({ op: "remove", path }, replies.none);
  }

  symlink(target: string, path: string): Promise<void> {
    return this.call({ op: "symlink", target, path }, replies.none);
  }

  /** Every file and directory under `root`, relative to it, without the kernel-only directories (workspace-sync.ts). */
  listTree(root: string): Promise<TreeEntry[]> {
    return this.call({ op: "list", root }, replies.tree);
  }

  /** Paths under `root` (relative to it) that changed, as KernelWorkbench.watchTree reports them. */
  async watchTree(root: string, onChange: (path: string) => void): Promise<() => Promise<void>> {
    return this.#watch({ op: "watch-tree", root }, (path) => path !== undefined && onChange(path));
  }

  watchEntries(path: string, onChange: () => void): Promise<() => Promise<void>> {
    return this.#watch({ op: "watch-entries", path }, () => onChange());
  }

  async #watch(
    request: { op: "watch-tree"; root: string } | { op: "watch-entries"; path: string },
    listener: (path?: string) => void
  ): Promise<() => Promise<void>> {
    const watch = await this.call(request, replies.handle);
    this.#watches.set(watch, listener);
    return async () => {
      this.#watches.delete(watch);
      await this.call({ op: "unwatch", watch }, replies.none).catch(() => undefined);
    };
  }

  invalidateModules(change: FsChange): void {
    this.send({ op: "invalidate", change });
  }

  onPortEvent(listener: (event: PortEvent) => void): () => void {
    this.#portListeners.add(listener);
    return () => this.#portListeners.delete(listener);
  }

  /** A kernel net control port that sees and reaches guest port `port` alone, for that port's preview. */
  async netPort(port: number): Promise<MessagePort> {
    const reply = await this.#request({ op: "net", port });
    if (reply.port === undefined) throw new Error("the kernel frame granted no port");
    return reply.port;
  }

  /** Sends `signal` to guest process `pid`. */
  async signal(pid: number, signal: number): Promise<void> {
    await this.call({ op: "signal", pid, signal }, replies.none);
  }

  async sync(): Promise<void> {
    await this.call({ op: "sync" }, replies.none);
  }

  stats(): Promise<FrameStats> {
    return this.call({ op: "stats" }, replies.stats);
  }

  async kernelHeapBytes(): Promise<number> {
    return (await this.stats()).heapBytes;
  }

  async processCount(): Promise<{ readonly processes: number; readonly runners: number }> {
    const { processes, runners } = await this.stats();
    return { processes, runners };
  }

  /** Fault injection: the kernel panics as a bug would make it. */
  injectPanic(): void {
    this.send({ op: "panic" });
  }

  /** Commits `/`, stops the kernel and its workers, and removes the frame. */
  async close(): Promise<void> {
    if (this.#closed) return;
    await Promise.race([
      this.call({ op: "close" }, replies.none),
      this.died,
      new Promise((resolve) => setTimeout(resolve, 3_000))
    ]).catch(() => undefined);
    this.#closed = true;
    this.#port.close();
    this.#frame.remove();
    this.#die("the kernel frame was closed");
  }
}
