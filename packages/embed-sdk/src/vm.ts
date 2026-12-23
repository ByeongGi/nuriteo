import { EmbedProtocolError, SUPPORTED_EMBED_PROTOCOL_VERSIONS, createRequest, parseEmbedReply } from "./protocol.ts";
import type {
  EmbedHandshakeResult,
  EmbedMethod,
  EmbedParams,
  EmbedResult,
  EmbedView,
  FsDiff,
  FsSnapshot
} from "./protocol.ts";
import { nuriteoOrigin } from "./sources.ts";

export interface ConnectOptions {
  /** The Nuriteo instance the iframe shows, such as "https://nuriteo.example.com". */
  readonly origin: string;
  /** How long to wait for the embedded Studio to answer the handshake. Default 20 seconds. */
  readonly connectTimeoutMs?: number;
  /** How long one call may take. Default 30 seconds. */
  readonly requestTimeoutMs?: number;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

const HANDSHAKE_INTERVAL_MS = 250;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** A handle on one embedded Studio. */
export class NuriteoVM {
  readonly editor = {
    /** Opens one or more files as tabs and shows the first. */
    openFile: (path: string | readonly string[]): Promise<void> =>
      this.call("editor.openFile", { path }).then(() => undefined)
  };

  readonly preview = {
    /** The preview's current URL, or null while nothing runs. */
    getUrl: (): Promise<string | null> => this.call("preview.getUrl", {})
  };

  #handshake: EmbedHandshakeResult | undefined;
  readonly #channel: MessageChannelLike;

  constructor(channel: MessageChannelLike) {
    this.#channel = channel;
  }

  /** What the Studio answered when it connected. */
  get capabilities(): readonly EmbedMethod[] {
    return this.#handshake?.capabilities ?? [];
  }

  /** Whether applyFsDiff can change files. */
  get writable(): boolean {
    return this.#handshake?.writable ?? false;
  }

  /** @internal */
  async connect(timeoutMs: number): Promise<this> {
    this.#handshake = await this.#channel.handshake(timeoutMs);
    return this;
  }

  /** Text files of the project keyed by path. */
  getFsSnapshot(): Promise<FsSnapshot> {
    return this.call("getFsSnapshot", {});
  }

  /** Writes `create` (path → text) and deletes `destroy` in the embedded Studio's working copy. */
  async applyFsDiff(diff: Partial<FsDiff>): Promise<void> {
    await this.call("applyFsDiff", { create: diff.create ?? {}, destroy: diff.destroy ?? [] });
  }

  /** Shows the editor, the preview, or both. */
  async setView(view: EmbedView): Promise<void> {
    await this.call("setView", { view });
  }

  /** Stops listening; pending calls fail. The iframe stays. */
  destroy(): void {
    this.#channel.close();
  }

  private call<M extends EmbedMethod>(method: M, params: EmbedParams<M>): Promise<EmbedResult<M>> {
    return this.#channel.request(method, params) as Promise<EmbedResult<M>>;
  }
}

interface MessageChannelLike {
  handshake(timeoutMs: number): Promise<EmbedHandshakeResult>;
  request(method: EmbedMethod, params: unknown): Promise<unknown>;
  close(): void;
}

/**
 * The SDK's end of the channel: posts only to the iframe's window at the configured Nuriteo
 * origin and accepts only messages from that window and origin.
 */
export class EmbedChannel implements MessageChannelLike {
  readonly #frame: HTMLIFrameElement;
  readonly #origin: string;
  readonly #requestTimeoutMs: number;
  readonly #pending = new Map<number, PendingCall>();
  #nextId = 1;
  #closed = false;
  readonly #listener = (event: MessageEvent) => this.#receive(event);
  #ready: (() => void) | undefined;

  constructor(frame: HTMLIFrameElement, options: ConnectOptions) {
    this.#frame = frame;
    this.#origin = nuriteoOrigin(options.origin);
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    globalThis.addEventListener("message", this.#listener);
  }

  async handshake(timeoutMs: number): Promise<EmbedHandshakeResult> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.#closed) throw new EmbedProtocolError("FAILED", "the connection was closed");
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new EmbedProtocolError(
          "TIMEOUT",
          "the embedded Studio did not answer; check the origin option and the instance's allowed embedding origins"
        );
      const ready = new Promise<void>((resolve) => {
        this.#ready = resolve;
      });
      const attempt = this.#send(
        "handshake",
        { versions: SUPPORTED_EMBED_PROTOCOL_VERSIONS },
        Math.min(remaining, HANDSHAKE_INTERVAL_MS * 4)
      );
      // A ready event means the page just loaded: retry at once instead of waiting out the interval.
      const outcome = await Promise.race([
        attempt.then(
          (result) => ({ result }),
          (error: unknown) => ({ error })
        ),
        ready.then(() => ({ ready: true as const })),
        new Promise<{ readonly retry: true }>((resolve) =>
          setTimeout(() => resolve({ retry: true }), HANDSHAKE_INTERVAL_MS)
        )
      ]);
      if ("result" in outcome) {
        const result = outcome.result as EmbedHandshakeResult;
        if (!SUPPORTED_EMBED_PROTOCOL_VERSIONS.includes(result.protocolVersion)) {
          throw new EmbedProtocolError("UNSUPPORTED_VERSION", `the Studio speaks protocol ${result.protocolVersion}`);
        }
        return result;
      }
      if ("error" in outcome && outcome.error instanceof EmbedProtocolError && outcome.error.code !== "TIMEOUT")
        throw outcome.error;
    }
  }

  request(method: EmbedMethod, params: unknown): Promise<unknown> {
    return this.#send(method, params, this.#requestTimeoutMs);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    globalThis.removeEventListener("message", this.#listener);
    for (const [id, call] of this.#pending) {
      clearTimeout(call.timer);
      call.reject(new EmbedProtocolError("FAILED", "the connection was closed"));
      this.#pending.delete(id);
    }
  }

  #send(method: EmbedMethod, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.#closed) return Promise.reject(new EmbedProtocolError("FAILED", "the connection was closed"));
    const target = this.#frame.contentWindow;
    if (target === null)
      return Promise.reject(new EmbedProtocolError("NOT_READY", "the iframe is not in the document"));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new EmbedProtocolError("TIMEOUT", `${method} timed out`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      target.postMessage(createRequest(id, method, params as EmbedParams<typeof method>), this.#origin);
    });
  }

  #receive(event: MessageEvent): void {
    if (event.origin !== this.#origin || event.source === null || event.source !== this.#frame.contentWindow) return;
    const message = parseEmbedReply(event.data);
    if (message === undefined) return;
    if (message.kind === "event") {
      this.#ready?.();
      return;
    }
    const call = this.#pending.get(message.id);
    if (call === undefined) return;
    this.#pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.ok) call.resolve(message.result);
    else call.reject(new EmbedProtocolError(message.error.code, message.error.message));
  }
}

/** Connects to a Studio already in an iframe (for example one written into the page's HTML). */
export async function connect(frame: HTMLIFrameElement, options: ConnectOptions): Promise<NuriteoVM> {
  const channel = new EmbedChannel(frame, options);
  try {
    return await new NuriteoVM(channel).connect(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
  } catch (error) {
    channel.close();
    throw error;
  }
}
