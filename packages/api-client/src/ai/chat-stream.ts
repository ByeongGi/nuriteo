import { validateHeaderValue } from "../browser-mutation.ts";
import { parseProblemDetails } from "../client.ts";
import { ApiAbortError, ApiConfigurationError, ApiError, ApiTransportError } from "../errors.ts";
import type { ProjectOwner } from "../projects/projects.ts";
import { API_PREFIX, REQUEST_ID_HEADER } from "../types.ts";
import { AI_LIMITS, aiProjectPath } from "./assistant.ts";

const MAX_PROBLEM_BYTES = 64 * 1024;
const MAX_EVENT_BYTES = 4 * 1024 * 1024;
const MAX_EDIT_CONTENT_BYTES = 2 * 1024 * 1024;
const MAX_PATCH_BLOCKS = 200;

export const AI_ERROR_CODES = [
  "AI_PROVIDER_AUTH",
  "AI_PROVIDER_RATE_LIMITED",
  "AI_PROVIDER_REJECTED",
  "AI_PROVIDER_UNAVAILABLE",
  "AI_PROVIDER_TIMEOUT",
  "AI_RESPONSE_INVALID",
  "AI_REFUSED",
  /** Client-side only: the stream ended without a terminal event. */
  "AI_STREAM_INTERRUPTED"
] as const;

export type AiErrorCode = (typeof AI_ERROR_CODES)[number];

export interface AiPatchBlock {
  readonly search: string;
  readonly replace: string;
}

export type AiFileEdit =
  | { readonly op: "create"; readonly path: string; readonly content: string; readonly description?: string }
  | { readonly op: "replace"; readonly path: string; readonly content: string; readonly description?: string }
  | {
      readonly op: "patch";
      readonly path: string;
      readonly blocks: readonly AiPatchBlock[];
      readonly description?: string;
    }
  | { readonly op: "delete"; readonly path: string; readonly description?: string };

export type AiChatEvent =
  | { readonly type: "delta"; readonly text: string }
  | { readonly type: "edit"; readonly edit: AiFileEdit }
  | { readonly type: "usage"; readonly inputTokens: number; readonly outputTokens: number }
  | { readonly type: "error"; readonly code: AiErrorCode; readonly message: string }
  | { readonly type: "done"; readonly stopReason: string };

export interface AiChatMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface AiChatContext {
  readonly openFile?: { readonly path: string; readonly content: string };
  readonly selection?: {
    readonly path: string;
    readonly text: string;
    readonly startLine: number;
    readonly endLine: number;
  };
  readonly fileTree?: readonly string[];
  readonly attachments?: readonly { readonly path: string; readonly content: string }[];
}

export interface AiChatRequest {
  readonly messages: readonly AiChatMessage[];
  readonly context?: AiChatContext;
}

export interface AiChatStreamOptions {
  readonly baseUrl?: string;
  readonly csrfToken: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
}

export interface AiChatEventParser {
  /** Feeds decoded text and returns every event completed by it. */
  push(text: string): AiChatEvent[];
  /** Flushes a final event that was not followed by a blank line. */
  finish(): AiChatEvent[];
}

export function createAiChatEventParser(): AiChatEventParser {
  let buffer = "";
  const drain = (final: boolean): AiChatEvent[] => {
    const events: AiChatEvent[] = [];
    buffer = buffer.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const event = parseBlock(buffer.slice(0, boundary));
      if (event !== undefined) events.push(event);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
    }
    if (final && buffer.trim().length > 0) {
      const event = parseBlock(buffer);
      if (event !== undefined) events.push(event);
      buffer = "";
    }
    if (buffer.length > MAX_EVENT_BYTES) {
      buffer = "";
      events.push(invalidEvent());
    }
    return events;
  };
  return {
    push(text) {
      // A trailing "\r" may be the first half of "\r\n"; keep it for the next chunk.
      buffer += text;
      if (buffer.endsWith("\r")) {
        const held = "\r";
        buffer = buffer.slice(0, -1);
        const events = drain(false);
        buffer += held;
        return events;
      }
      return drain(false);
    },
    finish() {
      return drain(true);
    }
  };
}

export function parseAiFileEdit(value: unknown): AiFileEdit {
  if (!isRecord(value)) throw new TypeError("invalid edit");
  const path = readEditString(value, "path", AI_LIMITS.maxPathBytes);
  if (path.length === 0) throw new TypeError("invalid path");
  const description =
    value.description === undefined || value.description === null
      ? undefined
      : readEditString(value, "description", 4_096);
  const withDescription = description === undefined ? {} : { description };
  switch (value.op) {
    case "create":
    case "replace":
      return {
        op: value.op,
        path,
        content: readEditString(value, "content", MAX_EDIT_CONTENT_BYTES),
        ...withDescription
      };
    case "delete":
      return { op: "delete", path, ...withDescription };
    case "patch": {
      const blocks = value.blocks;
      if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > MAX_PATCH_BLOCKS) {
        throw new TypeError("invalid patch blocks");
      }
      return {
        op: "patch",
        path,
        blocks: blocks.map((block: unknown) => {
          if (!isRecord(block)) throw new TypeError("invalid patch block");
          const search = readEditString(block, "search", MAX_EDIT_CONTENT_BYTES);
          if (search.length === 0) throw new TypeError("empty search");
          return { search, replace: readEditString(block, "replace", MAX_EDIT_CONTENT_BYTES) };
        }),
        ...withDescription
      };
    }
    default:
      throw new TypeError("invalid edit operation");
  }
}

export function validateAiChatRequest(request: AiChatRequest): string {
  const { messages } = request;
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > AI_LIMITS.maxMessages ||
    messages.at(-1)?.role !== "user" ||
    messages.some(
      (message) =>
        (message.role !== "user" && message.role !== "assistant") ||
        typeof message.content !== "string" ||
        byteLength(message.content) > AI_LIMITS.maxMessageBytes
    ) ||
    (request.context?.fileTree?.length ?? 0) > AI_LIMITS.maxFileTreePaths ||
    (request.context?.attachments?.length ?? 0) > AI_LIMITS.maxAttachments
  ) {
    throw new ApiConfigurationError("The AI chat request is invalid.");
  }
  const body = JSON.stringify(request);
  if (byteLength(body) > AI_LIMITS.maxRequestBytes) {
    throw new ApiConfigurationError("The AI chat request is too large.");
  }
  return body;
}

/** Streams the chat response; HTTP failures before streaming throw `ApiError`. */
export async function* streamAiChat(
  owner: ProjectOwner,
  projectId: string,
  request: AiChatRequest,
  options: AiChatStreamOptions
): AsyncGenerator<AiChatEvent, void, undefined> {
  validateHeaderValue(options.csrfToken, "CSRF credential");
  const body = validateAiChatRequest(request);
  const fetchImplementation = options.fetch ?? globalThis.fetch.bind(globalThis);
  const url = `${options.baseUrl ?? ""}${API_PREFIX}${aiProjectPath(owner, projectId)}/chat`;
  let response: Response;
  try {
    response = await fetchImplementation(url, {
      body,
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        accept: "text/event-stream, application/problem+json",
        "content-type": "application/json",
        "x-csrf-token": options.csrfToken
      },
      method: "POST",
      redirect: "error",
      ...(options.signal === undefined ? {} : { signal: options.signal })
    });
  } catch {
    if (options.signal?.aborted) throw new ApiAbortError();
    throw new ApiTransportError();
  }
  const requestId = response.headers.get(REQUEST_ID_HEADER) ?? undefined;
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!response.ok || contentType !== "text/event-stream" || response.body === null) {
    const text = await readProblemText(response);
    const problem = text === undefined ? undefined : parseProblemDetails(text, response.status);
    throw new ApiError(response.ok ? 502 : response.status, requestId ?? problem?.request_id, problem);
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const parser = createAiChatEventParser();
  let terminal = false;
  try {
    while (!terminal) {
      let chunk: ReadableStreamReadResult<string>;
      try {
        chunk = await reader.read();
      } catch {
        if (options.signal?.aborted) throw new ApiAbortError();
        break;
      }
      const events = chunk.done ? parser.finish() : parser.push(chunk.value);
      for (const event of events) {
        yield event;
        if (event.type === "error" || event.type === "done") {
          terminal = true;
          break;
        }
      }
      if (chunk.done) break;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  if (!terminal) {
    if (options.signal?.aborted) throw new ApiAbortError();
    yield { type: "error", code: "AI_STREAM_INTERRUPTED", message: "The response stream ended unexpectedly." };
  }
}

function parseBlock(block: string): AiChatEvent | undefined {
  let name = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.length === 0 || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    let value = separator < 0 ? "" : line.slice(separator + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") name = value;
    else if (field === "data") data.push(value);
  }
  if (data.length === 0) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(data.join("\n"));
  } catch {
    return knownEvent(name) ? invalidEvent() : undefined;
  }
  try {
    return toEvent(name, payload);
  } catch {
    return invalidEvent();
  }
}

function knownEvent(name: string): boolean {
  return ["delta", "edit", "usage", "error", "done"].includes(name);
}

function toEvent(name: string, payload: unknown): AiChatEvent | undefined {
  if (!isRecord(payload)) {
    if (knownEvent(name)) throw new TypeError("invalid payload");
    return undefined;
  }
  switch (name) {
    case "delta":
      if (typeof payload.text !== "string") throw new TypeError("invalid delta");
      return { type: "delta", text: payload.text };
    case "edit":
      return { type: "edit", edit: parseAiFileEdit(payload.edit) };
    case "usage":
      return { type: "usage", inputTokens: count(payload.inputTokens), outputTokens: count(payload.outputTokens) };
    case "error": {
      const code = AI_ERROR_CODES.includes(payload.code as AiErrorCode)
        ? (payload.code as AiErrorCode)
        : "AI_RESPONSE_INVALID";
      const message = typeof payload.message === "string" ? payload.message.slice(0, 2_000) : "";
      return { type: "error", code, message };
    }
    case "done":
      return {
        type: "done",
        stopReason: typeof payload.stopReason === "string" ? payload.stopReason.slice(0, 64) : "unknown"
      };
    default:
      return undefined;
  }
}

function invalidEvent(): AiChatEvent {
  return { type: "error", code: "AI_RESPONSE_INVALID", message: "The response stream was malformed." };
}

function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new TypeError("invalid count");
  return value as number;
}

function readEditString(record: Record<string, unknown>, key: string, maxBytes: number): string {
  const value = record[key];
  if (typeof value !== "string" || byteLength(value) > maxBytes) throw new TypeError(`invalid ${key}`);
  return value;
}

async function readProblemText(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    return text.length > MAX_PROBLEM_BYTES ? undefined : text;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
