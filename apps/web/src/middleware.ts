import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { previewOriginConfiguration, previewSigningKey } from "#src/lib/preview/config.ts";
import { verifySignedPreviewBinding } from "#src/lib/preview/signed-binding.ts";
import { KERNEL_RUNTIME_ROOT, kernelRuntimeHeaders } from "#src/runtime/kernel/kernel-runtime-assets.ts";
import { parsePreviewHost } from "#src/runtime/preview-origin-contract.ts";

const PREVIEW_ASSET_PREFIX = "/runtime-preview/";

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const configuration = previewOriginConfiguration();
  const hostname = requestHostname(request.headers.get("host"));
  const configuredDomain = process.env.NURITEO_PREVIEW_BASE_DOMAIN?.trim().toLowerCase().replace(/\.$/u, "");
  const mightBePreview = configuredDomain !== undefined && hostname.endsWith(`.${configuredDomain}`);

  if (configuration.status === "disabled") {
    return mightBePreview
      ? previewErrorResponse("Preview wildcard DNS and TLS are not ready.", 503)
      : applicationRequestResponse(request);
  }
  const binding = parsePreviewHost(hostname, configuration.baseDomain);
  if (!binding) {
    if (mightBePreview) return previewErrorResponse(null, 404);
    if (request.nextUrl.pathname.startsWith(PREVIEW_ASSET_PREFIX)) return applicationResponse(new NextResponse(null, { status: 404 }));
    return applicationRequestResponse(request);
  }
  const verification = await verifySignedPreviewBinding(
    previewSigningKey() ?? "",
    binding.runtimeId,
    binding.port
  );
  if (verification !== "valid") return previewErrorResponse(null, verification === "expired" ? 410 : 404);
  if (request.nextUrl.pathname === "/runtime-preview/bootstrap") {
    return previewResponse(NextResponse.next());
  }
  if (request.nextUrl.pathname === "/runtime-preview/bootstrap.js" || request.nextUrl.pathname === "/runtime-preview/hmr.js" || request.nextUrl.pathname === "/runtime-preview/console-bridge.js") {
    return previewResponse(NextResponse.next());
  }
  if (request.nextUrl.pathname === "/runtime-preview/sw.js") {
    const response = previewResponse(NextResponse.next());
    response.headers.set("Service-Worker-Allowed", "/");
    return response;
  }
  return previewErrorResponse(null, 404);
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
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(
    "x-nuriteo-request-path",
    `${request.nextUrl.pathname}${request.nextUrl.search}`
  );
  const response = applicationResponse(NextResponse.next({ request: { headers: requestHeaders } }));
  if (request.nextUrl.pathname.startsWith(`${KERNEL_RUNTIME_ROOT}/`)) {
    for (const [name, value] of Object.entries(kernelRuntimeHeaders(request.nextUrl.pathname, applicationOrigin(request)) ?? {})) response.headers.set(name, value);
  }
  return response;
}

/**
 * The origin the browser sees, which a process worker's CSP names. A proxy may change the Host
 * header, and Next reports 127.0.0.1 as localhost, so the configured URL wins, then the Host header.
 */
function applicationOrigin(request: NextRequest): string {
  const external = process.env.NURITEO_EXTERNAL_URL;
  if (external !== undefined && URL.canParse(external)) return new URL(external).origin;
  const host = request.headers.get("host");
  return host === null ? request.nextUrl.origin : `${request.nextUrl.protocol}//${host}`;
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
