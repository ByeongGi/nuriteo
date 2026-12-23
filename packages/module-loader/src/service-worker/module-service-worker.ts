/**
 * A service worker that does nothing but answer module requests, for an app that registers it at
 * the process worker's own scope (helper/service.ts) beside whatever service worker its pages use.
 */
import { installModuleEndpoint } from "./endpoint.ts";
import type { ServiceWorkerScope } from "./endpoint.ts";

type Lifecycle = {
  skipWaiting(): Promise<void>;
  readonly clients: { claim(): Promise<void> };
  addEventListener(
    type: "install" | "activate",
    listener: (event: { waitUntil(promise: Promise<unknown>): void }) => void
  ): void;
};

const scope = self as unknown as ServiceWorkerScope & Lifecycle;
installModuleEndpoint(scope);
scope.addEventListener("install", (event) => event.waitUntil(scope.skipWaiting()));
scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));
