import "server-only";

import {
  copyBuffer,
  isJson,
  problem,
  readBoundedBody,
  requestIdFor,
  sameOrigin
} from "#src/lib/api/collaboration-bff.ts";
import { selectForwardedHeaders, validateInternalApiUrl } from "#src/lib/api/server-policy.ts";

const MAX_CHAT_BODY_BYTES = 512 * 1024;
const MAX_PROBLEM_BYTES = 64 * 1024;
const CHAT_DEADLINE_MS = 5 * 60_000;
const SAFE_HEADER = /^[\x20-\x7e]{1,512}$/u;

/**
 * Forwards a chat request and pipes the upstream event stream through as it
 * arrives. Only problem responses are buffered, so the browser sees tokens
 * as soon as the Core API emits them.
 */
export async function forwardAiChat(
  request: Request,
  path: `/api/v1/workspaces/${string}/ai/chat`,
  timeoutSignal: AbortSignal = AbortSignal.timeout(CHAT_DEADLINE_MS)
): Promise<Response> {
  const requestId = requestIdFor(request);
  const signal = AbortSignal.any([request.signal, timeoutSignal]);
  if (request.method !== "POST") {
    void request.body?.cancel().catch(() => undefined);
    return problem(405, "BFF_REQUEST_REJECTED", requestId, path);
  }
  const origin = sameOrigin(request);
  if (origin === undefined || origin === null) {
    void request.body?.cancel().catch(() => undefined);
    return problem(403, "BFF_ORIGIN_REJECTED", requestId, path);
  }
  const csrf = request.headers.get("x-csrf-token");
  if (csrf === null || !SAFE_HEADER.test(csrf)) {
    void request.body?.cancel().catch(() => undefined);
    return problem(403, "BFF_CSRF_REJECTED", requestId, path);
  }
  if (!isJson(request.headers.get("content-type"))) {
    void request.body?.cancel().catch(() => undefined);
    return problem(415, "BFF_CONTENT_TYPE_REJECTED", requestId, path);
  }
  const body = await readBoundedBody(request, MAX_CHAT_BODY_BYTES, signal);
  if (!body.ok) {
    if (body.reason === "too_large") return problem(413, "BFF_BODY_REJECTED", requestId, path);
    return timeoutSignal.aborted
      ? problem(504, "BFF_DEADLINE_EXCEEDED", requestId, path)
      : problem(400, "BFF_BODY_REJECTED", requestId, path);
  }

  let baseUrl: string;
  try {
    baseUrl = validateInternalApiUrl(process.env.NURITEO_INTERNAL_API_URL);
  } catch {
    return problem(503, "BFF_NOT_CONFIGURED", requestId, path);
  }

  const headers = selectForwardedHeaders(request.headers);
  headers.set("origin", origin);
  headers.set("x-csrf-token", csrf);
  headers.set("content-type", "application/json");
  headers.set("accept", "text/event-stream, application/problem+json");

  let upstream: Response;
  try {
    upstream = await fetch(`${baseUrl}${path}`, {
      body: copyBuffer(body.bytes),
      cache: "no-store",
      credentials: "omit",
      headers,
      method: "POST",
      redirect: "error",
      signal
    });
  } catch {
    if (timeoutSignal.aborted) return problem(504, "BFF_DEADLINE_EXCEEDED", requestId, path);
    if (request.signal.aborted) return problem(408, "BFF_REQUEST_ABORTED", requestId, path);
    return problem(502, "BFF_UPSTREAM_UNAVAILABLE", requestId, path);
  }

  const upstreamRequestId = upstream.headers.get("x-request-id") ?? requestId;
  if (isEventStream(upstream.headers.get("content-type")) && upstream.ok && upstream.body !== null) {
    return new Response(upstream.body, {
      headers: {
        "cache-control": "no-store",
        "content-type": "text/event-stream; charset=utf-8",
        "x-accel-buffering": "no",
        "x-request-id": upstreamRequestId
      },
      status: upstream.status
    });
  }
  return bufferedErrorResponse(upstream, upstreamRequestId, path);
}

async function bufferedErrorResponse(upstream: Response, requestId: string, path: string): Promise<Response> {
  const declared = upstream.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_PROBLEM_BYTES) {
    void upstream.body?.cancel().catch(() => undefined);
    return problem(502, "BFF_UPSTREAM_RESPONSE_REJECTED", requestId, path);
  }
  let text: string;
  try {
    text = await upstream.text();
  } catch {
    return problem(502, "BFF_UPSTREAM_RESPONSE_REJECTED", requestId, path);
  }
  if (text.length > MAX_PROBLEM_BYTES || upstream.ok) {
    return problem(502, "BFF_UPSTREAM_RESPONSE_REJECTED", requestId, path);
  }
  const headers = new Headers({ "cache-control": "no-store", "x-request-id": requestId });
  const contentType = upstream.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  return new Response(text, { headers, status: upstream.status });
}

function isEventStream(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
}
