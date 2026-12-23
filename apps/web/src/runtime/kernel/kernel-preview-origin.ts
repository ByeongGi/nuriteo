/**
 * What a signed preview origin (`r-<id>-p<port>`, preview-origin-contract.ts) serves for the
 * virtual kernel's preview, beside the shipped /runtime-preview/ routes: the preview service
 * worker and client and the OpenSSL module the worker speaks TLS with to a guest's HTTPS server
 * (copied to public/__vk_preview/ by tooling/build-kernel-runtime-assets.ts), and a bootstrap
 * page for a navigation the worker does not control yet. Once it does, every request goes through
 * the worker to the guest (packages/browser-host/src/preview/service-worker.ts).
 */
export const KERNEL_PREVIEW_ROOT = "/__vk_preview";
export const KERNEL_PREVIEW_FILES = {
  serviceWorker: "sw.js",
  client: "client.js",
  nodeNative: "node-native.wasm"
} as const;

/**
 * The worker's own policy: its scripts are its bundle, it compiles node-native.wasm, and it
 * fetches nothing but that file from its origin (it reaches the guest through a kernel port).
 */
export const KERNEL_PREVIEW_WORKER_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";

export type KernelPreviewResponse =
  | { readonly kind: "file"; readonly headers: Readonly<Record<string, string>> }
  | { readonly kind: "page"; readonly body: string; readonly headers: Readonly<Record<string, string>> }
  | { readonly kind: "not-found" };

function escapeAttribute(text: string): string {
  return text.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`);
}

/** The URL of one of the preview's scripts, naming the app so the client knows whom to answer. */
export function kernelPreviewScript(file: string, applicationOrigin: string): string {
  return `${KERNEL_PREVIEW_ROOT}/${file}?app=${encodeURIComponent(applicationOrigin)}`;
}

/**
 * A request to a verified preview host with the kernel on. `destination` is Sec-Fetch-Dest: only
 * a navigation gets the bootstrap page, which registers the worker and reloads.
 */
export function kernelPreviewResponse(
  pathname: string,
  destination: string | null,
  applicationOrigin: string
): KernelPreviewResponse {
  if (pathname === `${KERNEL_PREVIEW_ROOT}/${KERNEL_PREVIEW_FILES.serviceWorker}`) {
    return {
      kind: "file",
      headers: {
        "Cache-Control": "no-cache",
        "Content-Security-Policy": KERNEL_PREVIEW_WORKER_CSP,
        "Service-Worker-Allowed": "/"
      }
    };
  }
  if (pathname === `${KERNEL_PREVIEW_ROOT}/${KERNEL_PREVIEW_FILES.client}`)
    return { kind: "file", headers: { "Cache-Control": "no-cache" } };
  // Fetched by the worker the first time a port turns out to speak only TLS, not with every preview.
  if (pathname === `${KERNEL_PREVIEW_ROOT}/${KERNEL_PREVIEW_FILES.nodeNative}`)
    return { kind: "file", headers: { "Cache-Control": "no-cache", "Content-Type": "application/wasm" } };
  if (pathname.startsWith(`${KERNEL_PREVIEW_ROOT}/`) || (destination !== "document" && destination !== "iframe"))
    return { kind: "not-found" };
  const client = escapeAttribute(kernelPreviewScript(KERNEL_PREVIEW_FILES.client, applicationOrigin));
  const worker = escapeAttribute(kernelPreviewScript(KERNEL_PREVIEW_FILES.serviceWorker, applicationOrigin));
  return {
    kind: "page",
    body: `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>미리보기</title><script type="module" src="${client}" data-vk-preview="bootstrap" data-sw="${worker}"></script></head><body><p id="vk-preview-status">미리보기를 준비하는 중…</p></body></html>`,
    headers: {
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; script-src 'self'; frame-ancestors ${applicationOrigin}; base-uri 'none'; form-action 'none'`,
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "no-referrer"
    }
  };
}
