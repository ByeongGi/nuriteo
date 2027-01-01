/**
 * liburing's own test suite, built for riscv64 Linux as static programs. `pnpm build:liburing`
 * fetches a pinned release and builds what is missing into target/elf-fixtures/liburing: one
 * program per test.
 *
 * liburing's own make is not used. The library becomes one archive that every program links
 * against, and the headers that `configure` would write are written here: the target has all
 * it looks for.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TARGET, fetchChecked, zig } from "./toolchain.ts";

const [MAJOR, MINOR] = [2, 9];
const RELEASE = `liburing-${MAJOR}.${MINOR}`;
const URL_ = `https://github.com/axboe/liburing/archive/refs/tags/${RELEASE}.tar.gz`;
const SHA256 = "897b1153b55543e8b92a5a3eb9b906537a5fedcf8afaf241f8b8787940c79f8d";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SOURCE = path.join(ROOT, "target/elf-toolchain/liburing");
const OUT = path.join(ROOT, "target/elf-fixtures/liburing");
const CACHE = path.join(ROOT, "target/elf-toolchain/zig-cache");
/** Written last, when the source is ready to build. */
const CONFIG = path.join(SOURCE, "config-host.h");

const CFLAGS = [
  "-target",
  TARGET,
  "-O2",
  "-fno-strict-aliasing",
  // zig's cc traps on undefined behavior by default; the suite is built as gcc builds it.
  "-fno-sanitize=undefined",
  "-w",
  "-D_GNU_SOURCE",
  "-D__SANE_USERSPACE_TYPES__",
  "-D_LARGEFILE_SOURCE",
  "-D_FILE_OFFSET_BITS=64",
  // A test prints the file and line of a failure; from the source's root, not this machine's.
  `-fmacro-prefix-map=${SOURCE}/=`,
  "-include",
  CONFIG,
  "-I",
  path.join(SOURCE, "src/include")
];

/** What `configure` finds on this target. */
const HEADERS: Readonly<Record<string, string>> = {
  "src/include/liburing/io_uring_version.h": `#ifndef LIBURING_VERSION_H
#define LIBURING_VERSION_H
#define IO_URING_VERSION_MAJOR ${MAJOR}
#define IO_URING_VERSION_MINOR ${MINOR}
#endif
`,
  "src/include/liburing/compat.h": `#ifndef LIBURING_COMPAT_H
#define LIBURING_COMPAT_H
#include <linux/time_types.h>
#define UAPI_LINUX_IO_URING_H_SKIP_LINUX_TIME_TYPES_H 1
#include <linux/openat2.h>
#include <sys/stat.h>
#include <linux/futex.h>
#include <linux/blkdev.h>
#endif
`,
  "config-host.h": `#define CONFIG_HAVE_KERNEL_RWF_T
#define CONFIG_HAVE_KERNEL_TIMESPEC
#define CONFIG_HAVE_OPEN_HOW
#define CONFIG_HAVE_STATX
#define CONFIG_HAVE_GLIBC_STATX
#define CONFIG_HAVE_UCONTEXT
#define CONFIG_HAVE_NVME_URING
#define CONFIG_HAVE_FANOTIFY
#define CONFIG_HAVE_FUTEXV
`
};

/** No tests: what the others share, and the one that is built against a liburing without a libc. */
const NO_TESTS: ReadonlySet<string> = new Set(["helpers", "nolibc"]);

/** Where the programs are built. */
export const LIBURING_BIN = path.join(OUT, "bin");

function run(command: string, args: readonly string[]): void {
  const ran = spawnSync(command, [...args], { encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${ran.stderr}`);
}

/** Fetches and prepares the source when it is not there. */
function source(): void {
  if (fs.existsSync(CONFIG)) return;
  fs.rmSync(SOURCE, { recursive: true, force: true });
  fs.mkdirSync(SOURCE, { recursive: true });
  const archive = path.join(SOURCE, `${RELEASE}.tar.gz`);
  fetchChecked(URL_, archive, SHA256);
  const members = ["src", "test"].map((name) => `liburing-${RELEASE}/${name}`);
  run("tar", ["-xzf", archive, "-C", SOURCE, "--strip-components=1", ...members]);
  fs.rmSync(archive);
  for (const [file, text] of Object.entries(HEADERS)) fs.writeFileSync(path.join(SOURCE, file), text);
}

/** The names of the tests, built or not. */
export function liburingTests(): string[] {
  source();
  return fs
    .readdirSync(path.join(SOURCE, "test"))
    .filter((file) => file.endsWith(".c"))
    .map((file) => path.basename(file, ".c"))
    .filter((name) => !NO_TESTS.has(name))
    .sort();
}

function zigCc(args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(zig(), ["cc", ...CFLAGS, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ZIG_GLOBAL_CACHE_DIR: CACHE, ZIG_LOCAL_CACHE_DIR: CACHE }
    });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
    child.on("close", (code) => resolve(code === 0 ? undefined : errors));
  });
}

/** Builds every program that is not built yet; returns what the compiler refused. */
export async function buildLiburing(): Promise<ReadonlyMap<string, string>> {
  const tests = liburingTests();
  fs.mkdirSync(LIBURING_BIN, { recursive: true });
  const archive = path.join(OUT, "liburing.a");
  if (!fs.existsSync(archive)) {
    const objects: string[] = [];
    for (const name of ["setup", "queue", "register", "syscall", "version"]) {
      const object = path.join(OUT, `${name}.o`);
      const errors = await zigCc(["-DLIBURING_INTERNAL", "-c", path.join(SOURCE, `src/${name}.c`), "-o", object]);
      if (errors !== undefined) throw new Error(`liburing's ${name}.c did not compile:\n${errors}`);
      objects.push(object);
    }
    run(zig(), ["ar", "rcs", archive, ...objects]);
  }
  const refused = new Map<string, string>();
  const queue = tests.filter((name) => !fs.existsSync(path.join(LIBURING_BIN, name)));
  // A few at a time: zig is one process per program.
  const worker = async (): Promise<void> => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      const files = [name, "helpers"].map((file) => path.join(SOURCE, "test", `${file}.c`));
      const to = path.join(LIBURING_BIN, name);
      const errors = await zigCc(["-DLIBURING_BUILD_TEST", "-static", "-s", ...files, archive, "-o", to]);
      if (errors !== undefined) refused.set(name, errors);
    }
  };
  await Promise.all(Array.from({ length: Math.max(2, os.availableParallelism() - 2) }, worker));
  return refused;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const started = performance.now();
  const refused = await buildLiburing();
  for (const [name, errors] of refused) console.log(`not built: ${name}\n${errors.split("\n").slice(0, 6).join("\n")}`);
  if (refused.size > 0) process.exitCode = 1;
  const built = liburingTests().length - refused.size;
  console.log(`${built} liburing tests in ${LIBURING_BIN} (${Math.round((performance.now() - started) / 1000)} s)`);
}
