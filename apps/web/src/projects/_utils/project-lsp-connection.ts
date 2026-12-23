/**
 * JSON-RPC 2.0 over `postMessage`, the transport between the editor and a language server that
 * runs in a Web Worker. vscode-languageserver's `BrowserMessageReader`/`BrowserMessageWriter`
 * post each message as a plain object, so this side does the same: no framing, no
 * Content-Length headers. Requests from the server (`workspace/configuration`,
 * `client/registerCapability`, …) go to handlers; a request nobody handles gets
 * MethodNotFound so the server never waits forever.
 */

export interface LspMessageEndpoint {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

export type LspRequestHandler = (params: unknown) => unknown;
export type LspNotificationHandler = (params: unknown) => void;

export interface LspConnection {
  /** Sends a request; `signal` sends `$/cancelRequest` and rejects when it aborts. */
  sendRequest<Result>(method: string, params?: unknown, signal?: AbortSignal): Promise<Result>;
  sendNotification(method: string, params?: unknown): void;
  onRequest(method: string, handler: LspRequestHandler): void;
  onNotification(method: string, handler: LspNotificationHandler): void;
  /** Stops listening and rejects every request still waiting for a reply. */
  dispose(): void;
}

export const LSP_METHOD_NOT_FOUND = -32601;
export const LSP_INTERNAL_ERROR = -32603;
export const LSP_REQUEST_CANCELLED = -32800;

export class LspResponseError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "LspResponseError";
    this.code = code;
    this.data = data;
  }
}

type RequestId = number | string;

interface PendingRequest {
  readonly reject: (error: Error) => void;
  readonly resolve: (result: unknown) => void;
}

export function createLspConnection(endpoint: LspMessageEndpoint): LspConnection {
  const pending = new Map<RequestId, PendingRequest>();
  const requestHandlers = new Map<string, LspRequestHandler>();
  const notificationHandlers = new Map<string, LspNotificationHandler>();
  let nextId = 1;
  let disposed = false;

  const listener = (event: MessageEvent) => {
    const message: unknown = event.data;
    if (!isRecord(message) || message.jsonrpc !== "2.0") return;
    if (typeof message.method === "string") {
      if (message.id === undefined || message.id === null) {
        notificationHandlers.get(message.method)?.(message.params);
        return;
      }
      if (isRequestId(message.id)) void answerRequest(message.id, message.method, message.params);
      return;
    }
    if (isRequestId(message.id)) settleResponse(message.id, message);
  };
  endpoint.addEventListener("message", listener);

  async function answerRequest(id: RequestId, method: string, params: unknown): Promise<void> {
    const handler = requestHandlers.get(method);
    if (handler === undefined) {
      post({ error: { code: LSP_METHOD_NOT_FOUND, message: `Unhandled method ${method}` }, id, jsonrpc: "2.0" });
      return;
    }
    try {
      const result = await handler(params);
      post({ id, jsonrpc: "2.0", result: result ?? null });
    } catch (error) {
      post({
        error: { code: LSP_INTERNAL_ERROR, message: error instanceof Error ? error.message : String(error) },
        id,
        jsonrpc: "2.0"
      });
    }
  }

  function settleResponse(id: RequestId, message: Readonly<Record<string, unknown>>): void {
    const request = pending.get(id);
    if (request === undefined) return;
    pending.delete(id);
    const error = message.error;
    if (isRecord(error)) {
      const code = typeof error.code === "number" ? error.code : LSP_INTERNAL_ERROR;
      const text = typeof error.message === "string" ? error.message : "Language server error";
      request.reject(new LspResponseError(code, text, error.data));
      return;
    }
    request.resolve(message.result ?? null);
  }

  function post(message: unknown): void {
    if (!disposed) endpoint.postMessage(message);
  }

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      endpoint.removeEventListener("message", listener);
      for (const request of pending.values())
        request.reject(new LspResponseError(LSP_REQUEST_CANCELLED, "Connection disposed"));
      pending.clear();
    },
    onNotification(method, handler) {
      notificationHandlers.set(method, handler);
    },
    onRequest(method, handler) {
      requestHandlers.set(method, handler);
    },
    sendNotification(method, params) {
      post(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
    },
    sendRequest<Result>(method: string, params?: unknown, signal?: AbortSignal): Promise<Result> {
      if (disposed) return Promise.reject(new LspResponseError(LSP_REQUEST_CANCELLED, "Connection disposed"));
      if (signal?.aborted) return Promise.reject(new LspResponseError(LSP_REQUEST_CANCELLED, "Request cancelled"));
      const id = nextId;
      nextId += 1;
      return new Promise<Result>((resolve, reject) => {
        const onAbort = () => {
          if (!pending.delete(id)) return;
          post({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
          reject(new LspResponseError(LSP_REQUEST_CANCELLED, "Request cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        pending.set(id, {
          reject: (error) => {
            signal?.removeEventListener("abort", onAbort);
            reject(error);
          },
          resolve: (result) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(result as Result);
          }
        });
        post(params === undefined ? { id, jsonrpc: "2.0", method } : { id, jsonrpc: "2.0", method, params });
      });
    }
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "number" || typeof value === "string";
}
