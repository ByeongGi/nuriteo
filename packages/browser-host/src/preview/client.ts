import { KernelNetClient } from "../net/connection.ts";
import { installWebSocketShim } from "../net/guest-websocket.ts";
import { isRequest, NET_GRANT, NET_REQUEST, previewPortOf } from "./protocol.ts";

/**
 * Runs first in every preview document. It routes the page's WebSockets aimed at guest ports
 * through the kernel, and supplies the preview service worker with kernel ports, which only the
 * app (this document's `top`, or its `opener`) can mint.
 *
 * Its `<script data-vk-preview>` tag picks a mode: none for a guest's own page; `bootstrap`
 * registers the service worker on a fresh preview origin; `connect` hands the worker a port and
 * reloads; `wait-port` reloads once a server listens on `data-port`.
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ownPort = previewPortOf(new URL(location.href));

function app(): Window {
  const parent = window.top !== window ? window.top : window.opener;
  if (parent === null) throw new Error("a preview runs inside the app, which supplies its kernel ports");
  return parent as Window;
}

/** A fresh kernel net control port from the app. */
function requestNetPort(): Promise<MessagePort> {
  const channel = new MessageChannel();
  const granted = new Promise<MessagePort>((resolve) => {
    channel.port1.onmessage = (event) => {
      const port = event.ports[0];
      if (port !== undefined) resolve(port);
      channel.port1.close();
    };
  });
  app().postMessage({ kind: NET_REQUEST }, "*", [channel.port2]);
  return granted;
}

let net: Promise<KernelNetClient> | undefined;
function kernelNet(): Promise<KernelNetClient> {
  net ??= requestNetPort().then((port) => new KernelNetClient(port));
  return net;
}

async function grantWorker(worker: ServiceWorker | MessageEventSource | null): Promise<void> {
  if (worker === null || !("postMessage" in worker)) return;
  const port = await requestNetPort();
  (worker as ServiceWorker).postMessage({ kind: NET_GRANT }, [port]);
}

function controlled(): Promise<ServiceWorker> {
  const container = navigator.serviceWorker;
  if (container.controller !== null) return Promise.resolve(container.controller);
  return new Promise((resolve) => container.addEventListener("controllerchange", () => container.controller !== null && resolve(container.controller), { once: true }));
}

const shim = installWebSocketShim(window as unknown as { WebSocket: typeof WebSocket; location: { href: string } }, {
  portOf: (url) => (url.host === location.host ? ownPort : LOOPBACK.has(url.hostname) && url.port !== "" ? Number(url.port) : undefined),
  connect: async (port) => (await kernelNet()).connect(port)
});

addEventListener("pagehide", () => shim.goingAway());

navigator.serviceWorker?.addEventListener("message", (event) => {
  if (isRequest(event.data)) void grantWorker(event.source);
});

const tag = document.querySelector<HTMLScriptElement>("script[data-vk-preview]");
const mode = tag?.dataset["vkPreview"];
const status = (text: string): void => {
  const element = document.getElementById("vk-preview-status");
  if (element !== null) element.textContent = text;
};

if (mode === "bootstrap") {
  await navigator.serviceWorker.register(tag?.dataset["sw"] ?? "/__vk_preview/sw.js", { type: "module", scope: "/", updateViaCache: "none" });
  await grantWorker(await controlled());
  location.reload();
} else if (mode === "connect") {
  await grantWorker(await controlled());
  location.reload();
} else if (mode === "wait-port") {
  const port = Number(tag?.dataset["port"]);
  const client = await kernelNet();
  const listening = (await client.listeners()).some((event) => event.addr.family !== "unix" && event.addr.port === port);
  // Already listening means the last attempt met a listener that closed before answering; retry shortly.
  if (listening) setTimeout(() => location.reload(), 250);
  client.onPortEvent((event) => {
    if (event.listening && event.addr.family !== "unix" && event.addr.port === port) {
      status(`A server started on port ${port}; loading it…`);
      location.reload();
    }
  });
}
