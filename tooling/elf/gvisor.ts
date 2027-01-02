/**
 * gVisor's system call tests (`test/syscalls/linux`), built for riscv64 Linux as static programs.
 * `pnpm build:gvisor` fetches pinned releases of gVisor, googletest and abseil and builds what is
 * missing into target/elf-fixtures/gvisor: one program per test, next to the programs some of
 * them execute.
 *
 * Bazel is not used. What a test is made of is read from gVisor's own BUILD files, whose rules
 * for these programs are plain lists. googletest and abseil become one archive each.
 *
 * The tests are written for glibc on x86-64 and arm64, and built here with musl for riscv64. What
 * musl does not declare is in tooling/elf/gvisor-shim, whose headers come first; the few sources
 * that have to know the architecture learn riscv64 in tooling/elf/gvisor-ports.ts. What they test
 * is not touched.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PORTED, ported } from "./gvisor-ports.ts";
import { TARGET, fetchChecked, zig } from "./toolchain.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SOURCE = path.join(ROOT, "target/elf-toolchain/gvisor");
const OUT = path.join(ROOT, "target/elf-fixtures/gvisor");
const CACHE = path.join(ROOT, "target/elf-toolchain/zig-cache");
const PORTS = path.join(ROOT, "tooling/elf/gvisor-ports.ts");
const SHIM = path.join(ROOT, "tooling/elf/gvisor-shim");

const COMMIT = "5b39b1a8d9b259c3bae389fa3b323c35260460a4";
const ABSEIL = "20260817.0";
const GTEST = "1.18.0";
/** The releases gVisor's own MODULE.bazel names, and what is unpacked of each. */
const ARCHIVES = [
  {
    directory: "gvisor",
    url: `https://github.com/google/gvisor/archive/${COMMIT}.tar.gz`,
    sha256: "db74c146d902f30e882f1801dbcaee29dc31afffa43852cfa5ee9ae224b2fd75",
    members: [`gvisor-${COMMIT}/test/syscalls/linux`, `gvisor-${COMMIT}/test/util`]
  },
  {
    directory: "abseil",
    url: `https://github.com/abseil/abseil-cpp/releases/download/${ABSEIL}/abseil-cpp-${ABSEIL}.tar.gz`,
    sha256: "f7e05179df39c45434cad433f5783840bb3788ef322976f9138bc6b72b3a107d",
    members: [`abseil-cpp-${ABSEIL}/absl`]
  },
  {
    directory: "googletest",
    url: `https://github.com/google/googletest/releases/download/v${GTEST}/googletest-${GTEST}.tar.gz`,
    sha256: "6e3191c1455468b3fc35a417fb565c1c5071aee1b7e7f85e30cf48a98d37d8b5",
    members: [`googletest-${GTEST}/googletest`, `googletest-${GTEST}/googlemock`]
  }
] as const;
/** Written last, when everything is unpacked. */
const READY = path.join(SOURCE, "ready");
const TESTS = "test/syscalls/linux";

const CXXFLAGS = [
  "-target",
  TARGET,
  "-std=gnu++17",
  "-O1",
  // zig's compiler traps on undefined behavior by default; the suite is built as Bazel builds it.
  "-fno-sanitize=undefined",
  "-w",
  // musl declares `pread64` and its like, which glibc always does, only on demand.
  "-D_LARGEFILE64_SOURCE",
  // A test prints the file and line of a failure; from the source's root, not this machine's.
  `-fmacro-prefix-map=${SOURCE}/gvisor/=`,
  "-include",
  path.join(SHIM, "glibc.h"),
  ...[
    SHIM,
    `${SOURCE}/gvisor`,
    `${SOURCE}/abseil`,
    `${SOURCE}/googletest/googletest/include`,
    `${SOURCE}/googletest/googletest`,
    `${SOURCE}/googletest/googlemock/include`,
    `${SOURCE}/googletest/googlemock`
  ].flatMap((directory) => ["-I", directory])
];

/** Where the programs are built, tests and the programs they execute. */
export const GVISOR_BIN = path.join(OUT, "bin");
/** The script among the files the tests look for. */
export const GVISOR_SCRIPT = path.join(SOURCE, "gvisor", TESTS, "exit_script.sh");

/** Tests there are no programs of: `rseq_test` runs one in assembly, of x86-64 or arm64. */
export const NOT_BUILT: ReadonlySet<string> = new Set(["rseq_test"]);

type Rule = {
  readonly kind: "cc_binary" | "cc_library";
  readonly name: string;
  readonly sources: readonly string[];
  readonly deps: readonly string[];
};

function run(command: string, args: readonly string[]): void {
  const ran = spawnSync(command, [...args], { encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${ran.stderr}`);
}

/** Fetches and unpacks the sources when they are not there. */
function source(): void {
  const ports = crypto.createHash("sha256").update(fs.readFileSync(PORTS)).digest("hex");
  const wanted = [...ARCHIVES.map(({ sha256 }) => sha256), ports].join("\n");
  if (fs.existsSync(READY) && fs.readFileSync(READY, "utf8") === wanted) return;
  fs.rmSync(SOURCE, { recursive: true, force: true });
  for (const { directory, url, sha256, members } of ARCHIVES) {
    const to = path.join(SOURCE, directory);
    fs.mkdirSync(to, { recursive: true });
    const archive = path.join(SOURCE, `${directory}.tar.gz`);
    fetchChecked(url, archive, sha256);
    run("tar", ["-xzf", archive, "-C", to, "--strip-components=1", ...members]);
    fs.rmSync(archive);
  }
  for (const name of PORTED) {
    const file = path.join(SOURCE, "gvisor", TESTS, name);
    fs.writeFileSync(file, ported(name, fs.readFileSync(file, "utf8")));
  }
  fs.writeFileSync(READY, wanted);
}

/** The strings of a list of a rule, with what it selects for riscv64 in place of each `select_arch`. */
function list(rule: string, attribute: string): string[] {
  const from = rule.indexOf(`\n    ${attribute} = `);
  if (from < 0) return [];
  const rest = rule.slice(from + 1);
  // An attribute ends where the next one begins, or the rule ends.
  const end = rest.slice(1).search(/\n {4}[a-z_]+ = |\n\)/u);
  const value = rest
    .slice(0, end < 0 ? undefined : end + 1)
    .replace(/select_arch\((.*?)\n {4}\)/gsu, (_, arms: string) => {
      const arm = /riscv64 = (\[.*?\])/su.exec(arms) ?? /default = (\[.*?\])/su.exec(arms);
      return arm?.[1] ?? "[]";
    });
  return [...value.matchAll(/"([^"]+)"/gu)].map(([, text]) => text ?? "");
}

/** The rules for programs and libraries of a package, by their labels. */
function rules(directory: string): Map<string, Rule> {
  const text = fs.readFileSync(path.join(SOURCE, "gvisor", directory, "BUILD"), "utf8");
  const found = new Map<string, Rule>();
  for (const [rule, kind] of text.matchAll(/^(cc_binary|cc_library)\(\n.*?^\)/gmsu)) {
    const [name = ""] = list(rule, "name");
    const label = (dep: string): string => (dep.startsWith(":") ? `//${directory}${dep}` : dep);
    found.set(`//${directory}:${name}`, {
      kind: kind as Rule["kind"],
      name,
      sources: list(rule, "srcs")
        .filter((file) => file.endsWith(".cc"))
        .map((file) => path.join("gvisor", directory, file)),
      deps: [...list(rule, "deps"), ...list(rule, "malloc")].map(label)
    });
  }
  return found;
}

const allRules = (): Map<string, Rule> => {
  source();
  return new Map([...rules("test/util"), ...rules(TESTS)]);
};

/** The sources of a program: its own and those of every library it is made of. */
function sourcesOf(rule: Rule, known: ReadonlyMap<string, Rule>): string[] {
  const seen = new Set<Rule>([rule]);
  for (const { deps } of seen) {
    for (const dep of deps) {
      const library = known.get(dep);
      if (library !== undefined) seen.add(library);
    }
  }
  return [...new Set([...seen].flatMap(({ sources }) => sources))];
}

const isTest = ({ kind, name, sources }: Rule): boolean =>
  kind === "cc_binary" && name.endsWith("_test") && sources.length > 0;

/** The names of the tests that there are for riscv64, built or not. */
export function gvisorTests(): string[] {
  return [...allRules().values()]
    .filter(isTest)
    .map(({ name }) => name)
    .sort();
}

/** The programs that tests execute. */
export function gvisorHelpers(): string[] {
  return [...allRules().values()]
    .filter((rule) => rule.kind === "cc_binary" && !rule.name.endsWith("_test"))
    .map(({ name }) => name)
    .sort();
}

function zigCxx(args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(zig(), ["c++", ...args], {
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

const objectOf = (file: string): string => path.join(OUT, "objects", file.replace(/\.cc$/u, ".o"));

/** Whether `made` is there and no older than any of `from`. */
function current(made: string, from: readonly string[]): boolean {
  const time = (file: string): number => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return fs.existsSync(made) && from.every((file) => time(file) <= time(made));
}

/** Compiles `file`, a path under the sources, unless it is compiled already. */
async function compile(file: string): Promise<string | undefined> {
  const object = objectOf(file);
  if (current(object, [path.join(SOURCE, file)])) return undefined;
  fs.mkdirSync(path.dirname(object), { recursive: true });
  // Under another name until it is whole: a build that is stopped leaves no half of a file.
  const errors = await zigCxx([...CXXFLAGS, "-c", path.join(SOURCE, file), "-o", `${object}.part.o`]);
  if (errors === undefined) fs.renameSync(`${object}.part.o`, object);
  return errors;
}

/** The sources of abseil's libraries: what is not a test, a benchmark or for one of the two. */
function abseilSources(): string[] {
  return fs
    .readdirSync(path.join(SOURCE, "abseil/absl"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".cc") && !/test|benchmark|mock|print_hash_of|gentables|_win\.cc$/u.test(file))
    .map((file) => path.join("abseil/absl", file));
}

/** gVisor's `main`, which a program that brings its own does without: only a library leaves it out then. */
const MAIN = "gvisor/test/util/test_main.cc";

/** googletest and abseil, as one archive. */
async function buildLibraries(): Promise<string> {
  const archive = path.join(OUT, "libraries.a");
  if (fs.existsSync(archive)) return archive;
  const files = [
    "googletest/googletest/src/gtest-all.cc",
    "googletest/googlemock/src/gmock-all.cc",
    ...abseilSources()
  ];
  await pool(files, async (file) => {
    const errors = await compile(file);
    if (errors !== undefined) throw new Error(`${file} did not compile:\n${errors}`);
  });
  run(zig(), ["ar", "rcs", archive, ...files.map(objectOf)]);
  return archive;
}

/** Builds every program that is not built yet; returns what the compiler refused, by the program. */
export async function buildGvisor(): Promise<ReadonlyMap<string, string>> {
  const known = allRules();
  const libraries = await buildLibraries();
  fs.mkdirSync(GVISOR_BIN, { recursive: true });
  const programs = [...known.values()]
    .filter((rule) => rule.kind === "cc_binary" && rule.sources.length > 0 && !NOT_BUILT.has(rule.name))
    .map((rule) => ({ name: rule.name, sources: sourcesOf(rule, known) }))
    .filter(({ name, sources }) => {
      const from = sources.flatMap((file) => [path.join(SOURCE, file), objectOf(file)]);
      return !current(path.join(GVISOR_BIN, name), from);
    });
  const failed = new Map<string, string>();
  await pool([...new Set(programs.flatMap(({ sources }) => sources))], async (file) => {
    const errors = await compile(file);
    if (errors !== undefined) failed.set(file, errors);
  });
  const main = path.join(OUT, "main.a");
  if (!failed.has(MAIN)) run(zig(), ["ar", "rcs", main, objectOf(MAIN)]);
  const refused = new Map<string, string>();
  await pool(programs, async ({ name, sources }) => {
    const errors =
      sources.map((file) => failed.get(file)).find((found) => found !== undefined) ??
      (await zigCxx([
        "-target",
        TARGET,
        "-static",
        "-s",
        ...sources.map((file) => (file === MAIN ? main : objectOf(file))),
        libraries,
        "-o",
        path.join(GVISOR_BIN, name)
      ]));
    if (errors !== undefined) refused.set(name, errors);
  });
  return refused;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const started = performance.now();
  const refused = await buildGvisor();
  for (const [name, errors] of refused) console.log(`not built: ${name}\n${errors.split("\n").slice(0, 6).join("\n")}`);
  if (refused.size > 0) process.exitCode = 1;
  const built = gvisorTests().filter((name) => !NOT_BUILT.has(name) && !refused.has(name)).length;
  console.log(`${built} gVisor tests in ${GVISOR_BIN} (${Math.round((performance.now() - started) / 1000)} s)`);
}
