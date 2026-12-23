/**
 * Serves the Chrome test page: repository TypeScript transpiled on request, the kernel wasm,
 * a service worker at the root scope, and host directory trees packed for loading into the
 * kernel. Counts any request for a virtual module path that reaches it: the service worker
 * must answer all of them, so the count must stay 0.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import ts from "typescript";

import { MODULE_PREFIXES as SERVED_PREFIXES } from "../../src/service-worker/endpoint.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const kernelWasm = path.join(repoRoot, "target/wasm32-unknown-unknown/release/kernel_wasm.wasm");
const MODULE_PREFIXES: readonly string[] = SERVED_PREFIXES;
/** The bundled process workers (scripts/build-worker.ts): they run guest code. */
const PROCESS_WORKER = /^\/packages\/node-layer\/dist\/[\w-]*process-worker\.js$/;

/**
 * A process worker may load scripts only from the module service's paths (and `data:`, for
 * `--input-type=module -e`), never the app's own: guest code there can call `import()` with any
 * URL, through `eval` or `new Function` as well as directly. It may eval, as Node does.
 */
export function processWorkerCsp(origin: string): string {
  return [
    "default-src 'none'",
    `script-src ${MODULE_PREFIXES.map((prefix) => `${origin}${prefix}`).join(" ")} data: 'unsafe-eval' 'wasm-unsafe-eval'`,
    "connect-src 'self'"
  ].join("; ");
}

/** Builds Node's lib table and the process worker bundles the page boots, once per server. */
function buildNodeLayer(): void {
  for (const script of ["build-lib.ts", "build-worker.ts"]) {
    execFileSync(process.execPath, [path.join(repoRoot, "packages/node-layer/scripts", script)], {
      stdio: ["ignore", "ignore", "inherit"]
    });
  }
}
const ISOLATION = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin"
};
const JS = "text/javascript; charset=utf-8";

const PAGE = `<!doctype html><meta charset="utf-8"><title>module-loader</title><script type="module" src="/packages/module-loader/test/browser/page.ts"></script>`;
/**
 * The test service worker. \`?cache=storage\` is the code-cache experiment: module responses are
 * kept in CacheStorage and served from there with cacheable headers, as versioned immutable URLs
 * would allow; nothing invalidates them, so only a test with an unchanging tree may use it.
 */
const SERVICE_WORKER = `import { createModuleEndpoint, isModulePath } from "/packages/module-loader/src/service-worker/endpoint.ts";
const endpoint = createModuleEndpoint(self);
const cached = new URL(self.location.href).searchParams.get("cache") === "storage";
self.addEventListener("message", (event) => endpoint.handleMessage(event));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !isModulePath(url.pathname)) return;
  if (!cached) return void endpoint.handleFetch(event);
  event.respondWith((async () => {
    const cache = await caches.open("vk-modules");
    const hit = await cache.match(event.request);
    if (hit !== undefined) return hit;
    const fresh = await endpoint.respond(url);
    const headers = new Headers(fresh.headers);
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    const response = new Response(await fresh.arrayBuffer(), { status: fresh.status, headers });
    if (fresh.status === 200) await cache.put(event.request, response.clone());
    return response;
  })());
});
self.__vkId = Math.random().toString(36).slice(2, 8);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("message", (event) => {
  if (event.data?.type === "vk-test-stats") event.ports[0]?.postMessage({ id: self.__vkId, ...endpoint.stats });
});
`;

/**
 * A preview origin (`p<port>.preview.localhost`, browser-host/src/preview): its service worker
 * and scripts under `/__vk_preview/`, and for any other path the bootstrap page that installs the
 * worker. Once installed, the worker answers everything else from the guest.
 */
const PREVIEW_HOST = /^p\d+\.preview\.localhost(?::\d+)?$/;
const PREVIEW_ASSETS = "/__vk_preview";
const PREVIEW_CLIENT = `${PREVIEW_ASSETS}/packages/browser-host/src/preview/client.ts`;
/** The OpenSSL module the worker speaks TLS with to a guest's HTTPS server, as the product serves it. */
const PREVIEW_NATIVE = `${PREVIEW_ASSETS}/node-native.wasm`;
const PREVIEW_WORKER = `import { servePreview } from "${PREVIEW_ASSETS}/packages/browser-host/src/preview/service-worker.ts";
self.__vkPreviewStats = servePreview(self, {
  clientScript: "${PREVIEW_CLIENT}",
  tlsModule: async () => WebAssembly.compile(await (await fetch("${PREVIEW_NATIVE}")).arrayBuffer())
});
`;
const PREVIEW_BOOTSTRAP = `<!doctype html><meta charset="utf-8"><title>preview</title><script type="module" src="${PREVIEW_CLIENT}" data-vk-preview="bootstrap" data-sw="${PREVIEW_ASSETS}/sw.js"></script><p id="vk-preview-status">Starting the preview</p>`;
const PREVIEW_HEADERS = { "Cross-Origin-Resource-Policy": "cross-origin" };

type PackEntry = { readonly p: string; readonly k: "d" | "f" | "l"; readonly n?: number; readonly t?: string };

/** A directory tree as one body: a u32 manifest length, the JSON manifest, then every file's bytes in order. */
function pack(dir: string, mount: string): Buffer {
  const entries: PackEntry[] = [];
  const chunks: Buffer[] = [];
  const visit = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const guest = `${mount}/${child}`;
      if (entry.isSymbolicLink()) entries.push({ p: guest, k: "l", t: fs.readlinkSync(path.join(dir, child)) });
      else if (entry.isDirectory()) {
        entries.push({ p: guest, k: "d" });
        visit(child);
      } else if (entry.isFile()) {
        const bytes = fs.readFileSync(path.join(dir, child));
        entries.push({ p: guest, k: "f", n: bytes.byteLength });
        chunks.push(bytes);
      }
    }
  };
  visit("");
  const manifest = Buffer.from(JSON.stringify(entries));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(manifest.byteLength);
  return Buffer.concat([length, manifest, ...chunks]);
}

function transpile(file: string): string {
  return ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024, useDefineForClassFields: true },
    fileName: file
  }).outputText;
}

export type TestServer = {
  readonly url: string;
  readonly moduleRequests: () => number;
  /** The preview hosts that fetched the preview worker's TLS module, one entry per request. */
  readonly previewNativeRequests: () => readonly string[];
  close(): Promise<void>;
};

/**
 * `no-store` (the default) refetches every runtime asset; `immutable` serves the node layer's
 * bundles, lib table and native module as the product serves its revisioned runtime assets.
 * `port` fixes the page's origin across runs, as a product's is.
 */
export type ServerOptions = { readonly runtimeCache?: "no-store" | "immutable"; readonly port?: number };

/** The node layer's build outputs, which the product serves under a revision path. */
const RUNTIME_ASSET = /^\/packages\/node-layer\/(?:dist|native)\//;
const IMMUTABLE = { "Cache-Control": "public, max-age=31536000, immutable" };

export async function startServer(options: ServerOptions = {}): Promise<TestServer> {
  buildNodeLayer();
  let moduleRequests = 0;
  const previewNativeRequests: string[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
      response.writeHead(status, { ...ISOLATION, "Content-Type": type, "Cache-Control": "no-store", ...extra });
      response.end(body);
    };
    if (PREVIEW_HOST.test(request.headers.host ?? "")) {
      if (url.pathname === `${PREVIEW_ASSETS}/sw.js`)
        return send(200, JS, PREVIEW_WORKER, { ...PREVIEW_HEADERS, "Service-Worker-Allowed": "/" });
      if (url.pathname === PREVIEW_NATIVE) {
        previewNativeRequests.push(request.headers.host ?? "");
        return send(
          200,
          "application/wasm",
          fs.readFileSync(path.join(repoRoot, "packages/node-layer/native/node-native.wasm")),
          PREVIEW_HEADERS
        );
      }
      if (!url.pathname.startsWith(`${PREVIEW_ASSETS}/packages/`))
        return send(200, "text/html; charset=utf-8", PREVIEW_BOOTSTRAP, PREVIEW_HEADERS);
      const file = path.join(repoRoot, decodeURIComponent(url.pathname.slice(PREVIEW_ASSETS.length)));
      if (!file.startsWith(`${repoRoot}/packages/`) || !file.endsWith(".ts") || !fs.existsSync(file))
        return send(404, "text/plain", "not found", PREVIEW_HEADERS);
      return send(200, JS, transpile(file), PREVIEW_HEADERS);
    }
    if (MODULE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
      moduleRequests += 1;
      send(599, "text/plain", "a virtual module request reached the network");
      return;
    }
    if (url.pathname === "/") return send(200, "text/html; charset=utf-8", PAGE);
    if (url.pathname === "/sw.js") return send(200, JS, SERVICE_WORKER);
    if (url.pathname === "/kernel_wasm.wasm") return send(200, "application/wasm", fs.readFileSync(kernelWasm));
    if (url.pathname === "/pack")
      return send(
        200,
        "application/octet-stream",
        pack(url.searchParams.get("dir") ?? "", url.searchParams.get("mount") ?? "")
      );
    const file = path.join(repoRoot, decodeURIComponent(url.pathname));
    if (!file.startsWith(`${repoRoot}/packages/`) || !fs.existsSync(file)) return send(404, "text/plain", "not found");
    if (file.endsWith(".ts")) return send(200, JS, transpile(file));
    const caching = options.runtimeCache === "immutable" && RUNTIME_ASSET.test(url.pathname) ? IMMUTABLE : {};
    if (PROCESS_WORKER.test(url.pathname))
      return send(200, JS, fs.readFileSync(file), {
        ...caching,
        "Content-Security-Policy": processWorkerCsp(`http://${request.headers.host ?? ""}`)
      });
    const type =
      file.endsWith(".js") || file.endsWith(".mjs")
        ? JS
        : file.endsWith(".wasm")
          ? "application/wasm"
          : file.endsWith(".json")
            ? "application/json"
            : "application/octet-stream";
    send(200, type, fs.readFileSync(file), caching);
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind a TCP port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    moduleRequests: () => moduleRequests,
    previewNativeRequests: () => [...previewNativeRequests],
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

export const KERNEL_WASM = kernelWasm;
