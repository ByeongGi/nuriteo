/**
 * The system call, container and terminal tests of the Linux Test Project, built for riscv64 Linux as static programs.
 * `pnpm build:ltp` fetches a pinned release and builds what is missing into
 * target/elf-fixtures/ltp: one program per test of `testcases/kernel/syscalls` and of
 * `testcases/kernel/containers` and `testcases/kernel/pty`, next to the helper programs some of them execute. The
 * tests of network namespaces that are shell scripts are copied there with LTP's shell library,
 * `testcases/lib`, whose own programs are built too.
 *
 * LTP's own make is not used. Its library (`lib/`, `libs/`) becomes one archive that every
 * program links against, and the `config.h` that `configure` would write is in this directory.
 * What to run comes from LTP itself: `runtest/syscalls`, `runtest/syscalls-ipc`, `runtest/pty` and
 * `runtest/containers` name each test, its program and its arguments.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TARGET, fetchChecked, zig } from "./toolchain.ts";

const RELEASE = "20260930";
const ARCHIVE = `ltp-full-${RELEASE}`;
const URL_ = `https://github.com/linux-test-project/ltp/releases/download/${RELEASE}/${ARCHIVE}.tar.xz`;
const SHA256 = "b9837481134fa6eabce91c2fba57d96695f81360468f83e11e6982584ad4d29d";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CONFIG = path.join(ROOT, "tooling/elf/ltp-config.h");
const SOURCE = path.join(ROOT, "target/elf-toolchain/ltp");
const SYSCALLS = path.join(SOURCE, "testcases/kernel/syscalls");
const CONTAINERS = path.join(SOURCE, "testcases/kernel/containers");
/** Of the tests of control groups, the directories of programs: the others are shell scripts for v1. */
const CONTROLLERS = path.join(SOURCE, "testcases/kernel/controllers");
const TERMINALS = path.join(SOURCE, "testcases/kernel/pty");
/** What a test that is a shell script loads and calls. */
const SHELL_LIBRARY = path.join(SOURCE, "testcases/lib");
/** The one program of it that needs a library besides LTP's, which only tests that are not built call. */
const SHELL_LEFT_OUT = "tst_run_shell";
/** The directories whose tests are scripts, among those that are built. */
const SCRIPTS: Readonly<Record<string, string>> = { lib: SHELL_LIBRARY, netns: path.join(CONTAINERS, "netns") };
const CONTROLLER_TESTS: ReadonlySet<string> = new Set(["cgroup", "memcg"]);
const OUT = path.join(ROOT, "target/elf-fixtures/ltp");
const CACHE = path.join(ROOT, "target/elf-toolchain/zig-cache");

/** The flags of LTP's config.mk, without warnings and debug information. */
const CFLAGS = [
  "-target",
  TARGET,
  "-std=gnu99",
  "-O2",
  "-fno-strict-aliasing",
  // zig's cc traps on undefined behavior by default; the suite is built as gcc builds it.
  "-fno-sanitize=undefined",
  "-w",
  // A test prints the file and line of each result; from the source's root, not this machine's.
  `-fmacro-prefix-map=${SOURCE}/=`,
  "-I",
  path.join(SOURCE, "include"),
  "-I",
  path.join(SOURCE, "include/old"),
  // Headers the directories share: queues, and the calls with 16-bit ids, which are the usual ones here.
  "-I",
  path.join(SYSCALLS, "utils")
];

/** What a directory's Makefile adds for its programs. */
const DIRECTORY_FLAGS: Readonly<Record<string, readonly string[]>> = {
  bpf: ["-D_GNU_SOURCE"],
  close_range: ["-D_GNU_SOURCE"],
  fcntl: ["-D_GNU_SOURCE", "-D_LARGEFILE64_SOURCE"],
  getrlimit: ["-D_LARGEFILE64_SOURCE"],
  mallinfo2: ["-I", path.join(SYSCALLS, "mallinfo")],
  mount: ["-D_GNU_SOURCE"],
  mprotect: ["-falign-functions=64"],
  pkeys: ["-falign-functions=64"],
  sethostname: ["-DTEST_SETHOSTNAME"],
  sigaction: ["-DGLIBC_SIGACTION_BUG=1", "-D_GNU_SOURCE"],
  sigpending: ["-DTEST_SIGPENDING"],
  timer_create: ["-D_GNU_SOURCE"],
  timer_delete: ["-D_GNU_SOURCE"],
  timer_settime: ["-D_GNU_SOURCE"],
  uname: ["-D_GNU_SOURCE"]
};
/** The helpers for System V IPC exist twice under `libs/`, with the same names: which one a program has. */
const OLD_IPC = new Set(["semctl06"]);
const LIBRARIES: Readonly<Record<string, readonly string[]>> = {
  ltp: ["lib", "libs/sigwait", "libs/swap", "libs/vdso"],
  ipc: ["libs/ipc"],
  newipc: ["libs/newipc"]
};
/** Files a directory's programs share: linked into each of them, and no programs themselves. */
const DIRECTORY_COMMON: Readonly<Record<string, readonly string[]>> = {
  bpf: ["bpf_common"],
  memfd_create: ["memfd_create_common"]
};

/**
 * Directories that are left out, by the reason. Everything else is built, and a test that finds
 * out by itself that it does not apply says so (TCONF).
 */
export const LEFT_OUT: Readonly<Record<string, readonly string[]>> = {
  "loads kernel modules": ["delete_module", "finit_module", "init_module"],
  "places memory on NUMA nodes, which one memory does not have, and needs libnuma": [
    "get_mempolicy",
    "mbind",
    "migrate_pages",
    "move_pages",
    "set_mempolicy"
  ]
};
const leftOut = new Set(Object.values(LEFT_OUT).flat());

/** Programs that use what glibc has and musl does not: `addseverity`, and the inside of its `sigevent`. */
export const NOT_BUILT: ReadonlySet<string> = new Set(["fmtmsg01", "timer_create01", "timer_create03"]);

export type LtpTest = {
  /** Its directory and its name in LTP's list: `open/open01`. */
  readonly name: string;
  /** The program's name in `LTP_BIN`, and the arguments LTP's list gives it. */
  readonly program: string;
  readonly args: readonly string[];
};

/** Where the programs are built, tests and helpers. */
export const LTP_BIN = path.join(OUT, "bin");

function run(command: string, args: readonly string[], cwd?: string): void {
  const ran = spawnSync(command, [...args], { cwd, encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${ran.stderr}`);
}

/** Fetches and prepares the source when it is not there; `VERSION` is written last. */
function source(): void {
  const version = path.join(SOURCE, "lib/ltp-version.h");
  const wanted = `#define LTP_VERSION "${RELEASE}"\n`;
  // A source that is there from before some of these were built lacks them.
  const complete = [version, CONTAINERS, CONTROLLERS, TERMINALS, SHELL_LIBRARY].every((at) => fs.existsSync(at));
  if (!complete || fs.readFileSync(version, "utf8") !== wanted) {
    fs.rmSync(SOURCE, { recursive: true, force: true });
    fs.mkdirSync(SOURCE, { recursive: true });
    const archive = path.join(SOURCE, `${ARCHIVE}.tar.xz`);
    fetchChecked(URL_, archive, SHA256);
    const tests = ["syscalls", "containers", "controllers", "pty"].map((name) => `testcases/kernel/${name}`);
    const members = ["include", "lib", "libs", "runtest", "testcases/lib", ...tests];
    run("tar", ["-xJf", archive, "-C", SOURCE, "--strip-components=1", ...members.map((name) => `${ARCHIVE}/${name}`)]);
    fs.rmSync(archive);
    // The numbers of system calls, put together from the release's own lists, as configure does.
    run("sh", ["./generate_syscalls.sh", "../syscalls.h"], path.join(SOURCE, "include/lapi/syscalls"));
    fs.writeFileSync(version, wanted);
  }
  fs.copyFileSync(CONFIG, path.join(SOURCE, "include/config.h"));
}

type Program = { readonly name: string; readonly directory: string; readonly sources: readonly string[] };

/** The programs of the directories that are built, by name; LTP installs them all in one directory. */
function programs(): Map<string, Program> {
  const found = new Map<string, Program>();
  const add = (directory: string, name: string, files: readonly string[]): void => {
    const common = (DIRECTORY_COMMON[directory] ?? []).map((file) => path.join(SYSCALLS, directory, `${file}.c`));
    found.set(name, { name, directory, sources: [...files, ...common] });
  };
  for (const parent of [SYSCALLS, CONTAINERS, CONTROLLERS]) {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || leftOut.has(entry.name) || entry.name === "nftw") continue;
      if (parent === CONTROLLERS && !CONTROLLER_TESTS.has(entry.name)) continue;
      for (const file of fs.readdirSync(path.join(parent, entry.name))) {
        const name = path.basename(file, ".c");
        if (!file.endsWith(".c") || (DIRECTORY_COMMON[entry.name] ?? []).includes(name)) continue;
        add(entry.name, name, [path.join(parent, entry.name, file)]);
      }
    }
  }
  for (const file of fs.readdirSync(TERMINALS).filter((name) => name.endsWith(".c")))
    add("pty", path.basename(file, ".c"), [path.join(TERMINALS, file)]);
  for (const file of fs.readdirSync(SHELL_LIBRARY)) {
    const name = path.basename(file, ".c");
    if (file.endsWith(".c") && name !== SHELL_LEFT_OUT) add("lib", name, [path.join(SHELL_LIBRARY, file)]);
  }
  // Two directories whose programs are not one file each.
  const nftw = ["nftw", "tools", "test_func", "test", "lib"];
  add(
    "nftw",
    "nftw01",
    nftw.map((file) => path.join(SYSCALLS, "nftw", `${file}.c`))
  );
  for (const number of ["01", "02", "03"])
    add("sethostname", `sethostname${number}`, [path.join(SYSCALLS, "setdomainname", `setdomainname${number}.c`)]);
  return found;
}

/** The shell scripts there are, tests and what they load: the directory and the file of each, by name. */
function scripts(): Map<string, { readonly directory: string; readonly file: string }> {
  return new Map(
    Object.entries(SCRIPTS).flatMap(([directory, at]) =>
      fs
        .readdirSync(at)
        .filter((name) => name.endsWith(".sh"))
        .map((name) => [name, { directory, file: path.join(at, name) }] as const)
    )
  );
}

/**
 * The tests of LTP's lists whose program is one of ours, in the lists' order, built or not. The
 * `_64` and `_16` variants are not: with 64-bit offsets and 32-bit ids they are the same test.
 */
export function ltpTests(): LtpTest[] {
  source();
  const known = new Map<string, { readonly directory: string }>([...programs(), ...scripts()]);
  const tests = new Map<string, LtpTest>();
  for (const list of ["syscalls", "syscalls-ipc", "containers", "controllers", "pty"]) {
    for (const line of fs.readFileSync(path.join(SOURCE, "runtest", list), "utf8").split("\n")) {
      const [tag, program, ...args] = line.trim().split(/\s+/u);
      if (tag === undefined || program === undefined || tag.startsWith("#")) continue;
      const directory = known.get(program)?.directory;
      if (directory === undefined) continue;
      const name = `${directory}/${tag}`;
      tests.set(name, { name, program, args });
    }
  }
  return [...tests.values()];
}

/** The programs and scripts of each directory that no list names: what its tests execute. Those of `lib` are for scripts. */
export function ltpHelpers(): ReadonlyMap<string, readonly string[]> {
  const tests = new Set(ltpTests().map(({ program }) => program));
  const helpers = new Map<string, string[]>();
  const all = [...programs().values(), ...[...scripts()].map(([name, { directory }]) => ({ name, directory }))];
  for (const { name, directory } of all) {
    if (!tests.has(name)) helpers.set(directory, [...(helpers.get(directory) ?? []), name]);
  }
  return helpers;
}

function zigCc(args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(zig(), ["cc", ...args], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ZIG_GLOBAL_CACHE_DIR: CACHE, ZIG_LOCAL_CACHE_DIR: CACHE }
    });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
    child.on("close", (code) => resolve(code === 0 ? undefined : errors));
  });
}

/** Runs `jobs` a few at a time: zig is one process per program. */
async function pool<T>(items: readonly T[], job: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await job(item);
  };
  await Promise.all(Array.from({ length: Math.max(2, os.availableParallelism() - 2) }, worker));
}

/** LTP's library and the helper libraries under `libs/`, as the archives of `LIBRARIES`. */
async function buildLibraries(): Promise<void> {
  for (const [library, directories] of Object.entries(LIBRARIES)) {
    const archive = path.join(OUT, `lib${library}.a`);
    if (fs.existsSync(archive)) continue;
    const objects = path.join(OUT, library);
    fs.mkdirSync(objects, { recursive: true });
    const files = directories.flatMap((directory) =>
      fs
        .readdirSync(path.join(SOURCE, directory))
        .filter((file) => file.endsWith(".c"))
        .map((file) => ({
          from: path.join(SOURCE, directory, file),
          to: path.join(objects, `${path.basename(file, ".c")}.o`)
        }))
    );
    await pool(files, async ({ from, to }) => {
      const errors = await zigCc([...CFLAGS, "-DLTPLIB", "-I", path.join(SOURCE, "lib"), "-c", from, "-o", to]);
      if (errors !== undefined) throw new Error(`LTP's ${path.relative(SOURCE, from)} did not compile:\n${errors}`);
    });
    run(zig(), ["ar", "rcs", archive, ...files.map(({ to }) => to)]);
  }
}

/** Builds every program that is not built yet; returns the tests that have theirs, and what the compiler refused. */
export async function buildLtp(): Promise<{
  readonly tests: LtpTest[];
  readonly refused: ReadonlyMap<string, string>;
}> {
  const tests = ltpTests();
  await buildLibraries();
  fs.mkdirSync(LTP_BIN, { recursive: true });
  for (const [name, { file }] of scripts()) fs.copyFileSync(file, path.join(LTP_BIN, name));
  const refused = new Map<string, string>();
  await pool(
    [...programs().values()].filter(({ name }) => !NOT_BUILT.has(name) && !fs.existsSync(path.join(LTP_BIN, name))),
    async ({ name, directory, sources }) => {
      const errors = await zigCc([
        ...CFLAGS,
        ...(DIRECTORY_FLAGS[directory] ?? []),
        "-static",
        "-s",
        ...sources,
        path.join(OUT, OLD_IPC.has(name) ? "libipc.a" : "libnewipc.a"),
        path.join(OUT, "libltp.a"),
        "-lm",
        "-o",
        path.join(LTP_BIN, name)
      ]);
      if (errors !== undefined) refused.set(name, errors);
    }
  );
  return { tests: tests.filter(({ program }) => !NOT_BUILT.has(program)), refused };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const started = performance.now();
  const { tests, refused } = await buildLtp();
  for (const [name, errors] of refused) console.log(`not built: ${name}\n${errors.split("\n").slice(0, 6).join("\n")}`);
  if (refused.size > 0) process.exitCode = 1;
  console.log(`${tests.length} LTP tests in ${LTP_BIN} (${Math.round((performance.now() - started) / 1000)} s)`);
}
