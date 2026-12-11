/**
 * The virtual kernel's runtime assets: the files tooling/build-kernel-runtime-assets.ts writes to
 * public/kernel-runtime/<revision>/, the manifest beside them, and the response headers the app
 * serves them with. The build script, the middleware and the Studio all read this one table.
 */
export const KERNEL_RUNTIME_ROOT = "/kernel-runtime";
export const KERNEL_RUNTIME_MANIFEST = `${KERNEL_RUNTIME_ROOT}/manifest.json`;

export const KERNEL_RUNTIME_FILES = {
  kernelWorker: "kernel-worker.js",
  kernelWasm: "kernel.wasm",
  processWorker: "process-worker.js",
  nodeLib: "node-lib.bin",
  nodeNative: "node-native.wasm",
  moduleHelper: "module-helper.js",
  moduleServiceWorker: "module-sw.js"
} as const;

export type KernelRuntimeManifest = {
  readonly schemaVersion: 1;
  readonly revision: string;
  readonly files: readonly { readonly path: string; readonly sha256: string; readonly sizeBytes: number }[];
  /** Image paths the process worker has programs for. */
  readonly programs: readonly string[];
};

const REVISION = /^[0-9a-f]{64}$/u;
const REVISION_PATH = new RegExp(`^${KERNEL_RUNTIME_ROOT}/([0-9a-f]{64})/([\\w.-]+)$`, "u");

/** The paths the module service answers (packages/module-loader/src/urls.ts). */
const MODULE_PREFIXES = ["/__vfs/", "/__vfs-raw/", "/__node/", "/__vk_unresolved/", "/__vk_prelink/"] as const;

export function parseKernelRuntimeManifest(value: unknown): KernelRuntimeManifest | null {
  if (typeof value !== "object" || value === null) return null;
  const { schemaVersion, revision, files, programs } = value as Record<string, unknown>;
  if (schemaVersion !== 1 || typeof revision !== "string" || !REVISION.test(revision)) return null;
  if (!Array.isArray(files) || !Array.isArray(programs) || !programs.every((program) => typeof program === "string" && program.startsWith("/"))) return null;
  return value as KernelRuntimeManifest;
}

/**
 * A process worker runs guest code: Node's own lib/ and whatever a project's packages contain. It
 * may load scripts only from the module service's paths and `data:`, never the app's bundles, and
 * it may eval as Node does. It may not open connections at all: a fetch from a worker on the
 * app's origin would carry the person's session cookie to the app's API.
 */
export function processWorkerCsp(origin: string): string {
  return [
    "default-src 'none'",
    `script-src ${MODULE_PREFIXES.map((prefix) => `${origin}${prefix}`).join(" ")} data: 'unsafe-eval' 'wasm-unsafe-eval'`,
    "connect-src 'none'"
  ].join("; ");
}

/** Headers for a request under /kernel-runtime/, beyond the app's own; undefined for any other path. */
export function kernelRuntimeHeaders(pathname: string, origin: string): Record<string, string> | undefined {
  if (pathname === KERNEL_RUNTIME_MANIFEST) return { "Cache-Control": "no-store" };
  const match = REVISION_PATH.exec(pathname);
  if (match === null) return undefined;
  const headers: Record<string, string> = { "Cache-Control": "public, max-age=31536000, immutable" };
  if (match[2] === KERNEL_RUNTIME_FILES.processWorker) headers["Content-Security-Policy"] = processWorkerCsp(origin);
  if (match[2] === KERNEL_RUNTIME_FILES.moduleServiceWorker) headers["Cache-Control"] = "no-cache";
  return headers;
}
