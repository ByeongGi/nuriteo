import { ApiError } from "@/services/http/api.ts";
import { getSharedProject, isProjectShareToken } from "@/services/project-sharing/api.ts";

import { NextResponse } from "next/server.js";

import { createRequestScopedApiClient } from "#src/lib/api/server-policy.ts";
import { previewOriginConfiguration, previewSigningKey } from "#src/lib/preview/config.ts";
import { issueSignedPreviewBinding, validPreviewSigningKey } from "#src/lib/preview/signed-binding.ts";

const MAX_BODY_BYTES = 256;
const DEADLINE_MS = 5_000;
const BINDINGS_PER_MINUTE = 12;
const RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_TOKENS = 10_000;
const rateWindows = new Map<string, { count: number; startedAt: number }>();

/**
 * Issues a preview binding for a read-only share link. Core re-checks the link
 * (revocation, expiry, organization scope with the forwarded session) on every
 * binding, so a revoked link cannot start new previews.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const configuration = previewOriginConfiguration();
  const signingKey = previewSigningKey();
  if (configuration.status === "disabled" || !validPreviewSigningKey(signingKey)) {
    cancel(request.body);
    return problem(503, "SHARE_PREVIEW_NOT_CONFIGURED");
  }
  if (
    request.headers.get("origin") !== configuration.applicationOrigin ||
    request.headers.get("content-type") !== "application/json"
  ) {
    cancel(request.body);
    return problem(403, "SHARE_PREVIEW_BINDING_REJECTED");
  }
  const deadline = AbortSignal.any([request.signal, AbortSignal.timeout(DEADLINE_MS)]);
  const input = await readInput(request);
  if (input === null) return problem(400, "SHARE_PREVIEW_BINDING_REJECTED");
  if (!consumeRate(input.token, Date.now())) return problem(429, "SHARE_PREVIEW_BINDING_RATE_LIMITED");

  try {
    const client = createRequestScopedApiClient({
      incomingHeaders: request.headers,
      internalApiUrl: process.env.NURITEO_INTERNAL_API_URL,
      maxResponseBytes: 16 * 1024,
      timeoutMs: DEADLINE_MS
    });
    await getSharedProject(client, { token: input.token }, { signal: deadline, timeoutMs: DEADLINE_MS });
    const binding = await issueSignedPreviewBinding(signingKey, input.port);
    return NextResponse.json(
      { runtimeId: binding.runtimeId, ttlMs: Math.max(1, binding.expiresAt - Date.now()) },
      { headers: { "Cache-Control": "no-store" }, status: 201 }
    );
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 404)) {
      return problem(404, "SHARE_PREVIEW_NOT_FOUND");
    }
    return problem(deadline.aborted ? 504 : 503, "SHARE_PREVIEW_BINDING_UNAVAILABLE");
  }
}

async function readInput(request: Request): Promise<{ readonly port: number; readonly token: string } | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES || request.body === null) {
    cancel(request.body);
    return null;
  }
  let text: string;
  try {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > MAX_BODY_BYTES) return null;
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).sort().join("|") !== "port|token"
  )
    return null;
  const { port, token } = value as Record<string, unknown>;
  if (!isProjectShareToken(token) || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535)
    return null;
  return { port, token };
}

/** One in-memory window per link: a leaked link cannot mint unbounded preview hosts. */
function consumeRate(token: string, now: number): boolean {
  if (rateWindows.size > MAX_TRACKED_TOKENS) rateWindows.clear();
  const current = rateWindows.get(token);
  if (current === undefined || now - current.startedAt >= RATE_WINDOW_MS) {
    rateWindows.set(token, { count: 1, startedAt: now });
    return true;
  }
  if (current.count >= BINDINGS_PER_MINUTE) return false;
  current.count += 1;
  return true;
}

function cancel(stream: ReadableStream<Uint8Array> | null): void {
  void stream?.cancel().catch(() => undefined);
}

function problem(status: number, code: string): NextResponse {
  return NextResponse.json(
    {
      code,
      detail: "Share preview binding request rejected.",
      status,
      title: "Preview unavailable",
      type: "about:blank"
    },
    { headers: { "Cache-Control": "no-store", "Content-Type": "application/problem+json" }, status }
  );
}
