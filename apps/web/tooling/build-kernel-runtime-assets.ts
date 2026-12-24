// Builds the virtual kernel's runtime assets into public/kernel-runtime/<revision>/ with a
// manifest and the kernel frame's document, from source every time: the kernel wasm and the CPU
// emulator that runs riscv64 Linux binaries (cargo),
// Node's lib table and the bundled process worker (packages/node-layer/scripts), and the kernel
// frame, kernel, module helper and module service workers (esbuild). A runtime origin serves them
// (src/runtime/kernel/runtime-origin.ts). The preview's service worker and client, and the
// node-native.wasm it speaks TLS with, go to public/__vk_preview/, which preview origins serve
// (src/runtime/kernel/kernel-preview-origin.ts).
// Nothing here is checked in.
//
//   NURITEO_VIRTUAL_KERNEL=1 node tooling/build-kernel-runtime-assets.ts   build (without the flag: remove)
//   NURITEO_KERNEL_WASM_PREBUILT=1                                          use target/.../kernel_wasm.wasm and rv64_emu.wasm as they are, without cargo
//   node tooling/build-kernel-runtime-assets.ts --check                     fail unless the output on disk is what the sources build
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { build } from "esbuild";

import { NODE_PATH } from "../../../packages/process-runtime/src/exec.ts";
import { systemPrograms } from "../../../packages/process-runtime/src/system-programs.ts";
import { KERNEL_RUNTIME_FILES, parseKernelRuntimeManifest } from "../src/runtime/kernel/kernel-runtime-assets.ts";
import { RUNTIME_FRAME_PATH } from "../src/runtime/kernel/runtime-origin.ts";
import { KERNEL_PREVIEW_FILES, KERNEL_PREVIEW_ROOT } from "../src/runtime/kernel/kernel-preview-origin.ts";
import { PACKAGE_CACHE_PATH } from "../src/runtime/kernel/package-cache-origin.ts";
import type { KernelRuntimeManifest } from "../src/runtime/kernel/kernel-runtime-assets.ts";

const webRoot = path.resolve(import.meta.dirname, "..");
const repositoryRoot = path.resolve(webRoot, "../..");
const outputRoot = path.join(webRoot, "public/kernel-runtime");
const previewRoot = path.join(webRoot, "public", KERNEL_PREVIEW_ROOT);
const check = process.argv.includes("--check");
const enabled = process.env["NURITEO_VIRTUAL_KERNEL"] === "1";

if (!check && !enabled) {
  fs.rmSync(outputRoot, { force: true, recursive: true });
  fs.rmSync(previewRoot, { force: true, recursive: true });
  console.log("kernel runtime assets skipped: NURITEO_VIRTUAL_KERNEL is not 1");
  process.exit(0);
}

function run(command: string, args: readonly string[], directory = "."): void {
  const cwd = path.join(repositoryRoot, directory);
  const result = spawnSync(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
}

async function bundle(entry: string): Promise<Uint8Array> {
  const result = await build({
    bundle: true,
    entryPoints: [path.join(repositoryRoot, entry)],
    // Reached only when the same module runs in a Node worker thread; a browser never evaluates these imports.
    external: ["node:*", "*/node-device.ts"],
    format: "esm",
    legalComments: "none",
    logLevel: "silent",
    minify: true,
    platform: "browser",
    sourcemap: false,
    target: "es2024",
    write: false
  });
  const output = result.outputFiles[0];
  if (output === undefined) throw new Error(`no bundle for ${entry}`);
  // A static import a browser cannot resolve fails the whole worker before it runs a line.
  const staticImports = [...output.text.matchAll(/(?:^|[;}])\s*import\s*[\w{*][^;]*?from\s*["']([^"']+)["']/gu)].map(
    (match) => match[1]
  );
  if (staticImports.length > 0) throw new Error(`${entry} still imports ${staticImports.join(", ")} statically`);
  return output.contents;
}

/** A guest program: CommonJS for the guest's Node, which runs it from PATH by its shebang. */
async function guestProgram(entry: string): Promise<Uint8Array> {
  const result = await build({
    banner: { js: "#!/usr/bin/env node" },
    bundle: true,
    entryPoints: [path.join(repositoryRoot, entry)],
    format: "cjs",
    legalComments: "none",
    logLevel: "silent",
    platform: "node",
    sourcemap: false,
    target: "node22",
    write: false
  });
  const output = result.outputFiles[0];
  if (output === undefined) throw new Error(`no bundle for ${entry}`);
  return output.contents;
}

// The Web image compiles the kernel in a Rust stage and copies the wasm in (deploy/docker/web.Dockerfile).
if (process.env["NURITEO_KERNEL_WASM_PREBUILT"] !== "1") {
  run("cargo", ["build", "-p", "kernel-wasm", "--release", "--target", "wasm32-unknown-unknown"]);
  // In the crate's directory, where cargo reads the flags the module is built with (tooling/elf/build-emulator.ts).
  run("cargo", ["build", "--locked", "--release", "--lib"], "crates/rv64-emu");
}
run(process.execPath, ["packages/node-layer/scripts/build-lib.ts"]);
run(process.execPath, ["packages/node-layer/scripts/build-worker.ts"]);
run(process.execPath, ["packages/node-layer/scripts/build-npm-image.ts"]);

const read = (relative: string): Uint8Array => fs.readFileSync(path.join(repositoryRoot, relative));
const assets = new Map<string, Uint8Array>([
  [KERNEL_RUNTIME_FILES.kernelWorker, await bundle("packages/browser-host/src/kernel/kernel-worker.ts")],
  [KERNEL_RUNTIME_FILES.kernelWasm, read("target/wasm32-unknown-unknown/release/kernel_wasm.wasm")],
  [KERNEL_RUNTIME_FILES.cpuEmulator, read("target/rv64-emu/wasm32-unknown-unknown/release/rv64_emu.wasm")],
  [KERNEL_RUNTIME_FILES.processWorker, read("packages/node-layer/dist/process-worker.js")],
  [KERNEL_RUNTIME_FILES.nodeLib, read("packages/node-layer/dist/node-lib.bin")],
  [KERNEL_RUNTIME_FILES.nodeNative, read("packages/node-layer/native/node-native.wasm")],
  [KERNEL_RUNTIME_FILES.moduleHelper, await bundle("packages/module-loader/src/helper/helper-worker.ts")],
  [
    KERNEL_RUNTIME_FILES.moduleServiceWorker,
    await bundle("packages/module-loader/src/service-worker/module-service-worker.ts")
  ],
  [KERNEL_RUNTIME_FILES.npmImage, read("packages/node-layer/dist/npm-image.bin")],
  [KERNEL_RUNTIME_FILES.installTool, await guestProgram("packages/node-layer/src/install-snapshot-main.ts")],
  [KERNEL_RUNTIME_FILES.kernelFrame, await bundle("apps/web/src/runtime/kernel/kernel-frame-main.ts")],
  [KERNEL_RUNTIME_FILES.packageCache, await bundle("apps/web/src/runtime/kernel/package-cache-main.ts")]
]);
const previewAssets = new Map<string, Uint8Array>([
  [KERNEL_PREVIEW_FILES.serviceWorker, await bundle("apps/web/src/runtime/kernel/preview-worker-main.ts")],
  [KERNEL_PREVIEW_FILES.client, await bundle("apps/web/src/runtime/kernel/preview-client-main.ts")],
  [KERNEL_PREVIEW_FILES.nodeNative, read("packages/node-layer/native/node-native.wasm")]
]);
// The paths only: a stand-in for Node, since the list is all the page needs.
const programs = [...systemPrograms(new Map([[NODE_PATH, () => 0]])).keys()].sort();

const sha256 = (bytes: Uint8Array): string => crypto.createHash("sha256").update(bytes).digest("hex");
const files = [...assets]
  .sort(([left], [right]) => (left < right ? -1 : 1))
  .map(([assetPath, bytes]) => ({ path: assetPath, sha256: sha256(bytes), sizeBytes: bytes.byteLength }));
const revision = sha256(Buffer.from(JSON.stringify({ files, programs })));
const manifest: KernelRuntimeManifest = { schemaVersion: 1, revision, files, programs };
const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
const frameDocument = `<!doctype html>\n<meta charset="utf-8">\n<title>nuriteo kernel</title>\n<script type="module" src="/kernel-runtime/${revision}/${KERNEL_RUNTIME_FILES.kernelFrame}"></script>\n`;
const framePath = path.join(webRoot, "public", RUNTIME_FRAME_PATH);
const cacheDocument = `<!doctype html>\n<meta charset="utf-8">\n<title>nuriteo package cache</title>\n<script type="module" src="/kernel-runtime/${revision}/${KERNEL_RUNTIME_FILES.packageCache}"></script>\n`;
const cachePath = path.join(webRoot, "public", PACKAGE_CACHE_PATH);

if (check) {
  const onDisk = fs.existsSync(path.join(outputRoot, "manifest.json"))
    ? parseKernelRuntimeManifest(JSON.parse(fs.readFileSync(path.join(outputRoot, "manifest.json"), "utf8")))
    : null;
  const stale: string[] = [];
  if (onDisk === null) stale.push("manifest.json is missing or invalid");
  else if (onDisk.revision !== revision) stale.push(`manifest revision ${onDisk.revision} is not ${revision}`);
  if (!fs.existsSync(framePath) || fs.readFileSync(framePath, "utf8") !== frameDocument) stale.push(RUNTIME_FRAME_PATH);
  if (!fs.existsSync(cachePath) || fs.readFileSync(cachePath, "utf8") !== cacheDocument) stale.push(PACKAGE_CACHE_PATH);
  for (const [file, bytes] of previewAssets) {
    const target = path.join(previewRoot, file);
    if (!fs.existsSync(target) || sha256(fs.readFileSync(target)) !== sha256(bytes))
      stale.push(`${KERNEL_PREVIEW_ROOT}/${file}`);
  }
  for (const file of files) {
    const target = path.join(outputRoot, revision, file.path);
    if (!fs.existsSync(target) || sha256(fs.readFileSync(target)) !== file.sha256)
      stale.push(`${revision}/${file.path}`);
  }
  if (stale.length > 0) {
    console.error(
      `kernel runtime assets are stale; run NURITEO_VIRTUAL_KERNEL=1 pnpm --filter @nuriteo/web runtime:kernel-assets\n  ${stale.join("\n  ")}`
    );
    process.exit(1);
  }
  console.log(
    `kernel runtime assets ${revision} match their sources (${files.length} files, ${programs.length} programs)`
  );
  process.exit(0);
}

fs.rmSync(outputRoot, { force: true, recursive: true });
for (const [assetPath, bytes] of assets) {
  fs.mkdirSync(path.join(outputRoot, revision), { recursive: true });
  fs.writeFileSync(path.join(outputRoot, revision, assetPath), bytes);
}
fs.writeFileSync(path.join(outputRoot, "manifest.json"), manifestText);
fs.writeFileSync(framePath, frameDocument);
fs.writeFileSync(cachePath, cacheDocument);
fs.rmSync(previewRoot, { force: true, recursive: true });
fs.mkdirSync(previewRoot, { recursive: true });
for (const [file, bytes] of previewAssets) fs.writeFileSync(path.join(previewRoot, file), bytes);
console.log(`kernel runtime assets ${revision} (${files.length} files, ${programs.length} programs)`);
