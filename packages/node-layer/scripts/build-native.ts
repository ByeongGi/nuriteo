// Builds native/node-native.wasm: Node v26.15.1's own zlib, brotli, zstd, llhttp, nghttp2, OpenSSL, and
// ncrypto sources (from the release tarball vendor-node.ts pins) with native/compression.c,
// native/http_parser.c, native/http2.c, and native/openssl.cc, plus native/crypto.zig, by one pinned Zig toolchain. The artifact is committed
// so tests and CI need neither Zig nor the network.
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
const ZLIB_SOURCES = [
  "adler32",
  "compress",
  "cpu_features",
  "crc32",
  "deflate",
  "infback",
  "inffast",
  "inflate",
  "inftrees",
  "trees",
  "uncompr",
  "zutil"
].map((name) => `deps/zlib/${name}.c`);
/** As deps/llhttp/llhttp.gyp lists them. */
const LLHTTP_SOURCES = ["llhttp", "api", "http"].map((name) => `deps/llhttp/src/${name}.c`);
const DEFINES = ["CPU_NO_SIMD", "HAVE_HIDDEN", "XXH_NAMESPACE=ZSTD_", "ZSTD_DISABLE_ASM"];
const INCLUDES = ["deps/zlib", "deps/brotli/c/include", "deps/zstd/lib", "deps/zstd/lib/common", "deps/llhttp/include"];
const CRYPTO_EXPORTS = [
  "hash_names",
  "hash_names_len",
  "hash_new",
  "hash_update",
  "hash_digest",
  "hash_copy",
  "hash_free"
];
/**
 * OpenSSL as node.gyp builds it without assembly (deps/openssl/openssl.gyp with openssl_no_asm.gypi):
 * the linux-elf no-asm configuration, which is the 32-bit little-endian one wasm32 matches, with the
 * defines openssl.gyp adds. BROTLI, ZLIB, and ZSTD build crypto/comp over Node's own brotli, zlib, and
 * zstd (openssl.gyp depends on them for their include directories). OPENSSL_AES_CONST_TIME selects aes_core.c's constant-time AES instead of
 * its lookup tables; the build has no AES-NI to fall back on.
 */
const OPENSSL_ARCH = "deps/openssl/config/archs/linux-elf/no-asm";
const OPENSSL_DEFINES = [
  "NDEBUG",
  "OPENSSL_USE_NODELETE",
  "L_ENDIAN",
  "OPENSSL_BUILDING_OPENSSL",
  "BROTLI",
  "ZLIB",
  "ZSTD",
  "OPENSSL_PIC",
  "OPENSSL_NO_ASM",
  "OPENSSL_NO_HW",
  "OPENSSL_API_COMPAT=0x10100001L",
  "STATIC_LEGACY",
  'OPENSSLDIR="/etc/ssl"',
  'ENGINESDIR="/dev/null"',
  'MODULESDIR="/dev/null"',
  "OPENSSL_AES_CONST_TIME"
];
/**
 * The linux-elf configuration.h with what wasm32-wasi lacks switched off, as `Configure no-threads
 * no-secure-memory no-sock no-ui-console` would: a guest process is one thread, and OpenSSL's
 * pthread RCU spins forever over wasi-libc's single-threaded pthread stubs. no-sock takes dgram and
 * TCP Fast Open with it, and dgram takes DTLS, QUIC (with qlog), and SCTP (Configure's @disable_cascades).
 */
const OPENSSL_DISABLED = [
  "OPENSSL_NO_SECURE_MEMORY",
  "OPENSSL_NO_SOCK",
  "OPENSSL_NO_DGRAM",
  "OPENSSL_NO_TFO",
  "OPENSSL_NO_DTLS",
  "OPENSSL_NO_DTLS1",
  "OPENSSL_NO_DTLS1_2",
  "OPENSSL_NO_QUIC",
  "OPENSSL_NO_QLOG",
  "OPENSSL_NO_SCTP",
  "OPENSSL_NO_UI_CONSOLE",
  "OPENSSL_NO_THREAD_POOL",
  "OPENSSL_NO_DEFAULT_THREAD_POOL"
];
/** What ssl/build.info, ssl/quic/build.info, and ssl/rio/build.info compile only without no-quic. */
const OPENSSL_QUIC_ONLY = (file: string): boolean =>
  (file.startsWith("deps/openssl/openssl/ssl/quic/") && !/\/quic_tls(_api)?\.c$/.test(file)) ||
  ["ssl/priority_queue.c", "ssl/rio/rio_notifier.c", "ssl/rio/poll_builder.c"].some(
    (name) => file === `deps/openssl/openssl/${name}`
  );
const OPENSSL_INCLUDES = [
  OPENSSL_ARCH + "/include",
  OPENSSL_ARCH + "/crypto",
  OPENSSL_ARCH + "/crypto/include/internal",
  OPENSSL_ARCH + "/providers/common/include",
  ...[
    "",
    "/include",
    "/crypto",
    "/crypto/include",
    "/crypto/modes",
    "/crypto/ec/curve448",
    "/crypto/ec/curve448/arch_32",
    "/providers/common/include",
    "/providers/fips/include",
    "/providers/implementations/include"
  ].map((dir) => `deps/openssl/openssl${dir}`),
  "deps/openssl/config",
  "deps/zlib",
  "deps/brotli/c/include",
  "deps/zstd/lib"
];
/** crypto/thread/build.info's no-thread-pool branch compiles api.c alone. */
const OPENSSL_THREAD_POOL = [
  "crypto/thread/internal.c",
  "crypto/thread/arch.c",
  "crypto/thread/arch/thread_posix.c",
  "crypto/thread/arch/thread_none.c"
].map((file) => `deps/openssl/openssl/${file}`);
/** The glue over OpenSSL and ncrypto, each file the part of Node's src/crypto it names (glue.h is what they share). */
const GLUE_CXX = ["openssl.cc", "x509.cc", "tls.cc", "pqc.cc", "digest.cc"];

/** The C++ the binding glue builds on: Node's ncrypto, from deps/ncrypto. */
const CXX_FLAGS = ["-std=c++20", "-fno-exceptions", "-fno-rtti"];
/**
 * deps/ncrypto/ncrypto.gyp for OpenSSL 3: ncrypto.cc with its strict defines (the OpenSSL 3.0 API, no
 * deprecated declarations), and engine.cc, its ncrypto_engine target, with the engine defines.
 */
const NCRYPTO_API_COMPAT = "OPENSSL_API_COMPAT=(OPENSSL_CONFIGURED_API<30000?OPENSSL_CONFIGURED_API:30000)";
const NCRYPTO_DEFINES = ["NCRYPTO_BSSL_LIBDECREPIT_MISSING=1", NCRYPTO_API_COMPAT, "OPENSSL_NO_DEPRECATED"];
const NCRYPTO_ENGINE_DEFINES = [
  "NCRYPTO_BSSL_LIBDECREPIT_MISSING=1",
  NCRYPTO_API_COMPAT,
  "OPENSSL_SUPPRESS_DEPRECATED",
  "NCRYPTO_ENGINE_COMPAT=1"
];
/**
 * The glue reaches below ncrypto into OpenSSL calls that 3.0 deprecated (the TLS ticket key callback,
 * engines), so it is compiled at the 1.1.1 API level openssl.gyp builds OpenSSL itself with.
 */
const GLUE_DEFINES = ["NCRYPTO_BSSL_LIBDECREPIT_MISSING=1", "OPENSSL_API_COMPAT=0x10100001L"];

/**
 * nghttp2 as deps/nghttp2/nghttp2.gyp builds it (its nghttp2_sources, with lib/includes/config.h), and
 * native/http2.c over it, which exports its own functions (h2_*) by attribute. A group of its own, so
 * a rebuild of the other libraries leaves these flags alone.
 */
const NGHTTP2_DEFINES = ["_U_=", "BUILDING_NGHTTP2", "NGHTTP2_STATICLIB", "HAVE_CONFIG_H"];
const NGHTTP2_INCLUDES = ["deps/nghttp2/lib/includes"];

const HTTP_PARSER_EXPORTS = [
  "hp_create",
  "hp_table",
  "hp_destroy",
  "hp_init",
  "hp_execute",
  "hp_errno_name",
  "hp_error_reason",
  "hp_pause",
  "hp_resume",
  "hp_remove",
  "hp_methods",
  "hp_methods_len",
  "hp_all_methods",
  "hp_all_methods_len",
  "hp_set_max_header_pairs"
];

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

/** libssl's and libcrypto's sources as the linux-elf no-asm openssl.gypi lists them, without the thread pool. */
function opensslSources(source: string): string[] {
  const gypi = fs.readFileSync(path.join(source, OPENSSL_ARCH, "openssl.gypi"), "utf8").replace(/#.*$/gm, "");
  const listed = [...gypi.matchAll(/'([^']+\.c)'/g)].map(
    (match) => `deps/openssl/${(match[1] ?? "").replace(/^\.\//, "")}`
  );
  const skipped = new Set(OPENSSL_THREAD_POOL);
  return [...new Set(listed)].filter((file) => !skipped.has(file) && !OPENSSL_QUIC_ONLY(file));
}

/** Writes the configuration headers that differ from the linux-elf ones into `overlay`, searched first. */
function opensslOverlay(source: string, overlay: string): void {
  const configuration = fs.readFileSync(path.join(source, OPENSSL_ARCH, "include/openssl/configuration.h"), "utf8");
  const anchor = "# ifndef OPENSSL_NO_AFALGENG\n";
  if (!configuration.includes(anchor)) throw new Error("configuration.h changed shape");
  const threads = "# ifndef OPENSSL_THREADS\n#  define OPENSSL_THREADS\n# endif\n";
  if (!configuration.includes(threads)) throw new Error("configuration.h changed shape");
  const disabled = OPENSSL_DISABLED.map((name) => `# ifndef ${name}\n#  define ${name}\n# endif\n`).join("");
  fs.mkdirSync(path.join(overlay, "openssl"), { recursive: true });
  fs.writeFileSync(
    path.join(overlay, "openssl/configuration.h"),
    configuration.replace(threads, "").replace(anchor, disabled + anchor)
  );
  // wasm32-wasi cannot load shared objects: crypto/dso's DSO_NONE branch, as on platforms without dlopen.
  const dsoConf = fs.readFileSync(path.join(source, OPENSSL_ARCH, "include/crypto/dso_conf.h"), "utf8");
  const dlfcn = "# define DSO_DLFCN\n# define HAVE_DLFCN_H\n";
  if (!dsoConf.includes(dlfcn)) throw new Error("dso_conf.h changed shape");
  fs.mkdirSync(path.join(overlay, "crypto"), { recursive: true });
  fs.writeFileSync(path.join(overlay, "crypto/dso_conf.h"), dsoConf.replace(dlfcn, "# define DSO_NONE\n"));
  // The root store Node bundles (Mozilla's list), which tls.cc compiles in as crypto_context.cc does.
  fs.copyFileSync(path.join(source, "src/node_root_certs.h"), path.join(overlay, "node_root_certs.h"));
}

/** OPENSSL_VERSION_TEXT's version from deps/openssl/openssl/VERSION.dat. */
function opensslVersion(source: string): string {
  const data = fs.readFileSync(path.join(source, "deps/openssl/openssl/VERSION.dat"), "utf8");
  return ["MAJOR", "MINOR", "PATCH"]
    .map((part) => new RegExp(`^${part}=(\\d+)$`, "m").exec(data)?.[1] ?? "?")
    .join(".");
}

/** NGHTTP2_VERSION from deps/nghttp2/lib/includes/nghttp2/nghttp2ver.h. */
function nghttp2Version(source: string): string {
  const header = fs.readFileSync(path.join(source, "deps/nghttp2/lib/includes/nghttp2/nghttp2ver.h"), "utf8");
  return /#define NGHTTP2_VERSION "([^"]+)"/.exec(header)?.[1] ?? "?";
}

/** ZLIB_VERSION from deps/zlib/zlib.h. */
function zlibVersion(source: string): string {
  const header = fs.readFileSync(path.join(source, "deps/zlib/zlib.h"), "utf8");
  return /#define ZLIB_VERSION "([^"]+)"/.exec(header)?.[1] ?? "?";
}

/** LLHTTP_VERSION_MAJOR.MINOR.PATCH from deps/llhttp/include/llhttp.h. */
function llhttpVersion(source: string): string {
  const header = fs.readFileSync(path.join(source, "deps/llhttp/include/llhttp.h"), "utf8");
  return ["MAJOR", "MINOR", "PATCH"]
    .map((part) => new RegExp(`#define LLHTTP_VERSION_${part} (\\d+)`).exec(header)?.[1] ?? "?")
    .join(".");
}

async function fetchTarball(into: string): Promise<string> {
  if (tarballArg !== undefined) return tarballArg;
  const file = path.join(into, path.basename(NODE_RELEASE.tarballUrl));
  const response = await fetch(NODE_RELEASE.tarballUrl);
  if (!response.ok) throw new Error(`GET ${NODE_RELEASE.tarballUrl}: ${response.status}`);
  fs.writeFileSync(file, new Uint8Array(await response.arrayBuffer()));
  return file;
}

function provenance(
  wasm: Uint8Array,
  tarballSha: string,
  sources: number,
  zlibVersion: string,
  llhttpVersion: string,
  nghttp2: { readonly version: string; readonly sources: number },
  openssl: { readonly version: string; readonly sources: number }
): string {
  return [
    "# node-native.wasm",
    "",
    "Built by `node packages/node-layer/scripts/build-native.ts`; `--check` rebuilds it and fails if the bytes differ.",
    "",
    `- sha256: ${sha256(wasm)}`,
    `- Size: ${wasm.byteLength} bytes`,
    `- Toolchain: Zig ${ZIG_VERSION} (\`zig build-exe -target wasm32-wasi -O ReleaseFast -fstrip\`, wasi-libc as Zig bundles it)`,
    `- C sources: ${sources} files from ${NODE_RELEASE.tarballUrl} (sha256 ${tarballSha}), unmodified:`,
    "  deps/zlib (Chromium's zlib " +
      zlibVersion +
      " fork, the CPU_NO_SIMD file set of zlib.gyp), deps/brotli (the brotli_sources of brotli.gyp),",
    "  deps/zstd (the zstd_sources of zstd.gyp), deps/llhttp (llhttp " +
      llhttpVersion +
      ", the llhttp_sources of llhttp.gyp),",
    "  compiled with " + DEFINES.map((define) => `-D${define}`).join(" ") + ".",
    `- nghttp2 ${nghttp2.version}: the ${nghttp2.sources} nghttp2_sources of deps/nghttp2/nghttp2.gyp from the same tarball, unmodified, with its`,
    "  lib/includes/config.h, compiled with " + NGHTTP2_DEFINES.map((define) => `-D${define}`).join(" ") + ".",
    `- OpenSSL ${openssl.version}: ${openssl.sources} libssl and libcrypto files from the same tarball's deps/openssl, unmodified, as the`,
    `  ${OPENSSL_ARCH} openssl.gypi lists them without the thread pool and QUIC, compiled with`,
    "  " + OPENSSL_DEFINES.map((define) => `-D${define}`).join(" ") + ".",
    "  Its configuration.h is that directory's without OPENSSL_THREADS and with " +
      OPENSSL_DISABLED.join(", ") +
      " defined,",
    "  and its dso_conf.h selects DSO_NONE;",
    "  both are written by the build. Its crypto/comp builds over the zlib, brotli, and zstd above, as openssl.gyp links them.",
    "  deps/ncrypto/ncrypto.cc (Node's OpenSSL wrapper) and engine.cc are compiled unmodified as C++20 with ncrypto.gyp's OpenSSL 3",
    "  defines: " + NCRYPTO_DEFINES.map((define) => `-D${define}`).join(" ") + ", and for engine.cc",
    "  " + NCRYPTO_ENGINE_DEFINES.map((define) => `-D${define}`).join(" ") + ".",
    "  src/node_root_certs.h (Node's bundled root store, Mozilla's list) is compiled in from the same tarball, unmodified.",
    "- Glue: `compression.c` (the compression contexts of Node's src/node_zlib.cc in C), `http_parser.c` (the parser state of",
    "  src/node_http_parser.cc in C), `http2.c` (the nghttp2 callbacks and submissions of src/node_http2.cc in C),",
    "  `crypto.zig` (hashes from the Zig standard library), and " + GLUE_CXX.map((file) => `\`${file}\``).join(", "),
    "  (the parts of Node's src/crypto/*.cc below V8, over ncrypto and OpenSSL; `glue.h` is what they share).",
    "- Build paths are mapped (`-ffile-prefix-map`): OpenSSL's sources to `..`, so its error records name `../deps/openssl/...` as",
    "  Node's own build (from out/) does; everything else to `.`. The artifact holds no host path.",
    "",
    "Licenses: zlib (zlib license), brotli (MIT), zstd (BSD-3-Clause), llhttp (MIT, deps/llhttp/LICENSE-MIT), nghttp2 (MIT,",
    "deps/nghttp2/COPYING), OpenSSL (Apache-2.0, deps/openssl/openssl/LICENSE.txt), Node.js and ncrypto (MIT), the Zig standard",
    "library, libc++, and wasi-libc (MIT; libc++ is Apache-2.0 WITH LLVM-exception).",
    "Their texts ship beside the vendored headers in `third_party/node` and in `third_party/node/LICENSE`; Zig's is at https://github.com/ziglang/zig/blob/master/LICENSE.",
    ""
  ].join("\n");
}

function verifyIntegrity(): void {
  const recorded = /^- sha256: ([0-9a-f]{64})$/m.exec(
    fs.readFileSync(path.join(nativeDir, "PROVENANCE.md"), "utf8")
  )?.[1];
  const actual = sha256(new Uint8Array(fs.readFileSync(wasmPath)));
  if (recorded !== actual)
    throw new Error(`node-native.wasm is ${actual}; PROVENANCE.md records ${recorded ?? "no hash"}`);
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
    if (tarballSha !== NODE_RELEASE.tarballSha256)
      throw new Error(`tarball sha256 ${tarballSha}, expected ${NODE_RELEASE.tarballSha256}`);
    const top = `node-${NODE_RELEASE.version}`;
    const deps = ["zlib", "brotli", "zstd", "llhttp", "nghttp2", "openssl", "ncrypto"].map(
      (dep) => `${top}/deps/${dep}`
    );
    execFileSync("tar", ["-xzf", tarball, "-C", work, ...deps, `${top}/src/node_root_certs.h`]);
    const source = path.join(work, top);
    const overlay = path.join(work, "openssl-overlay");
    opensslOverlay(source, overlay);
    const openssl = opensslSources(source);
    const sources = [
      ...ZLIB_SOURCES,
      ...gypSources(path.join(source, "deps/brotli/brotli.gyp"), "brotli_sources", "deps/brotli"),
      ...gypSources(path.join(source, "deps/zstd/zstd.gyp"), "zstd_sources", "deps/zstd"),
      ...LLHTTP_SOURCES
    ];
    const nghttp2 = gypSources(path.join(source, "deps/nghttp2/nghttp2.gyp"), "nghttp2_sources", "deps/nghttp2");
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
        "-cflags",
        `-ffile-prefix-map=${work}=.`,
        `-ffile-prefix-map=${nativeDir}=native`,
        "-w",
        ...NGHTTP2_DEFINES.map((define) => `-D${define}`),
        ...NGHTTP2_INCLUDES.map((dir) => `-I${path.join(source, dir)}`),
        "--",
        ...nghttp2.map((file) => path.join(source, file)),
        path.join(nativeDir, "http2.c"),
        "-cflags",
        // Node builds OpenSSL from out/, so its error records say ../deps/openssl/...; the same here.
        `-ffile-prefix-map=${source}=..`,
        `-ffile-prefix-map=${work}=.`,
        "-w",
        ...OPENSSL_DEFINES.map((define) => `-D${define}`),
        `-I${overlay}`,
        ...OPENSSL_INCLUDES.map((dir) => `-I${path.join(source, dir)}`),
        "--",
        ...openssl.map((file) => path.join(source, file)),
        ...[
          { defines: NCRYPTO_DEFINES, files: [path.join(source, "deps/ncrypto/ncrypto.cc")] },
          { defines: NCRYPTO_ENGINE_DEFINES, files: [path.join(source, "deps/ncrypto/engine.cc")] },
          { defines: GLUE_DEFINES, files: GLUE_CXX.map((file) => path.join(nativeDir, file)) }
        ].flatMap(({ defines, files }) => [
          "-cflags",
          `-ffile-prefix-map=${work}=.`,
          `-ffile-prefix-map=${nativeDir}=native`,
          ...CXX_FLAGS,
          ...defines.map((define) => `-D${define}`),
          "-Wno-deprecated-declarations",
          `-I${overlay}`,
          `-I${path.join(source, OPENSSL_ARCH, "include")}`,
          `-I${path.join(source, "deps/openssl/openssl/include")}`,
          `-I${path.join(source, "deps/ncrypto")}`,
          "--",
          ...files
        ]),
        "-lc++",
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
      if (sha256(committed) !== sha256(wasm))
        throw new Error(
          `node-native.wasm differs from a rebuild: committed ${sha256(committed)}, rebuilt ${sha256(wasm)}`
        );
      console.log(`node-native.wasm matches a rebuild: ${sha256(wasm)}`);
      return;
    }
    fs.writeFileSync(wasmPath, wasm);
    fs.writeFileSync(
      path.join(nativeDir, "PROVENANCE.md"),
      provenance(
        wasm,
        tarballSha,
        sources.length,
        zlibVersion(source),
        llhttpVersion(source),
        { version: nghttp2Version(source), sources: nghttp2.length },
        { version: opensslVersion(source), sources: openssl.length }
      )
    );
    console.log(`wrote ${path.relative(process.cwd(), wasmPath)}: ${wasm.byteLength} bytes, sha256 ${sha256(wasm)}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

await main();
