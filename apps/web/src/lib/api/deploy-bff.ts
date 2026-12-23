import "server-only";

import { randomUUID } from "node:crypto";

import {
  forwardCollaborationMutation,
  invalidCollaborationRoute,
  uuidPathSegment
} from "#src/lib/api/collaboration-bff.ts";
import { isCanonicalCsrfCredential } from "#src/lib/api/csrf-credential.ts";
import { hasNoProjectQuery, invalidProjectRoute, projectItemPath } from "#src/lib/api/project-bff.ts";
import { selectForwardedHeaders, validateInternalApiUrl } from "#src/lib/api/server-policy.ts";

/** Same bound as Core's per-file limit for site deployments. */
export const MAX_DEPLOYMENT_FILE_BYTES = 10 * 1024 * 1024;
/** A 2000-file manifest stays well below this. */
const MAX_MANIFEST_BYTES = 1_000_000;
const FILE_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 65_536;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const PROVIDERS = new Set(["netlify", "vercel"]);

export interface ProjectRouteParams {
  readonly ownerId: string;
  readonly ownerType: string;
  readonly projectId: string;
}
export interface DeploymentRouteParams extends ProjectRouteParams {
  readonly deploymentId: string;
}

type SiteRoute = "site" | "deployments";
type DeploymentRoute = "" | "/finalize" | "/promote";

export function siteRoutePath(
  request: Request,
  params: ProjectRouteParams,
  route: SiteRoute
): `/api/v1/${string}` | undefined {
  const project = projectItemPath(params.ownerType, params.ownerId, params.projectId);
  return project === undefined || !hasNoProjectQuery(request) ? undefined : `${project}/${route}`;
}

export function deploymentRoutePath(
  request: Request,
  params: DeploymentRouteParams,
  route: DeploymentRoute
): `/api/v1/${string}` | undefined {
  const deployments = siteRoutePath(request, params, "deployments");
  const deployment = uuidPathSegment(params.deploymentId);
  return deployments === undefined || deployment === undefined ? undefined : `${deployments}/${deployment}${route}`;
}

export function forwardSiteRequest(
  request: Request,
  path: `/api/v1/${string}` | undefined,
  method: "DELETE" | "GET" | "POST" | "PUT",
  withBody = false
): Promise<Response> {
  if (path === undefined) return Promise.resolve(invalidProjectRoute(request));
  return forwardCollaborationMutation(request, {
    commitOutcomeUnknown: method !== "GET",
    method,
    path,
    requireCsrf: method !== "GET",
    withBody,
    ...(withBody ? { maxBodyBytes: MAX_MANIFEST_BYTES } : {})
  });
}

export function forwardDeployCredential(
  request: Request,
  provider: string | undefined,
  method: "DELETE" | "GET" | "PUT"
): Promise<Response> {
  if (!hasNoProjectQuery(request) || (provider !== undefined && !PROVIDERS.has(provider))) {
    return Promise.resolve(invalidCollaborationRoute(request, "/api/v1/me/deploy-credentials"));
  }
  return forwardCollaborationMutation(request, {
    commitOutcomeUnknown: method !== "GET",
    method,
    path: provider === undefined ? "/api/v1/me/deploy-credentials" : `/api/v1/me/deploy-credentials/${provider}`,
    requireCsrf: method !== "GET",
    withBody: method === "PUT"
  });
}

/**
 * Relays one deployment file to Core. Files are at most 10 MiB, so the body is
 * buffered with a hard bound instead of streamed.
 */
export async function forwardDeploymentFile(
  request: Request,
  params: DeploymentRouteParams & { readonly sha256: string },
  fetchImplementation: typeof globalThis.fetch = globalThis.fetch
): Promise<Response> {
  const requestId = requestIdFor(request);
  const deployment = deploymentRoutePath(request, params, "");
  if (deployment === undefined || !SHA256_HEX.test(params.sha256) || request.method !== "PUT") {
    cancel(request.body);
    return problem(400, "BFF_ROUTE_PARAMETER_REJECTED", requestId, "/api/v1/workspaces/projects/deployments/files");
  }
  const path = `${deployment}/files/${params.sha256}` as const;
  const origin = sameOrigin(request);
  const csrf = request.headers.get("x-csrf-token");
  if (origin === undefined || origin === null || !isCanonicalCsrfCredential(csrf)) {
    cancel(request.body);
    return problem(403, "BFF_ORIGIN_REJECTED", requestId, path);
  }
  if (request.headers.get("content-type")?.toLowerCase() !== "application/octet-stream") {
    cancel(request.body);
    return problem(415, "BFF_MEDIA_TYPE_REJECTED", requestId, path);
  }
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > MAX_DEPLOYMENT_FILE_BYTES)) {
    cancel(request.body);
    return problem(413, "BFF_BODY_TOO_LARGE", requestId, path);
  }
  const body = await readBounded(request.body, MAX_DEPLOYMENT_FILE_BYTES);
  if (body === undefined) return problem(413, "BFF_BODY_TOO_LARGE", requestId, path);
  let baseUrl: string;
  try {
    baseUrl = validateInternalApiUrl(process.env.NURITEO_INTERNAL_API_URL);
  } catch {
    return problem(503, "BFF_NOT_CONFIGURED", requestId, path);
  }
  const headers = selectForwardedHeaders(request.headers);
  headers.set("content-type", "application/octet-stream");
  headers.set("origin", origin);
  headers.set("x-csrf-token", csrf);
  let upstream: Response;
  try {
    upstream = await fetchImplementation(`${baseUrl}${path}`, {
      body,
      cache: "no-store",
      credentials: "omit",
      headers,
      method: "PUT",
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(FILE_TIMEOUT_MS)])
    });
  } catch {
    return problem(502, "BFF_UPSTREAM_UNAVAILABLE", requestId, path);
  }
  const responseHeaders = new Headers({
    "cache-control": "no-store",
    "x-request-id": safeRequestId(upstream.headers.get("x-request-id")) ?? requestId
  });
  if (upstream.status === 204) {
    cancel(upstream.body);
    return new Response(null, { headers: responseHeaders, status: 204 });
  }
  const responseBody = await readBounded(upstream.body, MAX_RESPONSE_BYTES);
  const contentType = upstream.headers.get("content-type");
  if (
    responseBody === undefined ||
    contentType?.split(";", 1)[0]?.trim().toLowerCase() !== "application/problem+json"
  ) {
    return problem(502, "BFF_UPSTREAM_RESPONSE_REJECTED", requestId, path);
  }
  responseHeaders.set("content-type", contentType);
  return new Response(responseBody, { headers: responseHeaders, status: upstream.status });
}

async function readBounded(
  stream: ReadableStream<Uint8Array> | null,
  maximum: number
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function sameOrigin(request: Request): string | null | undefined {
  const host = request.headers.get("host");
  const supplied = request.headers.get("origin");
  const protocol = request.headers.get("x-forwarded-proto") ?? new URL(request.url).protocol.slice(0, -1);
  if (host === null || host.length > 255 || host.includes(",") || !/^(?:http|https)$/u.test(protocol)) return undefined;
  if (supplied === null) return null;
  if (supplied.length > 512 || supplied.includes(",")) return undefined;
  try {
    return new URL(supplied).origin === supplied && supplied === `${protocol}://${host}` ? supplied : undefined;
  } catch {
    return undefined;
  }
}

function requestIdFor(request: Request): string {
  const value = request.headers.get("x-request-id");
  return value !== null && REQUEST_ID.test(value) ? value : `bff-${randomUUID()}`;
}

function safeRequestId(value: string | null): string | undefined {
  return value !== null && REQUEST_ID.test(value) ? value : undefined;
}

function cancel(stream: ReadableStream<Uint8Array> | null): void {
  void stream?.cancel().catch(() => undefined);
}

function problem(status: number, code: string, requestId: string, instance: string): Response {
  return Response.json(
    {
      type: "about:blank",
      title: "Request could not be completed",
      status,
      detail: "The request could not be completed safely.",
      instance,
      code,
      request_id: requestId,
      errors: []
    },
    {
      headers: { "cache-control": "no-store", "content-type": "application/problem+json", "x-request-id": requestId },
      status
    }
  );
}
