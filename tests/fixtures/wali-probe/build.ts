/**
 * Builds `probe.c` for the WebAssembly Linux Interface with the clang of wasi-sdk, the LLVM
 * release that knows the target `wasm32-unknown-linux-muslwali`. `pnpm build:wali-probe` fetches
 * that release (about 180 MB, pinned by its SHA-256) into target/wali-toolchain and compiles;
 * `NURITEO_WASI_SDK` names an unpacked copy to use instead. Tests call `requireProbe`.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WASI_SDK = "34";
const ARCHIVES: Readonly<Record<string, { readonly name: string; readonly sha256: string }>> = {
  "darwin-arm64": {
    name: "arm64-macos",
    sha256: "9c59398106b417f8f14913380fdf0097a8cc0ff4af9eb3ce0065a859e88d49e9"
  },
  "darwin-x64": {
    name: "x86_64-macos",
    sha256: "87d27fa8adc68dee59bfbf2e22a6d34ef717c34d6bf1d8af2a56fc929d9ce0eb"
  },
  "linux-arm64": {
    name: "arm64-linux",
    sha256: "f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971"
  },
  "linux-x64": {
    name: "x86_64-linux",
    sha256: "b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4"
  }
};

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE = fileURLToPath(new URL("./probe.c", import.meta.url));
const TOOLCHAIN = path.join(ROOT, "target/wali-toolchain");
const PROBE = path.join(ROOT, "target/wali-fixtures/probe.wasm");
/** clang's name for WALI: wasm32 with a 64-bit `long`. */
const TARGET = "wasm32-unknown-linux-muslwali";

function run(command: string, args: readonly string[]): void {
  const ran = spawnSync(command, [...args], { stdio: "inherit" });
  if (ran.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${ran.status}`);
}

/** The directory of an unpacked wasi-sdk, fetched and checked first when it is not there. */
function wasiSdk(): string {
  const given = process.env["NURITEO_WASI_SDK"];
  if (given !== undefined) return given;
  const archive = ARCHIVES[`${process.platform}-${process.arch}`];
  if (archive === undefined) throw new Error(`no wasi-sdk ${WASI_SDK} for ${process.platform}-${process.arch}`);
  const name = `wasi-sdk-${WASI_SDK}.0-${archive.name}`;
  const sdk = path.join(TOOLCHAIN, name);
  if (fs.existsSync(path.join(sdk, "bin/clang"))) return sdk;
  fs.mkdirSync(TOOLCHAIN, { recursive: true });
  const tarball = path.join(TOOLCHAIN, `${name}.tar.gz`);
  run("curl", [
    "-fsSL",
    "-o",
    tarball,
    `https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${WASI_SDK}/${name}.tar.gz`
  ]);
  const digest = crypto.createHash("sha256").update(fs.readFileSync(tarball)).digest("hex");
  if (digest !== archive.sha256) {
    fs.rmSync(tarball);
    throw new Error(`${name}.tar.gz has SHA-256 ${digest}, expected ${archive.sha256}`);
  }
  run("tar", ["-xzf", tarball, "-C", TOOLCHAIN]);
  fs.rmSync(tarball);
  return sdk;
}

/** Compiles the probe unless it is newer than its source. */
export function buildProbe(): string {
  const built = findProbe();
  if (built !== undefined) return built;
  fs.mkdirSync(path.dirname(PROBE), { recursive: true });
  run(path.join(wasiSdk(), "bin/clang"), [
    `--target=${TARGET}`,
    "-O1",
    "-Wall",
    "-Werror",
    "-nostdlib",
    "-ffreestanding",
    "-fno-builtin",
    // What wali-musl programs are built with: threads' features and a shared memory.
    "-matomics",
    "-mbulk-memory",
    "-Wl,--no-entry",
    "-Wl,--shared-memory",
    "-Wl,--max-memory=2147483648",
    // A signal handler is a function table index, so the host needs the table.
    "-Wl,--export-table",
    SOURCE,
    "-o",
    PROBE
  ]);
  return PROBE;
}

/** The built probe, or undefined when it is missing or older than its source. */
export function findProbe(): string | undefined {
  return fs.existsSync(PROBE) && fs.statSync(PROBE).mtimeMs >= fs.statSync(SOURCE).mtimeMs ? PROBE : undefined;
}

/** The built probe; a missing or stale one fails with the command that builds it. */
export function requireProbe(): string {
  const found = findProbe();
  if (found === undefined) throw new Error(`${PROBE} is missing or older than probe.c; run pnpm build:wali-probe`);
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(buildProbe());
