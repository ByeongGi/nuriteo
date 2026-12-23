import {
  EMBED_METHODS,
  EMBED_PROTOCOL_VERSION,
  EmbedProtocolError,
  createErrorResponse,
  createReadyEvent,
  createResponse,
  isAllowedOrigin,
  parseEmbedRequest,
  validateParams
} from "./protocol.ts";
import type { EmbedMethod, EmbedParams, EmbedView, FsDiff, FsSnapshot, OriginAllowlist } from "./protocol.ts";

/** What the embedded Studio does for each method. */
export interface EmbedHostHandlers {
  readonly writable: () => boolean;
  readonly getFsSnapshot: () => FsSnapshot | Promise<FsSnapshot>;
  readonly applyFsDiff: (diff: FsDiff) => void | Promise<void>;
  readonly openFile: (paths: readonly string[]) => void | Promise<void>;
  readonly getPreviewUrl: () => string | null;
  readonly setView: (view: EmbedView) => void;
}

interface WindowLike {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

interface PostTarget {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface EmbedHostOptions {
  /** The Studio's own window (where messages arrive). */
  readonly self: WindowLike;
  /** The embedding page's window: the only sender the host answers. Null when not framed. */
  readonly parent: PostTarget | null;
  /** Origins allowed to drive the Studio. */
  readonly allowlist: OriginAllowlist;
  /** The parent's origin when the browser reports it (location.ancestorOrigins[0]); used for the ready event. */
  readonly parentOrigin?: string | undefined;
  readonly handlers: EmbedHostHandlers;
  /** Methods this page answers; others get UNSUPPORTED_METHOD. Default: all of them. */
  readonly capabilities?: readonly EmbedMethod[];
}

/**
 * Answers SDK requests from the parent window. Requests from any other window, from an origin the
 * allowlist refuses, or malformed ones are ignored without a reply; replies go only to the
 * requesting origin, never "*". Returns a function that stops the host.
 */
export function startEmbedHost(options: EmbedHostOptions): () => void {
  const { allowlist, handlers, parent } = options;
  const capabilities = options.capabilities ?? EMBED_METHODS;
  if (parent === null) return () => undefined;
  let stopped = false;

  const listener = (event: MessageEvent) => {
    if (stopped || event.source !== parent || !isAllowedOrigin(event.origin, allowlist)) return;
    const request = parseEmbedRequest(event.data);
    if (request === undefined) return;
    void answer(request.id, request.method, request.params).then((reply) => {
      if (!stopped) parent.postMessage(reply, event.origin);
    });
  };

  async function answer(id: number, method: string, params: unknown) {
    try {
      if (method !== "handshake" && !capabilities.includes(method as EmbedMethod))
        throw new EmbedProtocolError("UNSUPPORTED_METHOD", `unknown method ${method.slice(0, 64)}`);
      return createResponse(id, await dispatch(method as EmbedMethod, validateParams(method as EmbedMethod, params)));
    } catch (error) {
      if (error instanceof EmbedProtocolError)
        return createErrorResponse(id, { code: error.code, message: error.message });
      return createErrorResponse(id, { code: "FAILED", message: "the Studio could not complete the request" });
    }
  }

  async function dispatch(method: EmbedMethod, params: EmbedParams<EmbedMethod>): Promise<unknown> {
    switch (method) {
      case "handshake": {
        const { versions } = params as EmbedParams<"handshake">;
        if (!versions.includes(EMBED_PROTOCOL_VERSION))
          throw new EmbedProtocolError("UNSUPPORTED_VERSION", `this Studio speaks protocol ${EMBED_PROTOCOL_VERSION}`);
        return {
          protocolVersion: EMBED_PROTOCOL_VERSION,
          capabilities: ["handshake", ...capabilities.filter((name) => name !== "handshake")],
          writable: handlers.writable()
        };
      }
      case "getFsSnapshot":
        return await handlers.getFsSnapshot();
      case "applyFsDiff":
        if (!handlers.writable()) throw new EmbedProtocolError("READ_ONLY", "this embedded project is read-only");
        await handlers.applyFsDiff(params as FsDiff);
        return null;
      case "editor.openFile": {
        const { path } = params as EmbedParams<"editor.openFile">;
        await handlers.openFile(typeof path === "string" ? [path] : path);
        return null;
      }
      case "preview.getUrl":
        return handlers.getPreviewUrl();
      case "setView":
        handlers.setView((params as EmbedParams<"setView">).view);
        return null;
    }
  }

  options.self.addEventListener("message", listener);
  // The ready event carries nothing; it goes only to a parent origin the browser vouches for.
  if (options.parentOrigin !== undefined && isAllowedOrigin(options.parentOrigin, allowlist)) {
    parent.postMessage(createReadyEvent(), options.parentOrigin);
  }
  return () => {
    stopped = true;
    options.self.removeEventListener("message", listener);
  };
}
