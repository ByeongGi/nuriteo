/**
 * The preview service worker without a browser: a fake scope drives its fetch and message
 * handlers. A preview document grants the worker a kernel port and reloads at once, so the
 * reload's fetch can ask for a port while that grant is still on its way, and the document then
 * answers the ask with a second grant. Neither may cost the fetch its answer: a rejected
 * `respondWith` leaves the frame on Chrome's error page and a reply that never comes leaves it
 * loading, and nothing reloads either.
 */
import assert from "node:assert/strict";

import { NET_GRANT, NET_REQUEST } from "../../src/preview/protocol.ts";
import type { CookieStorage } from "../../src/preview/cookie-jar.ts";
import { servePreview } from "../../src/preview/service-worker.ts";
import type { PreviewWorkerScope } from "../../src/preview/service-worker.ts";
import { check } from "../../../module-loader/test/report.ts";

type FetchEvent = {
  readonly request: Request;
  respondWith(response: Promise<Response>): void;
  waitUntil(promise: Promise<unknown>): void;
};
type Client = { postMessage(message: unknown): void };

function fakeScope(matchAll: () => Promise<readonly Client[]>, cookieStorage?: CookieStorage) {
  const listeners = new Map<string, (event: never) => void>();
  const scope: PreviewWorkerScope = {
    location: { href: "http://p4610.preview.localhost:8080/__vk_preview/sw.js" },
    clients: { matchAll, claim: async () => undefined },
    skipWaiting: async () => undefined,
    addEventListener: (type: string, listener: (event: never) => void) => void listeners.set(type, listener)
  };
  servePreview(scope, {
    clientScript: "/__vk_preview/client.js",
    portWaitMs: 200,
    ...(cookieStorage === undefined ? {} : { cookieStorage })
  });
  const fetch = (url: string): Promise<Response> => {
    let responded: Promise<Response> | undefined;
    const event: FetchEvent = {
      request: new Request(url),
      respondWith: (response) => void (responded = response),
      waitUntil: () => undefined
    };
    (listeners.get("fetch") as (event: FetchEvent) => void)(event);
    assert.ok(responded !== undefined, "the worker answers a preview fetch");
    return responded;
  };
  const grant = (port: MessagePort): void =>
    (listeners.get("message") as (event: { data: unknown; ports: readonly MessagePort[] }) => void)({
      data: { kind: NET_GRANT },
      ports: [port]
    });
  return { fetch, grant };
}

/** A kernel net control port as the worker gets it, and the kernel's end, which records what arrives. */
function kernelPort() {
  const { port1: granted, port2: kernel } = new MessageChannel();
  const requests: { kind: string; id: number }[] = [];
  const arrived = new Promise<{ kind: string; id: number }>((resolve) =>
    kernel.addEventListener("message", (event) => {
      requests.push(event.data as { kind: string; id: number });
      resolve(event.data as { kind: string; id: number });
    })
  );
  kernel.start();
  return { granted, kernel, requests, arrived };
}

const settle = (response: Promise<Response>): Promise<string> =>
  Promise.race([
    response.then(
      async (answer) =>
        answer.status === 502 && (await answer.clone().text()).includes("lost its connection")
          ? `answered 502 (${await answer.text()})`
          : `answered ${answer.status}`,
      (error: unknown) => `rejected: ${String(error)}`
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve("no answer in 2 s"), 2000))
  ]);

{
  // The grant lands while the worker lists its clients, which it does to ask them for a port.
  const first = kernelPort();
  const asked: unknown[] = [];
  let duringMatchAll = (): void => undefined;
  const sw = fakeScope(async () => {
    duringMatchAll();
    return [{ postMessage: (data: unknown) => asked.push(data) }];
  });
  duringMatchAll = () => sw.grant(first.granted);
  const fetched = sw.fetch("http://p4610.preview.localhost:8080/");
  const request = await first.arrived;
  assert.equal(
    request.kind,
    "connect",
    "a grant that lands during clients.matchAll serves the fetch that asked for it"
  );
  assert.deepEqual(asked, [{ kind: NET_REQUEST }]);

  // The document answers the ask with a second port before the kernel answers the connect.
  const second = kernelPort();
  sw.grant(second.granted);
  await new Promise((resolve) => setTimeout(resolve, 20));
  first.kernel.postMessage({ kind: "refused", id: request.id, errno: 111 });
  assert.equal(
    await settle(fetched),
    "answered 502",
    "the connect in flight on the first port still hears its reply after a second grant"
  );
  assert.deepEqual(second.requests, [], "nothing went on the second port");

  // Later fetches use the newest port.
  const next = sw.fetch("http://p4610.preview.localhost:8080/next");
  const nextRequest = await second.arrived;
  assert.equal(nextRequest.kind, "connect");
  second.kernel.postMessage({ kind: "refused", id: nextRequest.id, errno: 111 });
  assert.equal(await settle(next), "answered 502");
  for (const port of [first.granted, first.kernel, second.granted, second.kernel]) port.close();
}
check(
  "preview service worker: a port granted while it lists its clients, then a second grant, still answer the fetch that waited"
);

{
  // The second grant lands after the fetch has its port but before it connects: on a fresh
  // preview origin the fetch first waits for the cookie jar to load from IndexedDB.
  const first = kernelPort();
  const second = kernelPort();
  const loaded = Promise.withResolvers<void>();
  const storage: CookieStorage = {
    load: async () => (await loaded.promise, []),
    put: async () => undefined,
    remove: async () => undefined
  };
  let duringMatchAll = (): void => undefined;
  const sw = fakeScope(async () => {
    duringMatchAll();
    return [{ postMessage: () => undefined }];
  }, storage);
  duringMatchAll = () => sw.grant(first.granted);
  const fetched = sw.fetch("http://p4610.preview.localhost:8080/");
  await new Promise((resolve) => setTimeout(resolve, 20));
  sw.grant(second.granted);
  await new Promise((resolve) => setTimeout(resolve, 20));
  loaded.resolve();
  const request = await Promise.race([
    first.arrived,
    second.arrived,
    settle(fetched).then((outcome) => assert.fail(`the fetch connected nowhere: ${outcome}`))
  ]);
  assert.equal(request.kind, "connect");
  assert.deepEqual(first.requests, [], "nothing went on the replaced port");
  second.kernel.postMessage({ kind: "refused", id: request.id, errno: 111 });
  assert.equal(
    await settle(fetched),
    "answered 502",
    "a fetch that got its port before a second grant connects on the newest one"
  );
  for (const port of [first.granted, first.kernel, second.granted, second.kernel]) port.close();
}
check(
  "preview service worker: a second grant between a fetch's port and its connect does not leave the fetch on the closed port"
);
