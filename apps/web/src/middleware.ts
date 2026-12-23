import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { frameHeaders } from "#src/embed/embed-policy.ts";
import { realtimeProxyDecision } from "#src/lib/api/realtime-proxy.ts";
import { previewOriginConfiguration, previewSigningKey } from "#src/lib/preview/config.ts";
import { siteError, siteLabelForHost, siteResponse, sitesHostFromEnvironment } from "#src/lib/sites/site-host.ts";
import { verifySignedPreviewBinding } from "#src/lib/preview/signed-binding.ts";
import { KERNEL_RUNTIME_ROOT, kernelRuntimeHeaders } from "#src/runtime/kernel/kernel-runtime-assets.ts";
import { KERNEL_PREVIEW_ROOT, kernelPreviewResponse } from "#src/runtime/kernel/kernel-preview-origin.ts";
import { isPackageCacheHost, packageCacheHeaders } from "#src/runtime/kernel/package-cache-origin.ts";
import { virtualKernelSetup } from "#src/runtime/kernel/runtime-config.ts";
import {
  parseRuntimeHost,
  RUNTIME_FRAME_PATH,
  RUNTIME_ISOLATION_HEADERS,
  runtimeFrameHeaders,
  verifyRuntimeHostLabel
} from "#src/runtime/kernel/runtime-origin.ts";
import { parsePreviewHost } from "#src/runtime/preview-origin-contract.ts";

const PREVIEW_ASSET_PREFIX = "/runtime-preview/";

export async function middleware(request: NextRequest): Promise<Response> {
  const hostname = requestHostname(request.headers.get("host"));
  const site = await sitesHostResponse(request, hostname);
  if (site !== undefined) return site;
  const configuration = previewOriginConfiguration();
  const configuredDomain = process.env.NURITEO_PREVIEW_BASE_DOMAIN?.trim().toLowerCase().replace(/\.$/u, "");
  const mightBePreview = configuredDomain !== undefined && hostname.endsWith(`.${configuredDomain}`);
  const runtime = await runtimeHostResponse(request, hostname);
  if (runtime !== undefined) return runtime;

  if (configuration.status === "disabled") {
    return mightBePreview
      ? previewErrorResponse("Preview wildcard DNS and TLS are not ready.", 503)
      : applicationRequestResponse(request);
  }
  const binding = parsePreviewHost(hostname, configuration.baseDomain);
  if (!binding) {
    if (mightBePreview) return previewErrorResponse(null, 404);
    if (request.nextUrl.pathname.startsWith(PREVIEW_ASSET_PREFIX))
      return applicationResponse(new NextResponse(null, { status: 404 }));
    return applicationRequestResponse(request);
  }
  const verification = await verifySignedPreviewBinding(previewSigningKey() ?? "", binding.runtimeId, binding.port);
  if (verification !== "valid") return previewErrorResponse(null, verification === "expired" ? 410 : 404);
  if (request.nextUrl.pathname === "/runtime-preview/bootstrap") {
    return previewResponse(NextResponse.next());
  }
  if (
    request.nextUrl.pathname === "/runtime-preview/bootstrap.js" ||
    request.nextUrl.pathname === "/runtime-preview/hmr.js" ||
    request.nextUrl.pathname === "/runtime-preview/console-bridge.js"
  ) {
    return previewResponse(NextResponse.next());
  }
  if (request.nextUrl.pathname === "/runtime-preview/sw.js") {
    const response = previewResponse(NextResponse.next());
    response.headers.set("Service-Worker-Allowed", "/");
    return response;
  }
  if (process.env.NURITEO_VIRTUAL_KERNEL === "1") {
    // Guest previews need the same separate site as the runtime origin (runtime-origin.ts).
    if (virtualKernelSetup().status === "misconfigured") return previewErrorResponse(null, 503);
    return kernelPreview(request, configuration.applicationOrigin);
  }
  return previewErrorResponse(null, 404);
}

/**
 * Deployed static sites (NURITEO_SITES_BASE_URL): any host under the sites
 * domain is answered here and never falls through to the application.
 */
async function sitesHostResponse(request: NextRequest, hostname: string): Promise<Response | undefined> {
  const sites = sitesHostFromEnvironment(process.env.NURITEO_SITES_BASE_URL);
  if (sites === null) return undefined;
  const label = siteLabelForHost(hostname, sites);
  if (label === undefined) return undefined;
  if (label === null) return siteError(404, "Not Found");
  return siteResponse(request, label);
}

/** The virtual kernel's preview on a verified preview host (kernel-preview-origin.ts). */
function kernelPreview(request: NextRequest, applicationOrigin: string): NextResponse {
  const answer = kernelPreviewResponse(
    request.nextUrl.pathname,
    request.headers.get("sec-fetch-dest"),
    applicationOrigin
  );
  if (answer.kind === "not-found") return previewErrorResponse(null, 404);
  const response = previewResponse(
    answer.kind === "file" ? NextResponse.next() : new NextResponse(answer.body, { status: 200 })
  );
  for (const [name, value] of Object.entries(answer.headers)) response.headers.set(name, value);
  return response;
}

export const config = {
  matcher: ["/:path*"],
  runtime: "nodejs"
};

function requestHostname(host: string | null): string {
  if (!host) return "";
  return host.replace(/:\d+$/u, "").toLowerCase().replace(/\.$/u, "");
}

function applicationResponse(response: NextResponse): NextResponse {
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return response;
}

function applicationRequestResponse(request: NextRequest): NextResponse {
  const realtime = realtimeProxyDecision(
    request.nextUrl.pathname,
    request.headers.get("upgrade"),
    process.env.NURITEO_INTERNAL_API_URL
  );
  if (realtime?.kind === "rewrite") return NextResponse.rewrite(realtime.url);
  if (realtime?.kind === "refuse")
    return new NextResponse(null, {
      status: realtime.status,
      headers: realtime.status === 426 ? { Upgrade: "websocket" } : {}
    });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nuriteo-request-path", `${request.nextUrl.pathname}${request.nextUrl.search}`);
  // The kernel's files are served on runtime origins only: guest code never runs on the app's origin.
  const { pathname } = request.nextUrl;
  if (pathname.startsWith(`${KERNEL_RUNTIME_ROOT}/`) || pathname.startsWith(`${KERNEL_PREVIEW_ROOT}/`))
    return applicationResponse(new NextResponse(null, { status: 404 }));
  const response = applicationResponse(NextResponse.next({ request: { headers: requestHeaders } }));
  // Only /embed/ pages may be framed by other sites (embed-policy.ts).
  for (const [name, value] of Object.entries(frameHeaders(pathname))) response.headers.set(name, value);
  return response;
}

/**
 * A project's runtime origin (NURITEO_VIRTUAL_KERNEL=1 and NURITEO_RUNTIME_BASE_DOMAIN): the
 * kernel frame's document and the kernel's files, nothing else. Undefined for any other host.
 */
async function runtimeHostResponse(request: NextRequest, hostname: string): Promise<NextResponse | undefined> {
  if (process.env.NURITEO_VIRTUAL_KERNEL !== "1") return undefined;
  const setup = virtualKernelSetup();
  if (setup.status === "misconfigured") {
    // Refused at startup too (instrumentation.ts); a runtime host never falls through to the app.
    return setup.baseDomain !== null && (hostname === setup.baseDomain || hostname.endsWith(`.${setup.baseDomain}`))
      ? runtimeResponse(new NextResponse(null, { status: 503 }), { "Cache-Control": "no-store" })
      : undefined;
  }
  if (setup.status !== "ready") return undefined;
  const configuration = setup.origin;
  if (isPackageCacheHost(hostname, configuration.baseDomain)) {
    const cacheHeaders = packageCacheHeaders(request.nextUrl.pathname, configuration.applicationOrigin);
    return cacheHeaders === undefined
      ? runtimeResponse(new NextResponse(null, { status: 404 }), { "Cache-Control": "no-store" })
      : runtimeResponse(NextResponse.next(), cacheHeaders);
  }
  const label = parseRuntimeHost(hostname, configuration.baseDomain);
  if (label === null)
    return hostname.endsWith(`.${configuration.baseDomain}`)
      ? runtimeResponse(new NextResponse(null, { status: 404 }), { "Cache-Control": "no-store" })
      : undefined;
  if (!(await verifyRuntimeHostLabel(setup.signingKey, label)))
    return runtimeResponse(new NextResponse(null, { status: 404 }), { "Cache-Control": "no-store" });
  const { pathname } = request.nextUrl;
  const headers =
    pathname === RUNTIME_FRAME_PATH
      ? runtimeFrameHeaders(configuration.applicationOrigin)
      : kernelRuntimeHeaders(pathname);
  if (headers === undefined)
    return runtimeResponse(new NextResponse(null, { status: 404 }), { "Cache-Control": "no-store" });
  return runtimeResponse(NextResponse.next(), headers);
}

function runtimeResponse(response: NextResponse, headers: Readonly<Record<string, string>>): NextResponse {
  for (const [name, value] of Object.entries({ ...RUNTIME_ISOLATION_HEADERS, ...headers }))
    response.headers.set(name, value);
  return response;
}

function previewResponse(response: NextResponse): NextResponse {
  response.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  return response;
}

function previewErrorResponse(body: string | null, status: number): NextResponse {
  const response = previewResponse(new NextResponse(body, { status }));
  response.headers.set("Cache-Control", "no-store");
  return response;
}
