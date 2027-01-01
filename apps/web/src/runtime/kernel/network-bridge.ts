/**
 * The app page's part of the network gateway (docs/design/network.md): it carries the kernel's
 * frames, unread, between a port the kernel holds and a WebSocket to Core. The kernel runs on
 * another origin that has no session; the page's cookie stays here, and Core decides what is reached.
 *
 * The socket opens with the kernel's first frame, so a project that uses no network holds none.
 */
import { GATEWAY_DOWN, MAX_FRAME } from "@nuriteo/browser-host/gateway-wire";

/** Frames kept while the socket opens; a kernel that sends more meanwhile is told there is no way out. */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;
const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 30_000;

/** The gateway's address on the application origin; the web server forwards it to Core. */
export function networkGatewayUrl(
  location: Pick<Location, "host" | "protocol">,
  project: { readonly id: string; readonly ownerId: string; readonly ownerType: "organization" | "user" }
): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const ownerSegment = project.ownerType === "organization" ? "organizations" : "users";
  return `${scheme}//${location.host}/api/v1/workspaces/${ownerSegment}/${encodeURIComponent(project.ownerId)}/projects/${encodeURIComponent(project.id)}/network`;
}

export class NetworkBridge {
  /** The kernel's end, to transfer with its boot. */
  readonly kernelPort: MessagePort;
  readonly #port: MessagePort;
  readonly #connect: () => WebSocket;
  #socket: WebSocket | undefined;
  #waiting: ArrayBuffer[] = [];
  #waitingBytes = 0;
  #retryMs = FIRST_RETRY_MS;
  #notBefore = 0;
  #closed = false;

  constructor(connect: () => WebSocket) {
    const { port1, port2 } = new MessageChannel();
    this.#port = port1;
    this.kernelPort = port2;
    this.#connect = connect;
    port1.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      // The other end may be a guest that escaped its kernel: only frames go on, and Core parses them.
      if (data instanceof ArrayBuffer && data.byteLength <= MAX_FRAME) this.#send(data);
    });
    port1.start();
  }

  close(): void {
    this.#closed = true;
    this.#port.close();
    this.#socket?.close();
  }

  #send(frame: ArrayBuffer): void {
    if (this.#socket?.readyState === WebSocket.OPEN) return this.#socket.send(frame);
    if (this.#socket === undefined) {
      if (performance.now() < this.#notBefore) return this.#port.postMessage(GATEWAY_DOWN);
      this.#socket = this.#open();
    }
    this.#waiting.push(frame);
    this.#waitingBytes += frame.byteLength;
    if (this.#waitingBytes > MAX_WAITING_BYTES) this.#socket.close();
  }

  #open(): WebSocket {
    const socket = this.#connect();
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      this.#retryMs = FIRST_RETRY_MS;
      for (const frame of this.#waiting.splice(0)) socket.send(frame);
      this.#waitingBytes = 0;
    });
    socket.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (data instanceof ArrayBuffer && !this.#closed) this.#port.postMessage(data, [data]);
    });
    // An error is always followed by a close, and says nothing more.
    socket.addEventListener("close", () => {
      this.#socket = undefined;
      this.#waiting = [];
      this.#waitingBytes = 0;
      this.#notBefore = performance.now() + this.#retryMs;
      this.#retryMs = Math.min(this.#retryMs * 2, LAST_RETRY_MS);
      if (!this.#closed) this.#port.postMessage(GATEWAY_DOWN);
    });
    return socket;
  }
}
