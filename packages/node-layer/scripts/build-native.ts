// Builds native/node-native.wasm: Node v24.17.0's own zlib, brotli, zstd, and llhttp sources (from
// the release tarball vendor-node.ts pins) with native/compression.c and native/http_parser.c, plus
// native/crypto.zig, by one pinned Zig toolchain. The artifact is committed so tests and CI need neither Zig nor the network.
// Usage: node packages/node-layer/scripts/build-native.ts [--tarball <path>] [--check | --integrity]
//   --check rebuilds and compares bytes (needs Zig and the tarball); --integrity only compares the
//   committed artifact with the hash PROVENANCE.md records, which is what CI can run.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NODE_RELEASE } from "./vendor-manifest.ts";

const ZIG_VERSION = "0.16.0";
const packageRoot = path.resolve(import.meta.dirname, "..");
const nativeDir = path.join(packageRoot, "native");
const wasmPath = path.join(nativeDir, "node-native.wasm");
const args = process.argv.slice(2);
const check = args.includes("--check");
const integrity = args.includes("--integrity");
const tarballArg = args.includes("--tarball") ? args[args.indexOf("--tarball") + 1] : undefined;

/** As node.gyp builds them for a target without SIMD (deps/zlib/zlib.gyp CPU_NO_SIMD branch). */
const ZLIB_SOURCES = ["adler32", "compress", "cpu_features", "crc32", "deflate", "infback", "inffast", "inflate", "inftrees", "trees", "uncompr", "zutil"].map(
  (name) => `deps/zlib/${name}.c`
);
/** As deps/llhttp/llhttp.gyp lists them. */
const LLHTTP_SOURCES = ["llhttp", "api", "http"].map((name) => `deps/llhttp/src/${name}.c`);
const DEFINES = ["CPU_NO_SIMD", "HAVE_HIDDEN", "XXH_NAMESPACE=ZSTD_", "ZSTD_DISABLE_ASM"];
const INCLUDES = ["deps/zlib", "deps/brotli/c/include", "deps/zstd/lib", "deps/zstd/lib/common", "deps/llhttp/include"];
const CRYPTO_EXPORTS = ["hash_names", "hash_names_len", "hash_new", "hash_update", "hash_digest", "hash_copy", "hash_free", "hash_digest_size", "hash_block_size", "hash_is_xof"];
const HTTP_PARSER_EXPORTS = ["hp_create", "hp_table", "hp_destroy", "hp_init", "hp_execute", "hp_errno_name", "hp_error_reason", "hp_pause", "hp_resume", "hp_remove", "hp_methods", "hp_methods_len", "hp_all_methods", "hp_all_methods_len"];

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** The `<name>_sources` list of a gyp file, which is what node.gyp compiles. */
function gypSources(gyp: string, list: string, prefix: string): string[] {
  const uncommented = fs.readFileSync(gyp, "utf8").replace(/#.*$/gm, "");
  const block = uncommented.split(`'${list}': [`)[1]?.split("]")[0];
  if (block === undefined) throw new Error(`${list} not found in ${gyp}`);
  return [...block.matchAll(/'([^']+\.c)'/g)].map((match) => `${prefix}/${match[1]}`);
}

/** LLHTTP_VERSION_MAJOR.MINOR.PATCH from deps/llhttp/include/llhttp.h. */
function llhttpVersion(source: string): string {
  const header = fs.readFileSync(path.join(source, "deps/llhttp/include/llhttp.h"), "utf8");
  return ["MAJOR", "MINOR", "PATCH"].map((part) => new RegExp(`#define LLHTTP_VERSION_${part} (\\d+)`).exec(header)?.[1] ?? "?").join(".");
}

async function fetchTarball(into: string): Promise<string> {
  if (tarballArg !== undefined) return tarballArg;
  const file = path.join(into, path.basename(NODE_RELEASE.tarballUrl));
  const response = await fetch(NODE_RELEASE.tarballUrl);
  if (!response.ok) throw new Error(`GET ${NODE_RELEASE.tarballUrl}: ${response.status}`);
  fs.writeFileSync(file, new Uint8Array(await response.arrayBuffer()));
  return file;
}

function provenance(wasm: Uint8Array, tarballSha: string, sources: number, llhttpVersion: string): string {
  return [
    "# node-native.wasm",
    "",
    "Built by `node packages/node-layer/scripts/build-native.ts`; `--check` rebuilds it and fails if the bytes differ.",
    "",
    `- sha256: ${sha256(wasm)}`,
    `- Size: ${wasm.byteLength} bytes`,
    `- Toolchain: Zig ${ZIG_VERSION} (\`zig build-exe -target wasm32-wasi -O ReleaseFast -fstrip\`, wasi-libc as Zig bundles it)`,
    `- C sources: ${sources} files from ${NODE_RELEASE.tarballUrl} (sha256 ${tarballSha}), unmodified:`,
    "  deps/zlib (Chromium's zlib 1.3.1 fork, the CPU_NO_SIMD file set of zlib.gyp), deps/brotli (the brotli_sources of brotli.gyp),",
    "  deps/zstd (the zstd_sources of zstd.gyp), deps/llhttp (llhttp " + llhttpVersion + ", the llhttp_sources of llhttp.gyp),",
    "  compiled with " + DEFINES.map((define) => `-D${define}`).join(" ") + ".",
    "- Glue: `compression.c` (the compression contexts of Node's src/node_zlib.cc in C), `http_parser.c` (the parser state of",
    "  src/node_http_parser.cc in C), and `crypto.zig` (hashes from the Zig standard library).",
    "",
    "Licenses: zlib (zlib license), brotli (MIT), zstd (BSD-3-Clause), llhttp (MIT, deps/llhttp/LICENSE-MIT), Node.js (MIT),",
    "the Zig standard library and wasi-libc (MIT).",
    "Their texts ship beside the vendored headers in `third_party/node` and in `third_party/node/LICENSE`; Zig's is at https://github.com/ziglang/zig/blob/master/LICENSE.",
    ""
  ].join("\n");
}

function verifyIntegrity(): void {
  const recorded = /^- sha256: ([0-9a-f]{64})$/m.exec(fs.readFileSync(path.join(nativeDir, "PROVENANCE.md"), "utf8"))?.[1];
  const actual = sha256(new Uint8Array(fs.readFileSync(wasmPath)));
  if (recorded !== actual) throw new Error(`node-native.wasm is ${actual}; PROVENANCE.md records ${recorded ?? "no hash"}`);
  console.log(`node-native.wasm matches PROVENANCE.md: ${actual}`);
}

async function main(): Promise<void> {
  if (integrity) return verifyIntegrity();
  const zig = execFileSync("zig", ["version"], { encoding: "utf8" }).trim();
  if (zig !== ZIG_VERSION) throw new Error(`zig ${zig} found; the artifact is pinned to ${ZIG_VERSION}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "build-native-"));
  try {
    const tarball = await fetchTarball(work);
    const tarballSha = sha256(fs.readFileSync(tarball));
    if (tarballSha !== NODE_RELEASE.tarballSha256) throw new Error(`tarball sha256 ${tarballSha}, expected ${NODE_RELEASE.tarballSha256}`);
    const top = `node-${NODE_RELEASE.version}`;
    execFileSync("tar", ["-xzf", tarball, "-C", work, `${top}/deps/zlib`, `${top}/deps/brotli`, `${top}/deps/zstd`, `${top}/deps/llhttp`]);
    const source = path.join(work, top);
    const sources = [
      ...ZLIB_SOURCES,
      ...gypSources(path.join(source, "deps/brotli/brotli.gyp"), "brotli_sources", "deps/brotli"),
      ...gypSources(path.join(source, "deps/zstd/zstd.gyp"), "zstd_sources", "deps/zstd"),
      ...LLHTTP_SOURCES
    ];
    const out = path.join(work, "node-native.wasm");
    execFileSync(
      "zig",
      [
        "build-exe",
        "-target",
        "wasm32-wasi",
        "-lc",
        "-fno-entry",
        "-mexec-model=reactor",
        "-O",
        "ReleaseFast",
        "-fstrip",
        path.join(nativeDir, "crypto.zig"),
        "-cflags",
        ...DEFINES.map((define) => `-D${define}`),
        ...INCLUDES.map((dir) => `-I${path.join(source, dir)}`),
        "--",
        path.join(nativeDir, "compression.c"),
        path.join(nativeDir, "http_parser.c"),
        ...sources.map((file) => path.join(source, file)),
        ...[...CRYPTO_EXPORTS, ...HTTP_PARSER_EXPORTS].map((name) => `--export=${name}`),
        `-femit-bin=${out}`,
        "--cache-dir",
        path.join(work, "zig-cache"),
        "--global-cache-dir",
        path.join(work, "zig-global-cache")
      ],
      { cwd: work, stdio: "inherit" }
    );
    const wasm = new Uint8Array(fs.readFileSync(out));
    if (check) {
      const committed = new Uint8Array(fs.readFileSync(wasmPath));
      if (sha256(committed) !== sha256(wasm)) throw new Error(`node-native.wasm differs from a rebuild: committed ${sha256(committed)}, rebuilt ${sha256(wasm)}`);
      console.log(`node-native.wasm matches a rebuild: ${sha256(wasm)}`);
      return;
    }
    fs.writeFileSync(wasmPath, wasm);
    fs.writeFileSync(path.join(nativeDir, "PROVENANCE.md"), provenance(wasm, tarballSha, sources.length, llhttpVersion(source)));
    console.log(`wrote ${path.relative(process.cwd(), wasmPath)}: ${wasm.byteLength} bytes, sha256 ${sha256(wasm)}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

await main();
