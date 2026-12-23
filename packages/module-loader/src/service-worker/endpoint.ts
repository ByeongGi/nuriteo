/**
 * Imported by the app's service worker. Answers `/__vfs/`, `/__vfs-raw/`, `/__node/` and
 * `/__vk_unresolved/` requests by asking the kernel-side helper over a MessagePort, which a
 * window client hands over on request. The worker can be stopped and restarted at any time;
 * a new instance asks for a new port, and because loads are pure, re-sent requests get the
 * same answer. These paths never reach the network.
 */
import { NODE_PREFIX, PRELINK_PREFIX, RAW_PREFIX, UNRESOLVED_PREFIX, VFS_PREFIX } from "../urls.ts";
import { isMessageOfType, parseLoadReply, PORT_GRANT, PORT_REQUEST } from "./protocol.ts";
import type { LoadReply, LoadRequest } from "./protocol.ts";

type WindowClient = { postMessage(message: unknown): void };

/** The parts of `ServiceWorkerGlobalScope` this module uses. */
export type ServiceWorkerScope = {
  readonly location: { readonly origin: string };
  readonly clients: {
    matchAll(options: { includeUncontrolled: boolean; type: "window" }): Promise<readonly WindowClient[]>;
  };
  addEventListener(type: "fetch", listener: (event: FetchEventLike) => void): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
};

export type FetchEventLike = { readonly request: Request; respondWith(response: Promise<Response>): void };

export type EndpointOptions = {
  /** How long to wait for a reply before asking for a new port and retrying once. */
  readonly replyTimeoutMs?: number;
  /** How long to wait for any window client to grant a port. */
  readonly portTimeoutMs?: number;
};

/** Served with every module: the guest pages and workers are cross-origin isolated. */
export const MODULE_HEADERS = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store"
} as const;

/** Every path the module service answers; a process worker's CSP allows scripts from these and nothing else on the origin. */
export const MODULE_PREFIXES = [VFS_PREFIX, RAW_PREFIX, NODE_PREFIX, UNRESOLVED_PREFIX, PRELINK_PREFIX] as const;

export function isModulePath(pathname: string): boolean {
  return MODULE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

class NoHelperError extends Error {}

export type ModuleEndpoint = {
  /** Calls `respondWith` and returns true for a module request; returns false for anything else. */
  handleFetch(event: FetchEventLike): boolean;
  /** The response for a module URL, for a service worker that answers module requests itself. */
  respond(url: URL): Promise<Response>;
  /** Accepts a port grant; returns false for messages that are not one. */
  handleMessage(event: MessageEvent): boolean;
  /** `respondMs` sums the time from fetch event to response per request; requests overlap. */
  readonly stats: { requests: number; portRequests: number; retries: number; respondMs: number };
};

export function createModuleEndpoint(scope: ServiceWorkerScope, options: EndpointOptions = {}): ModuleEndpoint {
  const replyTimeoutMs = options.replyTimeoutMs ?? 10_000;
  const portTimeoutMs = options.portTimeoutMs ?? 10_000;
  const stats = { requests: 0, portRequests: 0, retries: 0, respondMs: 0 };
  const pending = new Map<number, (reply: LoadReply) => void>();
  let port: MessagePort | undefined;
  let waiting: PromiseWithResolvers<MessagePort> | undefined;
  let nextId = 1;

  const adopt = (granted: MessagePort) => {
    port?.close();
    port = granted;
    granted.onmessage = (event) => {
      const reply = parseLoadReply(event.data);
      if (reply === null) return;
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    };
    waiting?.resolve(granted);
    waiting = undefined;
  };

  const acquire = (): Promise<MessagePort> => {
    if (port !== undefined) return Promise.resolve(port);
    if (waiting !== undefined) return waiting.promise;
    const requested = Promise.withResolvers<MessagePort>();
    waiting = requested;
    stats.portRequests += 1;
    void scope.clients.matchAll({ includeUncontrolled: true, type: "window" }).then((clients) => {
      for (const client of clients) client.postMessage({ type: PORT_REQUEST });
    });
    setTimeout(() => {
      if (waiting !== requested) return;
      waiting = undefined;
      requested.reject(new NoHelperError("no window client granted a module port"));
    }, portTimeoutMs);
    return requested.promise;
  };

  const ask = async (request: Omit<LoadRequest, "id" | "kind">): Promise<LoadReply | "timeout"> => {
    const target = await acquire();
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve("timeout");
      }, replyTimeoutMs);
      pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      target.postMessage({ kind: "load", id, ...request } satisfies LoadRequest);
    });
  };

  const respond = async (url: URL): Promise<Response> => {
    const started = performance.now();
    try {
      return await answer(url);
    } finally {
      stats.respondMs += performance.now() - started;
    }
  };

  const answer = async (url: URL): Promise<Response> => {
    stats.requests += 1;
    const request = { pathname: url.pathname, search: url.search };
    try {
      let reply = await ask(request);
      if (reply === "timeout") {
        // The helper behind the port may have gone with its page; a load is pure, so ask again on a fresh port.
        stats.retries += 1;
        port?.close();
        port = undefined;
        reply = await ask(request);
      }
      if (reply === "timeout")
        return new Response("the module helper did not answer", {
          status: 504,
          headers: { ...MODULE_HEADERS, "Content-Type": "text/plain; charset=utf-8" }
        });
      return new Response(reply.body, {
        status: reply.status,
        headers: { ...MODULE_HEADERS, "Content-Type": reply.contentType }
      });
    } catch (error) {
      if (!(error instanceof NoHelperError)) throw error;
      return new Response(error.message, {
        status: 503,
        headers: { ...MODULE_HEADERS, "Content-Type": "text/plain; charset=utf-8" }
      });
    }
  };

  return {
    stats,
    respond,
    handleFetch(event) {
      const url = new URL(event.request.url);
      if (url.origin !== scope.location.origin || !isModulePath(url.pathname)) return false;
      event.respondWith(respond(url));
      return true;
    },
    handleMessage(event) {
      if (!isMessageOfType(event.data, PORT_GRANT)) return false;
      const granted = event.ports[0];
      if (granted !== undefined) adopt(granted);
      return true;
    }
  };
}

/** Wires the endpoint into a service worker that has no fetch or message handling of its own. */
export function installModuleEndpoint(scope: ServiceWorkerScope, options?: EndpointOptions): ModuleEndpoint {
  const endpoint = createModuleEndpoint(scope, options);
  scope.addEventListener("fetch", (event) => endpoint.handleFetch(event));
  scope.addEventListener("message", (event) => endpoint.handleMessage(event));
  return endpoint;
}
