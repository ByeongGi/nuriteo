/**
 * The virtual kernel's runtime assets: the files tooling/build-kernel-runtime-assets.ts writes to
 * public/kernel-runtime/<revision>/, the manifest and the kernel frame's document beside them, and
 * the response headers a runtime origin (runtime-origin.ts) serves them with. The build script,
 * the middleware and the kernel frame all read this one table.
 */
export const KERNEL_RUNTIME_ROOT = "/kernel-runtime";
export const KERNEL_RUNTIME_MANIFEST = `${KERNEL_RUNTIME_ROOT}/manifest.json`;

export const KERNEL_RUNTIME_FILES = {
  kernelWorker: "kernel-worker.js",
  kernelWasm: "kernel.wasm",
  cpuEmulator: "rv64-emu.wasm",
  processWorker: "process-worker.js",
  nodeLib: "node-lib.bin",
  nodeNative: "node-native.wasm",
  moduleHelper: "module-helper.js",
  moduleServiceWorker: "module-sw.js",
  npmImage: "npm-image.bin",
  installTool: "nuriteo-install.cjs",
  kernelFrame: "kernel-frame.js",
  packageCache: "package-cache.js"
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

export function parseKernelRuntimeManifest(value: unknown): KernelRuntimeManifest | null {
  if (typeof value !== "object" || value === null) return null;
  const { schemaVersion, revision, files, programs } = value as Record<string, unknown>;
  if (schemaVersion !== 1 || typeof revision !== "string" || !REVISION.test(revision)) return null;
  if (
    !Array.isArray(files) ||
    !Array.isArray(programs) ||
    !programs.every((program) => typeof program === "string" && program.startsWith("/"))
  )
    return null;
  return value as KernelRuntimeManifest;
}

/**
 * A process worker runs guest code: Node's own lib/ and whatever a project's packages contain. It
 * may eval as Node does, so its scripts come from its own runtime origin, which holds no app code,
 * and `data:`. It may not open connections: the network goes through the kernel. Naming the
 * origin itself (`'self'`) keeps the header the same for every host, so an immutable cache entry
 * cannot carry another host's policy.
 */
export const PROCESS_WORKER_CSP =
  "default-src 'none'; script-src 'self' data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'";

/** Headers for a request under /kernel-runtime/ on a runtime origin; undefined for any other path. */
export function kernelRuntimeHeaders(pathname: string): Record<string, string> | undefined {
  if (pathname === KERNEL_RUNTIME_MANIFEST) return { "Cache-Control": "no-store" };
  const match = REVISION_PATH.exec(pathname);
  if (match === null) return undefined;
  const headers: Record<string, string> = { "Cache-Control": "public, max-age=31536000, immutable" };
  if (match[2] === KERNEL_RUNTIME_FILES.processWorker) headers["Content-Security-Policy"] = PROCESS_WORKER_CSP;
  if (match[2] === KERNEL_RUNTIME_FILES.moduleServiceWorker) headers["Cache-Control"] = "no-cache";
  return headers;
}
