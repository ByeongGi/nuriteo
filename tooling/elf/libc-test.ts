/**
 * libc-test, the test suite musl is held to, built for riscv64 Linux as static programs: one
 * per test of its `functional`, `regression` and `math` directories. A test passes when it
 * exits 0; it prints what failed. `pnpm build:libc-test` fetches the source at a pinned commit
 * and builds what is missing into target/elf-fixtures/libc-test.
 *
 * Not built: the tests that load a shared object of their own (`dlopen`, `tls_*_dso`), and
 * `api`, which checks headers at compile time and runs nothing.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TARGET, zig } from "./toolchain.ts";

const REPOSITORY = "https://repo.or.cz/libc-test.git";
/** The commit is the check: git names content by its hash. */
const COMMIT = "63e36e934e8f2bedf645303a90b64098e2af6c8f";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SOURCE = path.join(ROOT, "target/elf-toolchain/libc-test");
const OUT = path.join(ROOT, "target/elf-fixtures/libc-test");
const CACHE = path.join(ROOT, "target/elf-toolchain/zig-cache");
export const SUITES = ["functional", "regression", "math"] as const;

/** The flags of libc-test's own config.mak.def, without warnings and debug information. */
const CFLAGS = [
  "-target",
  TARGET,
  "-std=c99",
  "-D_POSIX_C_SOURCE=200809L",
  "-fno-builtin",
  "-frounding-math",
  // zig's cc traps on undefined behavior when it does not optimize; the suite is built as gcc builds it.
  "-fno-sanitize=undefined",
  "-w"
];
/** Tests with a `.mk` of their own: each needs a shared object, or is one. */
const NEEDS_SHARED_OBJECT = /(^|_)(dlopen|dso)($|_)|^tls_(align|init)$|^tls_get_new-dtv$/u;

function git(args: readonly string[]): string {
  const ran = spawnSync("git", ["-C", SOURCE, ...args], { encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${ran.stderr}`);
  return ran.stdout.trim();
}

/** The source at `COMMIT`, fetched first when it is not there. */
function source(): string {
  const has = fs.existsSync(path.join(SOURCE, ".git")) && git(["rev-parse", "HEAD"]) === COMMIT;
  if (!has) {
    fs.rmSync(SOURCE, { recursive: true, force: true });
    fs.mkdirSync(SOURCE, { recursive: true });
    git(["init", "-q", "."]);
    git(["fetch", "-q", "--depth=1", REPOSITORY, COMMIT]);
    git(["-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"]);
    if (git(["rev-parse", "HEAD"]) !== COMMIT) throw new Error(`libc-test is not at ${COMMIT}`);
  }
  return SOURCE;
}

export type LibcTest = { readonly name: string; readonly file: string };

/** The tests of the suites in name order: `functional/argv` and its program, built or not. */
export function libcTests(): LibcTest[] {
  const root = source();
  return SUITES.flatMap((suite) =>
    fs
      .readdirSync(path.join(root, "src", suite))
      .filter((file) => file.endsWith(".c"))
      .map((file) => file.slice(0, -2))
      .filter((test) => !NEEDS_SHARED_OBJECT.test(test))
      .sort()
      .map((test) => ({ name: `${suite}/${test}`, file: path.join(OUT, suite, test) }))
  );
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

/** Runs `jobs` a few at a time: zig is one process per file. */
async function pool<T>(items: readonly T[], job: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await job(item);
  };
  await Promise.all(Array.from({ length: Math.max(2, os.availableParallelism() - 2) }, worker));
}

/** Builds every test that is not built yet; returns them with the ones the compiler refused. */
export async function buildLibcTests(): Promise<{ readonly tests: LibcTest[]; readonly refused: Map<string, string> }> {
  const root = source();
  const common = path.join(root, "src/common");
  const objects = path.join(OUT, "common");
  fs.mkdirSync(objects, { recursive: true });
  const include = ["-I", common];
  const library = fs
    .readdirSync(common)
    .filter((file) => file.endsWith(".c") && file !== "runtest.c")
    .map((file) => ({ from: path.join(common, file), to: path.join(objects, `${file.slice(0, -2)}.o`) }));
  await pool(
    library.filter(({ to }) => !fs.existsSync(to)),
    async ({ from, to }) => {
      const errors = await zigCc([...CFLAGS, ...include, "-c", from, "-o", to]);
      if (errors !== undefined) throw new Error(`libc-test's ${path.basename(from)} did not compile:\n${errors}`);
    }
  );
  const tests = libcTests();
  const refused = new Map<string, string>();
  await pool(
    tests.filter(({ file }) => !fs.existsSync(file)),
    async ({ name, file }) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const errors = await zigCc([
        ...CFLAGS,
        ...include,
        "-static",
        path.join(root, "src", `${name}.c`),
        ...library.map(({ to }) => to),
        "-lm",
        "-o",
        file
      ]);
      if (errors !== undefined) refused.set(name, errors);
    }
  );
  return { tests: tests.filter(({ name }) => !refused.has(name)), refused };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const started = performance.now();
  const { tests, refused } = await buildLibcTests();
  for (const [name, errors] of refused) console.log(`not built: ${name}\n${errors.split("\n").slice(0, 6).join("\n")}`);
  console.log(`${tests.length} libc-test programs in ${OUT} (${Math.round((performance.now() - started) / 1000)} s)`);
}
