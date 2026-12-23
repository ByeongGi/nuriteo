/**
 * The app page's hold on the shared package cache (package-cache-origin.ts): a hidden iframe on
 * the cache's origin and a control port to it. The app hands each kernel frame a port of its own
 * to the cache (`kernelPort`), on which the cache answers tarball requests only; usage and
 * clearing stay with the app. The cache is a shortcut: when it does not start, kernels install
 * from the registry as before.
 */
import { packageCacheOrigin, PACKAGE_CACHE_PATH } from "#src/runtime/kernel/package-cache-origin.ts";

export const CACHE_PROTOCOL_VERSION = 1;
/** Cache frame to its parent, once it listens. */
export const CACHE_READY = "vk-package-cache-ready";
/** App to the cache frame, with the control port. */
export const CACHE_CONNECT = "vk-package-cache-connect";

/** App to cache over the control port. `attach` transfers a kernel's port with it. */
export type CacheControlRequest =
  | { readonly op: "attach" }
  | { readonly op: "usage"; readonly id: number }
  | { readonly op: "clear"; readonly id: number };
export type CacheUsage = { readonly entries: number; readonly bytes: number };
export type CacheControlReply =
  | { readonly id: number; readonly ok: true; readonly usage: CacheUsage }
  | { readonly id: number; readonly ok: false; readonly message: string };

const READY_TIMEOUT_MS = 10_000;
/** After the document loaded, its script says it is ready within this; a host that answered 404 never does. */
const AFTER_LOAD_MS = 2_000;
const REPLY_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function isCacheReady(value: unknown): boolean {
  return isRecord(value) && value["kind"] === CACHE_READY && value["version"] === CACHE_PROTOCOL_VERSION;
}

export function isCacheConnect(value: unknown): boolean {
  return isRecord(value) && value["kind"] === CACHE_CONNECT && value["version"] === CACHE_PROTOCOL_VERSION;
}

export function parseControlRequest(value: unknown): CacheControlRequest | undefined {
  if (!isRecord(value)) return undefined;
  if (value["op"] === "attach") return { op: "attach" };
  if ((value["op"] === "usage" || value["op"] === "clear") && count(value["id"]))
    return { op: value["op"], id: value["id"] };
  return undefined;
}

export function parseControlReply(value: unknown): CacheControlReply | undefined {
  if (!isRecord(value) || !count(value["id"])) return undefined;
  const usage = value["usage"];
  if (value["ok"] === true && isRecord(usage) && count(usage["entries"]) && count(usage["bytes"]))
    return { id: value["id"], ok: true, usage: { entries: usage["entries"], bytes: usage["bytes"] } };
  if (value["ok"] === false) return { id: value["id"], ok: false, message: String(value["message"]).slice(0, 500) };
  return undefined;
}

export class PackageCacheFrame {
  readonly #frame: HTMLIFrameElement;
  readonly #control: MessagePort;
  readonly #pending = new Map<number, (reply: CacheControlReply | undefined) => void>();
  #next = 1;
  #closed = false;

  private constructor(frame: HTMLIFrameElement, control: MessagePort) {
    this.#frame = frame;
    this.#control = control;
    control.addEventListener("message", (message: MessageEvent<unknown>) => {
      const reply = parseControlReply(message.data);
      if (reply === undefined) return;
      this.#pending.get(reply.id)?.(reply);
      this.#pending.delete(reply.id);
    });
    control.start();
  }

  /** Opens the cache next to a project's runtime origin; rejects when it does not start in time. */
  static async open(runtimeOrigin: string, container: HTMLElement = document.body): Promise<PackageCacheFrame> {
    const origin = packageCacheOrigin(runtimeOrigin);
    const frame = document.createElement("iframe");
    const src = new URL(PACKAGE_CACHE_PATH, origin);
    src.searchParams.set("app", location.origin);
    frame.src = src.href;
    frame.title = "공유 패키지 캐시";
    frame.hidden = true;
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.setAttribute("referrerpolicy", "no-referrer");
    const ready = new Promise<void>((resolve, reject) => {
      let timer = setTimeout(() => fail(), READY_TIMEOUT_MS);
      const fail = (): void => {
        removeEventListener("message", listen);
        reject(new Error("the package cache frame did not start"));
      };
      const listen = (event: MessageEvent): void => {
        if (event.source !== frame.contentWindow || event.origin !== origin || !isCacheReady(event.data)) return;
        clearTimeout(timer);
        removeEventListener("message", listen);
        resolve();
      };
      addEventListener("message", listen);
      frame.addEventListener(
        "load",
        () => {
          clearTimeout(timer);
          timer = setTimeout(() => fail(), AFTER_LOAD_MS);
        },
        { once: true }
      );
    });
    container.append(frame);
    try {
      await ready;
    } catch (error) {
      frame.remove();
      throw error;
    }
    const channel = new MessageChannel();
    frame.contentWindow?.postMessage({ kind: CACHE_CONNECT, version: CACHE_PROTOCOL_VERSION }, origin, [channel.port2]);
    return new PackageCacheFrame(frame, channel.port1);
  }

  /** A new port to the cache for one kernel: it may ask for tarballs, nothing else. */
  kernelPort(): MessagePort {
    const channel = new MessageChannel();
    this.#control.postMessage({ op: "attach" } satisfies CacheControlRequest, [channel.port2]);
    return channel.port1;
  }

  usage(): Promise<CacheUsage> {
    return this.#call("usage");
  }

  /** Empties the cache for every project in this browser; resolves to what it held. */
  clear(): Promise<CacheUsage> {
    return this.#call("clear");
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const resolve of this.#pending.values()) resolve(undefined);
    this.#pending.clear();
    this.#control.close();
    this.#frame.remove();
  }

  async #call(op: "usage" | "clear"): Promise<CacheUsage> {
    if (this.#closed) throw new Error("the package cache is closed");
    const id = this.#next++;
    const reply = await new Promise<CacheControlReply | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve(undefined);
      }, REPLY_TIMEOUT_MS);
      this.#pending.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.#control.postMessage({ op, id } satisfies CacheControlRequest);
    });
    if (reply === undefined) throw new Error("the package cache did not answer");
    if (!reply.ok) throw new Error(reply.message);
    return reply.usage;
  }
}
