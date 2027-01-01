/** The page's end of the network gateway: when it connects, what it passes on, and how it fails. */
import assert from "node:assert/strict";

import { GATEWAY_DOWN, MAX_FRAME } from "@nuriteo/browser-host/gateway-wire";

import { realtimeProxyDecision } from "../../src/lib/api/realtime-proxy.ts";
import { NetworkBridge, networkGatewayUrl } from "../../src/runtime/kernel/network-bridge.ts";

const project = {
  id: "0198c0de-0000-7000-8000-000000000001",
  ownerId: "0198c0de-0000-7000-8000-000000000002",
  ownerType: "user"
} as const;
const url = networkGatewayUrl({ host: "nuriteo.example", protocol: "https:" }, project);
assert.equal(url, `wss://nuriteo.example/api/v1/workspaces/users/${project.ownerId}/projects/${project.id}/network`);
assert.equal(realtimeProxyDecision(new URL(url).pathname, "websocket", "http://core:8080")?.kind, "rewrite");
assert.deepEqual(realtimeProxyDecision(new URL(url).pathname, null, "http://core:8080"), {
  kind: "refuse",
  status: 426
});

class Socket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  binaryType = "blob";
  readonly sent: ArrayBuffer[] = [];
  send(frame: ArrayBuffer): void {
    assert.equal(this.readyState, WebSocket.OPEN);
    this.sent.push(frame);
  }
  opens(): void {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
}

const sockets: Socket[] = [];
const bridge = new NetworkBridge(() => {
  const socket = new Socket();
  sockets.push(socket);
  return socket as unknown as WebSocket;
});
const kernel = bridge.kernelPort;
const heard: unknown[] = [];
kernel.addEventListener("message", ({ data }) => heard.push(data));
kernel.start();
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
const frame = (byte: number): ArrayBuffer => new Uint8Array([byte]).buffer;

await settle();
assert.equal(sockets.length, 0, "no socket before the kernel uses the network");
kernel.postMessage(frame(1));
kernel.postMessage("not a frame");
kernel.postMessage(new ArrayBuffer(MAX_FRAME + 1));
kernel.postMessage(frame(2));
await settle();
assert.equal(sockets.length, 1);
const [first] = sockets;
assert.ok(first);
first.opens();
kernel.postMessage(frame(3));
await settle();
assert.deepEqual(
  first.sent.map((sent) => [...new Uint8Array(sent)]),
  [[1], [2], [3]],
  "frames that waited go first, and only frames go"
);
first.dispatchEvent(new MessageEvent("message", { data: frame(9) }));
await settle();
assert.deepEqual(
  heard.splice(0).map((data) => [...new Uint8Array(data as ArrayBuffer)]),
  [[9]]
);

first.close();
await settle();
assert.deepEqual(heard.splice(0), [GATEWAY_DOWN]);
kernel.postMessage(frame(4));
await settle();
assert.deepEqual(heard.splice(0), [GATEWAY_DOWN], "right after a failure it does not try again");
assert.equal(sockets.length, 1);
await new Promise((resolve) => setTimeout(resolve, 1000));
kernel.postMessage(frame(5));
await settle();
assert.equal(sockets.length, 2);
sockets[1]?.opens();
assert.equal(sockets[1]?.sent.length, 1);

bridge.close();
assert.equal(sockets[1]?.readyState, WebSocket.CLOSED);
kernel.close();
console.log(
  "  ok the page's network bridge: connects when used, passes frames on, tells of a lost way and tries again"
);
