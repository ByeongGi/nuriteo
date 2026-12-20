import "server-only";

import { isProjectShareToken } from "@nuriteo/api-client";

import {
  forwardCollaborationMutation,
  invalidCollaborationRoute
} from "#src/lib/api/collaboration-bff.ts";
import { boundedContentStream } from "#src/lib/api/content-bff.ts";
import { selectForwardedHeaders, validateInternalApiUrl } from "#src/lib/api/server-policy.ts";

const CONTENT_ETAG = /^"shared-content-v[1-9]\d*-[A-Za-z0-9_-]{43}"$/u;
const BUNDLE_MEDIA_TYPE = "application/vnd.nuriteo.published-project-bundle";
const MAX_BUNDLE_BYTES = 288 * 1024 * 1024;
const HEADER_TIMEOUT_MS = 15_000;
const CONTENT_BODY_IDLE_TIMEOUT_MS = 60_000;
const CONTENT_BODY_TOTAL_TIMEOUT_MS = 30 * 60_000;
const UUID_V7 = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const PROJECT_LOCATION = new RegExp(`^/api/v1/workspaces/(?:users|organizations)/${UUID_V7}/projects/${UUID_V7}$`, "u");

export function shareTokenPathSegment(value: string): string | undefined {
  return isProjectShareToken(value) ? value : undefined;
}

export function isDuplicatedProjectLocation(value: string): boolean {
  return PROJECT_LOCATION.test(value);
}

export function invalidShareLinkRoute(request: Request): Response {
  return invalidCollaborationRoute(request, "/api/v1/project-share-links");
}

/** Resolves a share link. The session cookie is forwarded so organization-only links work. */
export function sharedProjectResponse(request: Request, token: string): Promise<Response> {
  const safeToken = shareTokenPathSegment(token);
  if (safeToken === undefined || new URL(request.url).search !== "") {
    return Promise.resolve(invalidShareLinkRoute(request));
  }
  return forwardCollaborationMutation(request, {
    method: "GET",
    path: `/api/v1/project-share-links/${safeToken}`,
    requireCsrf: false,
    withBody: false
  });
}

export function duplicateSharedProjectResponse(request: Request, token: string): Promise<Response> {
  const safeToken = shareTokenPathSegment(token);
  if (safeToken === undefined || new URL(request.url).search !== "") {
    return Promise.resolve(invalidShareLinkRoute(request));
  }
  return forwardCollaborationMutation(request, {
    commitOutcomeUnknown: true,
    method: "POST",
    path: `/api/v1/project-share-links/${safeToken}/duplicates`,
    requireCsrf: true,
    safeLocation: isDuplicatedProjectLocation,
    withBody: true,
    withIdempotencyKey: true
  });
}

/**
 * Streams the read-only bundle of a shared Project. Unlike published content
 * this forwards the caller's cookie: organization-only links need the session.
 */
export async function sharedProjectContentResponse(
  request: Request,
  token: string,
  fetchImplementation: typeof globalThis.fetch = globalThis.fetch
): Promise<Response> {
  const safeToken = shareTokenPathSegment(token);
  if (request.method !== "GET" || request.headers.has("range") || safeToken === undefined) {
    return contentProblem(request.headers.has("range") ? 416 : 400, "SHARED_CONTENT_REQUEST_REJECTED");
  }
  let baseUrl: string;
  try {
    baseUrl = validateInternalApiUrl(process.env.NURITEO_INTERNAL_API_URL);
  } catch {
    return contentProblem(503, "SHARED_CONTENT_NOT_CONFIGURED");
  }
  const headers = selectForwardedHeaders(request.headers);
  headers.set("accept", BUNDLE_MEDIA_TYPE);
  let upstream: Response;
  try {
    upstream = await fetchImplementation(`${baseUrl}/api/v1/project-share-links/${safeToken}/content`, {
      cache: "no-store",
      credentials: "omit",
      headers,
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(HEADER_TIMEOUT_MS)])
    });
  } catch {
    return contentProblem(502, "SHARED_CONTENT_UPSTREAM_FAILED");
  }
  if (!upstream.ok) {
    void upstream.body?.cancel().catch(() => undefined);
    const status = upstream.status === 401 || upstream.status === 404 ? upstream.status : 502;
    return contentProblem(status, status === 502 ? "SHARED_CONTENT_UPSTREAM_FAILED" : "SHARED_CONTENT_UNAVAILABLE");
  }
  const contentType = upstream.headers.get("content-type");
  const contentLength = Number(upstream.headers.get("content-length"));
  const etag = upstream.headers.get("etag");
  if (
    contentType !== BUNDLE_MEDIA_TYPE ||
    !Number.isSafeInteger(contentLength) ||
    contentLength < 1 ||
    contentLength > MAX_BUNDLE_BYTES ||
    etag === null ||
    !CONTENT_ETAG.test(etag) ||
    upstream.headers.get("x-content-type-options")?.toLowerCase() !== "nosniff" ||
    upstream.headers.get("cross-origin-resource-policy")?.toLowerCase() !== "same-origin" ||
    upstream.body === null
  ) {
    void upstream.body?.cancel().catch(() => undefined);
    return contentProblem(502, "SHARED_CONTENT_UPSTREAM_FAILED");
  }
  return new Response(
    boundedContentStream(upstream.body, contentLength, request.signal, {
      idleTimeoutMs: CONTENT_BODY_IDLE_TIMEOUT_MS,
      totalTimeout: AbortSignal.timeout(CONTENT_BODY_TOTAL_TIMEOUT_MS)
    }),
    {
      headers: {
        "cache-control": "no-store",
        "content-disposition": "attachment; filename=\"nuriteo-shared-project.tar\"",
        "content-length": String(contentLength),
        "content-type": contentType,
        "cross-origin-resource-policy": "same-origin",
        etag,
        "x-content-type-options": "nosniff"
      }
    }
  );
}

function contentProblem(status: number, code: string): Response {
  return Response.json(
    { code, status },
    {
      headers: {
        "cache-control": "no-store",
        "content-type": "application/problem+json; charset=utf-8"
      },
      status
    }
  );
}
