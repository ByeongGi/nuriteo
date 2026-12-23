/**
 * The C toolchain for the WebAssembly Linux Interface: the clang of wasi-sdk, which knows the
 * target `wasm32-unknown-linux-muslwali`, and a sysroot built from wali-musl at a pinned commit
 * with this directory's patch. Everything lands in target/wali-toolchain. `NURITEO_WASI_SDK`
 * names an unpacked wasi-sdk to use instead of fetching one (about 180 MB).
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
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

const WALI_MUSL = "https://github.com/arjunr2/wali-musl.git";
/** A commit is its own checksum: git refuses content that does not hash to it. */
const WALI_MUSL_COMMIT = "243ec00c3ffb910375db487d7eb24ea76d1e2c9f";
/**
 * What this directory changes in wali-musl.
 * - exit: `_start` ends the process without `exit()`, so buffered stdio is lost when `main`
 *   returns. The patch sends it through `exit()`.
 * - spawn: `posix_spawn` clones the process and runs the file actions in the child. A wasm
 *   instance cannot be cloned, so the patch hands them to the kernel's spawn call instead
 *   (`wali.SYS_nuriteo_spawn`). `system` and `popen` are built on it.
 * - setjmp: `setjmp` and `longjmp` are imports, and an engine cannot unwind a wasm stack for
 *   an import. The patch makes them plain functions for the compiler to lower to wasm
 *   exceptions (`SJLJ`) and adds the runtime that lowering calls.
 * - fork: `fork` and `vfork` become a macro around `setjmp`. The child runs on in the parent's
 *   instance; its `execve` or `_exit` has the host start a real process and jumps back, so
 *   fork returns the pid in the parent (`wali.SYS_nuriteo_fork`, `SYS_nuriteo_fork_exit`).
 */
const PATCHES = ["exit", "spawn", "setjmp", "fork"].map((name) =>
  fileURLToPath(new URL(`./wali-musl-${name}.patch`, import.meta.url))
);

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOOLCHAIN = path.join(ROOT, "target/wali-toolchain");
/** Lowers `setjmp` and `longjmp` to wasm exceptions; libc and every program are built with it. */
export const SJLJ = ["-mexception-handling", "-mllvm", "-wasm-enable-sjlj"];
/** clang's name for WALI: wasm32 with a 64-bit `long`. */
export const TARGET = "wasm32-unknown-linux-muslwali";

function run(command: string, args: readonly string[], cwd?: string): void {
  const ran = spawnSync(command, [...args], { stdio: ["ignore", "inherit", "inherit"], cwd });
  if (ran.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${ran.status}`);
}

/** The directory of an unpacked wasi-sdk, fetched and checked first when it is not there. */
export function wasiSdk(): string {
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

/** The sysroot's directory, named by the commit and the patches it was built from. */
function sysrootPath(): string {
  const hash = crypto.createHash("sha256");
  for (const file of PATCHES) hash.update(fs.readFileSync(file));
  const patch = hash.digest("hex").slice(0, 8);
  return path.join(TOOLCHAIN, `sysroot-${WALI_MUSL_COMMIT.slice(0, 12)}-${patch}`);
}

/** wali-musl's headers and libc.a, built first when they are not there (about ten seconds). */
export function sysroot(): string {
  const out = sysrootPath();
  if (fs.existsSync(path.join(out, "lib/libc.a"))) return out;
  const sdk = wasiSdk();
  const source = path.join(TOOLCHAIN, "wali-musl");
  fs.rmSync(source, { recursive: true, force: true });
  fs.mkdirSync(source, { recursive: true });
  run("git", ["init", "-q"], source);
  run("git", ["fetch", "-q", "--depth", "1", WALI_MUSL, WALI_MUSL_COMMIT], source);
  run("git", ["checkout", "-q", "FETCH_HEAD"], source);
  run("git", ["apply", ...PATCHES], source);
  // The sysroot is built aside and renamed, so a build that stops halfway leaves none.
  const staging = `${out}.partial`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.writeFileSync(
    path.join(source, "config.mak"),
    [
      "SHARED_LIBS =",
      `COMPILER_BIN = ${path.join(sdk, "bin")}`,
      "AR = $(COMPILER_BIN)/$(CROSS_COMPILE)ar",
      "RANLIB = $(COMPILER_BIN)/$(CROSS_COMPILE)ranlib",
      "CC = $(COMPILER_BIN)/clang",
      "ARCH = wasm32",
      "CROSS_COMPILE = llvm-",
      `CFLAGS += ${SJLJ.join(" ")}`,
      `prefix = ${staging}`,
      `bindir = ${staging}/bin`,
      ""
    ].join("\n")
  );
  const made = spawnSync("make", [`-j${os.availableParallelism()}`, "install"], {
    cwd: source,
    encoding: "utf8",
    // The build prints a megabyte of warnings, past the default limit.
    maxBuffer: 1 << 28
  });
  if (made.status !== 0) {
    // The output is thousands of lines of warnings; the log keeps it all and the error names what failed.
    const log = path.join(TOOLCHAIN, "wali-musl-build.log");
    fs.writeFileSync(log, `${made.stdout}\n${made.stderr}`);
    const errors = made.stderr.split("\n").filter((line) => /error|\*\*\*/.test(line));
    throw new Error(`building wali-musl failed (${log})\n${made.error?.message ?? errors.slice(0, 20).join("\n")}`);
  }
  fs.renameSync(staging, out);
  return out;
}

/** compiler-rt's builtins use fixed-width types, so the WASI threads build serves this target. */
export const BUILTINS = (sdk: string): string =>
  path.join(sdk, "lib/clang/23/lib/wasm32-unknown-wasip1-threads/libclang_rt.builtins.a");

/**
 * Compiles C `sources` into the WALI program `out`. With `libc`, links wali-musl's startup code
 * and libc; without, the program has no libc and exports its own `_start`.
 */
export function compileWali(sources: readonly string[], out: string, options: { readonly libc: boolean }): void {
  const sdk = wasiSdk();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const root = options.libc ? sysroot() : undefined;
  run(path.join(sdk, "bin/clang"), [
    `--target=${TARGET}`,
    "-O1",
    "-Wall",
    "-Werror",
    // What wali-musl is built with: threads' features and a shared memory.
    "-matomics",
    "-mbulk-memory",
    // The driver looks for crt1.o and the builtins under names this sysroot and SDK do not use.
    "-nostdlib",
    ...(root === undefined
      ? ["-ffreestanding", "-fno-builtin", "-Wl,--no-entry"]
      : [...SJLJ, `--sysroot=${root}`, path.join(root, "lib/crt1.o")]),
    ...sources,
    ...(root === undefined ? [] : [`-L${path.join(root, "lib")}`, "-lc", BUILTINS(sdk)]),
    "-Wl,--shared-memory",
    "-Wl,--max-memory=2147483648",
    // A thread is a second instance on the first one's memory, so the memory is the host's to give.
    ...(root === undefined ? [] : ["-Xlinker", "--import-memory=wali,memory"]),
    // A signal handler is a function table index, so the host needs the table.
    "-Wl,--export-table",
    "-o",
    out
  ]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(`${wasiSdk()}\n${sysroot()}`);
