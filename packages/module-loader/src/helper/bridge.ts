/**
 * Page side of the service worker connection: hands a fresh port to the helper to any service
 * worker that asks, which a restarted worker does on its first module request. The helper may
 * run on this page (`servePort`) or in its own worker (helper/service.ts).
 */
import { isMessageOfType, parseLoadRequest, PORT_GRANT, PORT_REQUEST } from "../service-worker/protocol.ts";
import type { LoadReply } from "../service-worker/protocol.ts";
import type { ModuleHost } from "./module-host.ts";

/** Answers load requests arriving on `port` until it closes. */
export function servePort(host: ModuleHost, port: MessagePort): void {
  port.onmessage = (event) => {
    const request = parseLoadRequest(event.data);
    if (request === null) return;
    void host.load(request).then((response) => {
      const reply: LoadReply = { kind: "loaded", id: request.id, ...response };
      port.postMessage(reply, [response.body.buffer]);
    });
  };
}

type ServiceWorkerTarget = {
  readonly scriptURL?: string;
  postMessage(message: unknown, transfer: Transferable[]): void;
};

/** Takes one end of a new channel and answers load requests on it. */
export type PortServer = (port: MessagePort) => void;

function grant(serve: PortServer, target: ServiceWorkerTarget): void {
  const channel = new MessageChannel();
  serve(channel.port1);
  target.postMessage({ type: PORT_GRANT }, [channel.port2]);
}

function isServiceWorkerTarget(value: unknown): value is ServiceWorkerTarget {
  return (
    typeof value === "object" && value !== null && "postMessage" in value && typeof value.postMessage === "function"
  );
}

/**
 * Grants a port whenever a service worker asks, and once up front to the current controller.
 * With `scriptURL`, only that service worker gets one: every same-origin service worker asks every
 * window, and a page must not serve its kernel's files to another page's guests. Returns a
 * function that stops listening.
 */
export function connectServiceWorker(
  serve: PortServer,
  container: ServiceWorkerContainer,
  scriptURL?: string
): () => void {
  const ours = (target: ServiceWorkerTarget): boolean => scriptURL === undefined || target.scriptURL === scriptURL;
  const listener = (event: MessageEvent) => {
    if (isMessageOfType(event.data, PORT_REQUEST) && isServiceWorkerTarget(event.source) && ours(event.source))
      grant(serve, event.source);
  };
  container.addEventListener("message", listener);
  if (container.controller !== null && ours(container.controller)) grant(serve, container.controller);
  return () => container.removeEventListener("message", listener);
}
