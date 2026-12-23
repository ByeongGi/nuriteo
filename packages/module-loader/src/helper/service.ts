/**
 * Starts the module service for a page: registers the app's service worker, starts the helper
 * worker on a kernel channel of its own, and grants the service worker a port to it whenever
 * the service worker asks, which a restarted one does on its first request. Guest process
 * workers created after this resolves are controlled by the service worker.
 */
import type { ChannelEndpoint } from "../../../protocol/src/kernel-channel/index.ts";
import type { FsChange } from "../resolver/resolver.ts";
import { connectServiceWorker } from "./bridge.ts";
import { HELPER_WAITING } from "./service-protocol.ts";
import type { HelperCommand } from "./service-protocol.ts";

export type ModuleServiceOptions = {
  /** A kernel channel for the helper: its own process, so its calls never queue behind a guest's. */
  readonly endpoint: ChannelEndpoint;
  /** The app's service worker; it must call `installModuleEndpoint` (service-worker/endpoint.ts). */
  readonly serviceWorkerUrl: string;
  readonly helperWorkerUrl: string;
  /**
   * Defaults to "/", which must then control the page. A narrower scope, such as the process
   * worker's own URL, controls only the guest workers whose script URL it prefixes, and leaves the
   * page's own service worker alone.
   */
  readonly scope?: string;
  readonly container?: ServiceWorkerContainer;
};

export type ModuleService = {
  /** Tells the helper a guest changed the filesystem (the resolver caches until told). */
  invalidate(change: FsChange): void;
  stats(): Promise<unknown>;
  stop(): void;
};

function controlled(container: ServiceWorkerContainer): Promise<void> {
  if (container.controller !== null) return Promise.resolve();
  return new Promise((resolve) => container.addEventListener("controllerchange", () => resolve(), { once: true }));
}

/** Resolves once the registration has an activated worker: workers created after that in its scope are controlled. */
function activated(registration: ServiceWorkerRegistration): Promise<void> {
  if (registration.active?.state === "activated") return Promise.resolve();
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (worker === null) return Promise.reject(new Error("the module service worker registration has no worker"));
  return new Promise((resolve, reject) => {
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated") resolve();
      else if (worker.state === "redundant") reject(new Error("the module service worker failed to install"));
    });
  });
}

/**
 * Registers a service worker at a scope narrower than the page and resolves once it is active, so
 * every worker started in that scope from then on is controlled. A worker already loading when the
 * service worker activates can miss its `clients.claim()` and would send module requests to the
 * network, so a host that keeps workers loaded ahead of demand calls this before it starts any.
 */
export async function activateModuleServiceWorker(options: {
  readonly serviceWorkerUrl: string;
  readonly scope: string;
  readonly container?: ServiceWorkerContainer;
}): Promise<void> {
  const container = options.container ?? navigator.serviceWorker;
  await activated(await container.register(options.serviceWorkerUrl, { type: "module", scope: options.scope }));
}

export async function startModuleService(options: ModuleServiceOptions): Promise<ModuleService> {
  const container = options.container ?? navigator.serviceWorker;
  const worker = new Worker(options.helperWorkerUrl, { type: "module" });
  const post = (command: HelperCommand, transfer: Transferable[] = []): void => worker.postMessage(command, transfer);
  await new Promise<void>((resolve, reject) => {
    worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (typeof event.data === "object" && event.data !== null && Reflect.get(event.data, "kind") === HELPER_WAITING)
        resolve();
    });
    worker.addEventListener(
      "error",
      (event) => reject(new Error(`module helper worker failed to start: ${event.message}`)),
      { once: true }
    );
  });
  post({ kind: "init", endpoint: options.endpoint });
  const scriptURL = new URL(options.serviceWorkerUrl, location.href).href;
  const disconnect = connectServiceWorker(
    (port) => post({ kind: "port" }, [port]),
    container,
    options.scope === undefined ? undefined : scriptURL
  );
  if (options.scope === undefined) {
    await container.register(options.serviceWorkerUrl, { type: "module", scope: "/" });
    await container.ready;
    await controlled(container);
  } else {
    await activateModuleServiceWorker({ serviceWorkerUrl: options.serviceWorkerUrl, scope: options.scope, container });
  }
  return {
    invalidate: (change) => post({ kind: "invalidate", change }),
    stats() {
      const channel = new MessageChannel();
      const reply = new Promise<unknown>((resolve) => {
        channel.port1.onmessage = (event) => resolve(event.data);
      });
      post({ kind: "stats" }, [channel.port2]);
      return reply;
    },
    stop() {
      disconnect();
      worker.terminate();
    }
  };
}
