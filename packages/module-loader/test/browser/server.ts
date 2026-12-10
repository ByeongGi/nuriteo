/**
 * Serves the Chrome test page: repository TypeScript transpiled on request, the kernel wasm,
 * a service worker at the root scope, and host directory trees packed for loading into the
 * kernel. Counts any request for a virtual module path that reaches it: the service worker
 * must answer all of them, so the count must stay 0.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import ts from "typescript";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const kernelWasm = path.join(repoRoot, "target/wasm32-unknown-unknown/release/kernel_wasm.wasm");
const MODULE_PREFIXES = ["/__vfs/", "/__vfs-raw/", "/__node/", "/__vk_unresolved/"];
const ISOLATION = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" };
const JS = "text/javascript; charset=utf-8";

const PAGE = `<!doctype html><meta charset="utf-8"><title>module-loader</title><script type="module" src="/packages/module-loader/test/browser/page.ts"></script>`;
const SERVICE_WORKER = `import { installModuleEndpoint } from "/packages/module-loader/src/service-worker/endpoint.ts";
const endpoint = installModuleEndpoint(self);
self.__vkId = Math.random().toString(36).slice(2, 8);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("message", (event) => {
  if (event.data?.type === "vk-test-stats") event.ports[0]?.postMessage({ id: self.__vkId, ...endpoint.stats });
});
`;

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

export type TestServer = { readonly url: string; readonly moduleRequests: () => number; close(): Promise<void> };

export async function startServer(): Promise<TestServer> {
  let moduleRequests = 0;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
      response.writeHead(status, { ...ISOLATION, "Content-Type": type, "Cache-Control": "no-store", ...extra });
      response.end(body);
    };
    if (MODULE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
      moduleRequests += 1;
      send(599, "text/plain", "a virtual module request reached the network");
      return;
    }
    if (url.pathname === "/") return send(200, "text/html; charset=utf-8", PAGE);
    if (url.pathname === "/sw.js") return send(200, JS, SERVICE_WORKER);
    if (url.pathname === "/kernel_wasm.wasm") return send(200, "application/wasm", fs.readFileSync(kernelWasm));
    if (url.pathname === "/pack") return send(200, "application/octet-stream", pack(url.searchParams.get("dir") ?? "", url.searchParams.get("mount") ?? ""));
    const file = path.join(repoRoot, decodeURIComponent(url.pathname));
    if (!file.startsWith(`${repoRoot}/packages/`) || !fs.existsSync(file)) return send(404, "text/plain", "not found");
    if (file.endsWith(".ts")) return send(200, JS, transpile(file));
    send(200, file.endsWith(".js") || file.endsWith(".mjs") ? JS : "application/octet-stream", fs.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind a TCP port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    moduleRequests: () => moduleRequests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

export const KERNEL_WASM = kernelWasm;
