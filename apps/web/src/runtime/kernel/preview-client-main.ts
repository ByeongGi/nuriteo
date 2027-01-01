/**
 * Runs first in every kernel preview document: the preview client (WebSocket shim, kernel port
 * supply), plus the Studio pane's controls the shipped preview has. It answers reload and navigate
 * from the app, saying at once that it will (the pane moves the frame itself when a document has no
 * client to say so), and reports where the page is. Bundled to public/__vk_preview/client.js.
 */
import "@nuriteo/browser-host/preview/client";

import { ARRIVAL_PATH } from "#src/runtime/kernel/preview-arrival.ts";

const app = new URL(import.meta.url).searchParams.get("app");
const parent = window.parent !== window ? window.parent : null;

if (app !== null && parent !== null) {
  // `waiting`: the preview's own page, up until the guest answers this address. `replace`: the page changed its address in place.
  const waiting = document.querySelector("script[data-vk-preview]") !== null;
  const currentPath = (): string => `${location.pathname}${location.search}${location.hash}`;
  const report = (replace = false): void =>
    parent.postMessage(
      {
        type: "nuriteo-preview:location",
        version: 1,
        path: currentPath(),
        replace,
        waiting
      },
      app
    );
  addEventListener("message", (event: MessageEvent) => {
    if (event.source !== parent || event.origin !== app || typeof event.data !== "object" || event.data === null)
      return;
    const message = event.data as { type?: unknown; version?: unknown; path?: unknown };
    if (message.version !== 1) return;
    const accept = (): void => parent.postMessage({ type: "nuriteo-preview:accepted", version: 1 }, app);
    if (message.type === "nuriteo-preview:reload") {
      accept();
      location.reload();
    } else if (
      message.type === "nuriteo-preview:navigate" &&
      typeof message.path === "string" &&
      message.path.startsWith("/") &&
      !message.path.startsWith("//")
    ) {
      accept();
      location.assign(message.path);
    }
  });
  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method].bind(history);
    history[method] = (...args: Parameters<History["pushState"]>) => {
      original(...args);
      report(method === "replaceState");
    };
  }
  addEventListener("popstate", () => report());
  addEventListener("hashchange", () => report());
  // The prelude reported the address the page started with; what its scripts made of it since takes that one's place.
  const arrival: unknown = Reflect.get(window, ARRIVAL_PATH);
  if (arrival === undefined) report();
  else if (arrival !== currentPath()) report(true);
}
