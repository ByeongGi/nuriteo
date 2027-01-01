import type { KernelServerStats, OpenedChannel, TaskId } from "../../../protocol/src/kernel-channel/index.ts";
import {
  parseCounts,
  parseEvent,
  parseOpened,
  parseSnapshot,
  parseStats,
  parseStorageStats
} from "./kernel-worker-protocol.ts";
import type {
  KernelCommand,
  KernelWasmSource,
  NetworkConfig,
  RunnerConfig,
  StorageConfig,
  StorageStats
} from "./kernel-worker-protocol.ts";
import type { RelayEvent } from "../net/fetch-relay.ts";
import type { InotifyEvent } from "../../../protocol/src/sys/socket.ts";
import { KernelBootError } from "./kernel-module.ts";
import type { PortEvent } from "./kernel-module.ts";
import type { ProcessSnapshot } from "./process-host.ts";

/** A browser `Worker` and a Node `worker_threads` `Worker` both adapt to this. */
export type KernelWorkerPort = {
  /** Must pass `transfer` on to the worker's `postMessage`; `netPort` transfers a MessagePort. */
  readonly postMessage: (command: KernelCommand, transfer?: Transferable[]) => void;
  readonly onMessage: (listener: (data: unknown) => void) => void;
};

type Pending = { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export class KernelWorkerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KernelWorkerError";
  }
}

/** Drives a kernel worker from the thread that created it. */
export class KernelWorkerClient {
  /** Resolves with the panic or trap message once the kernel dies. */
  readonly died: Promise<string>;
  readonly #port: KernelWorkerPort;
  readonly #pending = new Map<number, Pending>();
  readonly #portListeners = new Set<(event: PortEvent) => void>();
  readonly #watchListeners = new Map<number, (event: InotifyEvent) => void>();
  readonly #netListeners = new Set<(event: RelayEvent) => void>();
  #nextId = 1;

  constructor(port: KernelWorkerPort) {
    this.#port = port;
    const died = Promise.withResolvers<string>();
    this.died = died.promise;
    port.onMessage((data) => {
      const event = parseEvent(data);
      if (event.kind === "died") {
        died.resolve(event.message);
        return;
      }
      if (event.kind === "port") {
        const { kind: _kind, ...portEvent } = event;
        for (const listener of this.#portListeners) listener(portEvent);
        return;
      }
      if (event.kind === "watch") {
        this.#watchListeners.get(event.watch)?.(event.event);
        return;
      }
      if (event.kind === "net") {
        for (const listener of this.#netListeners) listener(event.event);
        return;
      }
      const pending = this.#pending.get(event.id);
      if (pending === undefined) return;
      this.#pending.delete(event.id);
      if (event.ok) pending.resolve(event.value);
      else if (event.failure !== undefined) pending.reject(new KernelBootError(event.failure, event.message));
      else pending.reject(new KernelWorkerError(event.message));
    });
  }

  /**
   * With `runner`, `nuriteo_spawn` starts each child in a worker running `runner.entry`, and each
   * of `runner.programs` (paths in `/bin` or `/usr/bin`) gets an executable placeholder. With
   * `storage`, `/` is the project's OPFS store, which the worker holds a Web Lock on.
   *
   * @throws `KernelBootError` when another tab holds the project (`held-elsewhere`) or its store
   * cannot be opened. With `network`, guest connections outside the kernel become `fetch`es under
   * its policy; see `onNetEvent`.
   */
  async boot(
    wasm: KernelWasmSource,
    options: {
      readonly cpuCount?: number;
      readonly runner?: RunnerConfig;
      readonly storage?: StorageConfig;
      readonly network?: NetworkConfig;
    } = {}
  ): Promise<void> {
    const { packageCache, gateway } = options.network ?? {};
    const transfer = [packageCache, gateway].filter((port) => port !== undefined);
    await this.#request(
      {
        kind: "boot",
        wasm,
        ...(options.cpuCount === undefined ? {} : { cpuCount: options.cpuCount }),
        ...(options.runner === undefined ? {} : { runner: options.runner }),
        ...(options.storage === undefined ? {} : { storage: options.storage }),
        ...(options.network === undefined ? {} : { network: options.network })
      },
      transfer
    );
  }

  /** Commits `/` now. */
  async sync(): Promise<void> {
    await this.#request({ kind: "sync" });
  }

  /**
   * Asks the worker to commit `/` whenever the page is hidden, the last moment a page that is
   * closing still runs; the worker may be gone before it answers, so the commit timer stays the
   * guarantee. Returns the function that stops asking.
   */
  syncOnPageHide(target: Pick<EventTarget, "addEventListener" | "removeEventListener"> = globalThis): () => void {
    const hidden = (): void => {
      this.sync().catch(() => undefined);
    };
    target.addEventListener("pagehide", hidden);
    return () => target.removeEventListener("pagehide", hidden);
  }

  /**
   * A new process under `parent` (default: init) with its own channel and no runner: the caller drives
   * it. With `root` it runs as root, and so do the processes it starts.
   */
  async spawn(parent?: TaskId, options: { readonly root?: boolean } = {}): Promise<OpenedChannel> {
    return parseOpened(
      await this.#request({
        kind: "spawn",
        ...(parent === undefined ? {} : { parent }),
        ...(options.root === true ? { root: true } : {})
      })
    );
  }

  /** A new thread in the process of `sibling`, sharing its descriptors, with its own channel. */
  async thread(sibling: TaskId): Promise<OpenedChannel> {
    return parseOpened(await this.#request({ kind: "thread", sibling }));
  }

  /** Tells the kernel a client is gone: its channel closes and its parked calls are dropped. */
  async release(task: TaskId): Promise<boolean> {
    return (await this.#request({ kind: "release", task })) === true;
  }

  async enosysCounts(): Promise<Map<number, number>> {
    return parseCounts(await this.#request({ kind: "enosys" }));
  }

  /** The processes the host runs and the channels open, to check that nothing leaked. */
  async processes(): Promise<ProcessSnapshot> {
    return parseSnapshot(await this.#request({ kind: "processes" }));
  }

  async stats(): Promise<KernelServerStats> {
    return parseStats(await this.#request({ kind: "stats" }));
  }

  /** The kernel's live heap and the device calls `/` made so far. */
  async storageStats(): Promise<StorageStats> {
    return parseStorageStats(await this.#request({ kind: "storage" }));
  }

  async stop(): Promise<void> {
    await this.#request({ kind: "stop" });
  }

  /** Calls `listener` whenever a TCP listener starts or stops; returns the function that stops listening. */
  onPortEvent(listener: (event: PortEvent) => void): () => void {
    this.#portListeners.add(listener);
    return () => this.#portListeners.delete(listener);
  }

  /** Every request the outbound relay fetched or refused, as it happens; returns the function that stops listening. */
  onNetEvent(listener: (event: RelayEvent) => void): () => void {
    this.#netListeners.add(listener);
    return () => this.#netListeners.delete(listener);
  }

  /** inotify events on `path` whose bits are in `mask`, as `KernelHost.watch` delivers them; resolves to the function that ends it. */
  async watch(path: string, mask: number, listener: (event: InotifyEvent) => void): Promise<() => Promise<void>> {
    const watch = await this.#request({ kind: "watch", path, mask });
    if (typeof watch !== "number") throw new KernelWorkerError("watch reply is not a subscription");
    this.#watchListeners.set(watch, listener);
    return async () => {
      this.#watchListeners.delete(watch);
      await this.#request({ kind: "unwatch", watch });
    };
  }

  /**
   * A control port for the inbound network service: wrap it in `KernelNetClient` (`net/connection.ts`)
   * to connect to guest listeners. Transfer it to a service worker or another frame as needed;
   * each call makes an independent port. With `only`, the port sees and reaches that guest port alone.
   */
  async netPort(only?: number): Promise<MessagePort> {
    const channel = new MessageChannel();
    await this.#request({ kind: "net", port: channel.port2, ...(only === undefined ? {} : { only }) }, [channel.port2]);
    return channel.port1;
  }

  injectPanic(): void {
    this.#port.postMessage({ kind: "panic" });
  }

  #request(
    command: DistributiveOmit<Exclude<KernelCommand, { kind: "panic" }>, "id">,
    transfer: Transferable[] = []
  ): Promise<unknown> {
    const id = this.#nextId;
    this.#nextId += 1;
    const reply = Promise.withResolvers<unknown>();
    this.#pending.set(id, reply);
    this.#port.postMessage({ ...command, id }, transfer);
    return reply.promise;
  }
}
