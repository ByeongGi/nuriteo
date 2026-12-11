/**
 * Runs first in every kernel preview document: the preview client (WebSocket shim, kernel port
 * supply), plus the Studio pane's controls the shipped preview has. It answers reload and navigate
 * from the app and reports where the page is. Bundled to public/__vk_preview/client.js.
 */
import "@nuriteo/browser-host/preview/client";

const app = new URL(import.meta.url).searchParams.get("app");
const parent = window.parent !== window ? window.parent : null;

if (app !== null && parent !== null) {
  const report = (): void => parent.postMessage({ type: "nuriteo-preview:location", version: 1, path: `${location.pathname}${location.search}${location.hash}` }, app);
  addEventListener("message", (event: MessageEvent) => {
    if (event.source !== parent || event.origin !== app || typeof event.data !== "object" || event.data === null) return;
    const message = event.data as { type?: unknown; version?: unknown; path?: unknown };
    if (message.version !== 1) return;
    if (message.type === "nuriteo-preview:reload") location.reload();
    else if (message.type === "nuriteo-preview:navigate" && typeof message.path === "string" && message.path.startsWith("/") && !message.path.startsWith("//")) location.assign(message.path);
  });
  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method].bind(history);
    history[method] = (...args: Parameters<History["pushState"]>) => {
      original(...args);
      report();
    };
  }
  addEventListener("popstate", report);
  addEventListener("hashchange", report);
  report();
}
