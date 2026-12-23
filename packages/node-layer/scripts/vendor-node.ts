// Reproduces third_party/node from the upstream release tarball.
// Usage: node packages/node-layer/scripts/vendor-node.ts [--tarball <path>] [--check]
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NODE_RELEASE, TEST_SLICE, VENDORED_FILES } from "./vendor-manifest.ts";

const packageRoot = path.resolve(import.meta.dirname, "..");
const target = path.join(packageRoot, "third_party/node");
const args = process.argv.slice(2);
const check = args.includes("--check");
const tarballArg = args.includes("--tarball") ? args[args.indexOf("--tarball") + 1] : undefined;

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function fetchTarball(into: string): Promise<string> {
  if (tarballArg !== undefined) return tarballArg;
  const file = path.join(into, path.basename(NODE_RELEASE.tarballUrl));
  const response = await fetch(NODE_RELEASE.tarballUrl);
  if (!response.ok) throw new Error(`GET ${NODE_RELEASE.tarballUrl}: ${response.status}`);
  fs.writeFileSync(file, new Uint8Array(await response.arrayBuffer()));
  return file;
}

function listTree(root: string, prefix = ""): string[] {
  return fs
    .readdirSync(path.join(root, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const rel = path.posix.join(prefix, entry.name);
      return entry.isDirectory() ? listTree(root, rel) : [rel];
    })
    .sort();
}

function wanted(source: string): string[] {
  const files: string[] = [];
  for (const entry of [
    ...VENDORED_FILES,
    ...TEST_SLICE.support,
    ...TEST_SLICE.tests.map((name) => `test/parallel/${name}`)
  ]) {
    const full = path.join(source, entry);
    if (!fs.existsSync(full)) throw new Error(`${entry} is not in the tarball`);
    if (fs.statSync(full).isDirectory()) files.push(...listTree(source, entry));
    else files.push(entry);
  }
  return [...new Set(files)].sort();
}

function provenance(files: readonly string[], tarballSha: string): string {
  const bytes = files.reduce((sum, file) => sum + fs.statSync(path.join(target, file)).size, 0);
  return [
    "# Provenance",
    "",
    "Pristine files from the Node.js release tarball. Nothing here is edited by hand.",
    "Regenerate with `node packages/node-layer/scripts/vendor-node.ts`; `--check` fails if this tree differs.",
    "",
    `- Release: ${NODE_RELEASE.version} (${NODE_RELEASE.tag})`,
    `- Upstream commit: ${NODE_RELEASE.commit}`,
    `- Tarball: ${NODE_RELEASE.tarballUrl}`,
    `- Tarball sha256: ${tarballSha}`,
    `- Files: ${files.length}, ${bytes} bytes`,
    "- Patches: none. A change to a vendored file must be a patch under `packages/node-layer/patches/` applied by the script.",
    "",
    "Licenses: Node.js is MIT (`LICENSE`, which also carries the notices of the bundled dependencies).",
    "Each vendored dependency keeps its own license file beside it: acorn and acorn-walk (MIT), minimatch (BlueOak-1.0.0), undici (MIT),",
    "libuv headers (MIT), V8 version header (BSD-3-Clause), zlib header (zlib), brotli headers (MIT), zstd headers (BSD-3-Clause),",
    "OpenSSL version file (Apache-2.0), nghttp2 header (MIT, `deps/nghttp2/COPYING`).",
    "The prebuilt `test/wasi/wasm/*.wasm` come from Node's tree, compiled from `test/wasi/c` with wasi-sdk and statically linked",
    "with wasi-libc (Apache-2.0 WITH LLVM-exception, MIT, and CC0-1.0 for parts; see https://github.com/WebAssembly/wasi-libc).",
    ""
  ].join("\n");
}

async function main(): Promise<void> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "vendor-node-"));
  try {
    const tarball = await fetchTarball(work);
    const tarballSha = sha256(tarball);
    if (tarballSha !== NODE_RELEASE.tarballSha256)
      throw new Error(`tarball sha256 ${tarballSha}, expected ${NODE_RELEASE.tarballSha256}`);
    const extracted = path.join(work, "x");
    fs.mkdirSync(extracted);
    execFileSync("tar", ["-xzf", tarball, "-C", extracted]);
    const source = path.join(extracted, `node-${NODE_RELEASE.version}`);
    const files = wanted(source);
    const staged = check ? path.join(work, "staged") : target;
    if (!check) fs.rmSync(target, { recursive: true, force: true });
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(staged, file)), { recursive: true });
      fs.copyFileSync(path.join(source, file), path.join(staged, file));
    }
    if (check) {
      const present = listTree(target).filter((file) => file !== "PROVENANCE.md");
      const differing = files.filter(
        (file) =>
          !fs.existsSync(path.join(target, file)) || sha256(path.join(target, file)) !== sha256(path.join(staged, file))
      );
      const extra = present.filter((file) => !files.includes(file));
      if (differing.length > 0 || extra.length > 0) {
        throw new Error(
          `third_party/node differs from ${NODE_RELEASE.version}: changed ${differing.join(", ") || "none"}; extra ${extra.join(", ") || "none"}`
        );
      }
      console.log(`third_party/node matches ${NODE_RELEASE.version}: ${files.length} files`);
      return;
    }
    fs.writeFileSync(path.join(target, "PROVENANCE.md"), provenance(files, tarballSha));
    console.log(
      `vendored ${files.length} files from ${NODE_RELEASE.version} into ${path.relative(process.cwd(), target)}`
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

await main();
