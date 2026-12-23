/**
 * The shared package cache's document (package-cache-origin.ts): it holds registry tarballs in its
 * origin's IndexedDB for every project's kernel and is the only code on its origin. It answers the
 * app page that embeds it over one control port, and each kernel over a port the app attached.
 * Bundled to kernel-runtime/<revision>/package-cache.js by tooling/build-kernel-runtime-assets.ts.
 */
import { IndexedDbTarballStore, MemoryTarballStore, PackageCacheService } from "@nuriteo/browser-host/package-cache";
import type { TarballStore } from "@nuriteo/browser-host/package-cache";

import {
  CACHE_PROTOCOL_VERSION,
  CACHE_READY,
  isCacheConnect,
  parseControlRequest
} from "#src/runtime/kernel/package-cache-frame.ts";
import type { CacheControlReply } from "#src/runtime/kernel/package-cache-frame.ts";

/** The app's origin, as the URL names it and the browser's ancestor list confirms (the CSP admits only it). */
function appOrigin(): string | undefined {
  if (window.parent === window) return undefined;
  const named = new URL(location.href).searchParams.get("app");
  if (named === null || !URL.canParse(named) || new URL(named).origin !== named) return undefined;
  const ancestors = location.ancestorOrigins;
  if (ancestors !== undefined && (ancestors.length !== 1 || ancestors[0] !== named)) return undefined;
  return named;
}

async function openStore(): Promise<TarballStore> {
  try {
    return await IndexedDbTarballStore.open();
  } catch {
    // A profile without IndexedDB (some private modes) still shares within this page's life.
    return new MemoryTarballStore();
  }
}

function control(port: MessagePort, service: PackageCacheService): void {
  port.addEventListener("message", (message: MessageEvent<unknown>) => {
    const request = parseControlRequest(message.data);
    if (request === undefined) return;
    if (request.op === "attach") {
      const kernel = message.ports[0];
      if (kernel !== undefined) service.serve(kernel);
      return;
    }
    void (request.op === "clear" ? service.clear() : service.usage()).then(
      (usage) => port.postMessage({ id: request.id, ok: true, usage } satisfies CacheControlReply),
      (error: unknown) =>
        port.postMessage({ id: request.id, ok: false, message: String(error) } satisfies CacheControlReply)
    );
  });
  port.start();
}

const app = appOrigin();
if (app !== undefined) {
  const service = openStore().then((store) => new PackageCacheService({ store }));
  let connected = false;
  addEventListener("message", (event: MessageEvent) => {
    const port = event.ports[0];
    if (
      connected ||
      event.source !== window.parent ||
      event.origin !== app ||
      !isCacheConnect(event.data) ||
      port === undefined
    )
      return;
    connected = true;
    void service.then((ready) => control(port, ready));
  });
  window.parent.postMessage({ kind: CACHE_READY, version: CACHE_PROTOCOL_VERSION }, app);
}
