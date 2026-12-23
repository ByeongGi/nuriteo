/**
 * Every package a test takes from npm, pinned by version and integrity in its fixture's
 * tarballs.json and cached outside git, so no test reaches the registry and every machine gets the
 * same bytes. A fixture is one of two kinds:
 *
 * - installed in the guest: the test serves the pinned tarballs from a local registry
 *   (npm-registry.ts) and the guest's real npm installs them (the Next.js fixtures);
 * - a tree on the host: this script installs the fixture into `<cache>/trees/<fixture>` with the npm
 *   that ships with this Node, from the same local registry, for the guest's platform (linux,
 *   wasm32), then unpacks the pinned native packages of this machine's platform beside them. Tests
 *   copy the tree into the kernel, and host Node runs the same files to compare.
 *
 *   pnpm fetch:test-inputs                                   # fetch what the cache lacks, verify all, rebuild stale trees
 *   node packages/module-loader/test/browser/test-inputs.ts --check   # verify only; exit 1 when anything is missing or stale
 *   node packages/module-loader/test/browser/test-inputs.ts --update [fixture] [--from-lock <package-lock.json>]  # re-pin (network)
 *
 * The cache is NURITEO_TEST_INPUTS, or tests/fixtures/.inputs (git-ignored). Fetches are anonymous
 * GETs of public tarballs from registry.npmjs.org; nothing else is sent. Trees are installed from
 * 127.0.0.1 only.
 */
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { startFakeRegistry, untar } from "./npm-registry.ts";
import type { FixturePackage } from "./npm-registry.ts";

const FIXTURES_ROOT = path.resolve(import.meta.dirname, "../../../../tests/fixtures");
/** The one command that fetches and verifies every pinned input. */
export const FETCH_COMMAND = "pnpm fetch:test-inputs";
export const TEST_INPUTS = process.env["NURITEO_TEST_INPUTS"] ?? path.join(FIXTURES_ROOT, ".inputs");
export const TARBALLS = path.join(TEST_INPUTS, "tarballs");
const TREES = path.join(TEST_INPUTS, "trees");

export const NEXT_FIXTURE = path.join(FIXTURES_ROOT, "next-app");
/** What `create-next-app` writes with its default answers, plus what the default journey test adds. */
export const NEXT_DEFAULT_FIXTURE = path.join(FIXTURES_ROOT, "next-default-app");
/** next-app's package.json once a user opted into Turbopack, for the registry of `test:next-turbopack-chrome`. */
export const NEXT_TURBOPACK_FIXTURE = path.join(FIXTURES_ROOT, "next-app-turbopack");
/** Each meta-framework's default starter, as its create tool writes it, for `frameworks.test.ts`. */
export const FRAMEWORK_FIXTURES = {
  astro: path.join(FIXTURES_ROOT, "astro-app"),
  sveltekit: path.join(FIXTURES_ROOT, "sveltekit-app"),
  nuxt: path.join(FIXTURES_ROOT, "nuxt-app"),
  "react-router": path.join(FIXTURES_ROOT, "react-router-app"),
  angular: path.join(FIXTURES_ROOT, "angular-app")
} as const;

/**
 * Every fixture with a tarballs.json, by directory name under tests/fixtures. `tree` fixtures are
 * installed on the host by this script; the others are installed by the guest's npm in their test.
 * A tree with `sources` takes its project files, all but package.json, from that fixture.
 */
const FIXTURES: readonly { readonly name: string; readonly tree: boolean; readonly sources?: string }[] = [
  { name: "next-app", tree: false },
  { name: "next-default-app", tree: false },
  { name: "next-app-turbopack", tree: false },
  { name: "astro-app", tree: false },
  { name: "sveltekit-app", tree: false },
  { name: "nuxt-app", tree: false },
  { name: "react-router-app", tree: false },
  { name: "angular-app", tree: false },
  { name: "vite-vue-kernel", tree: false },
  { name: "vite-svelte-kernel", tree: false },
  { name: "vite-vanilla-kernel", tree: false },
  { name: "node-express-kernel", tree: false },
  { name: "vite-react-kernel", tree: true, sources: "vite-react" },
  { name: "vite-smallest", tree: true },
  { name: "node-esm-packages", tree: true },
  { name: "worker-pools", tree: true },
  { name: "node-layer-packages", tree: true },
  { name: "node-layer-net-packages", tree: true },
  { name: "node-layer-http2-packages", tree: true },
  { name: "sirv-app", tree: true },
  { name: "node-layer-bench", tree: true }
];
export type TreeName =
  | "vite-react-kernel"
  | "vite-smallest"
  | "node-esm-packages"
  | "worker-pools"
  | "node-layer-packages"
  | "node-layer-net-packages"
  | "node-layer-http2-packages"
  | "sirv-app"
  | "node-layer-bench";

/** The npm that ships with this Node; its semver orders and matches versions as npm does. */
const NPM_CLI = path.join(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
const semver = createRequire(NPM_CLI)("semver") as {
  satisfies(version: string, range: string): boolean;
  compare(a: string, b: string): number;
};
/** Fetched at run time by Next itself on a platform with no native SWC binding. */
const RUNTIME_FETCHED = ["@next/swc-wasm-nodejs"];
/** Fixture files that describe the fixture rather than belong to the project. */
const NOT_PROJECT = new Set(["tarballs.json", "README.md", ".gitignore", "node_modules", ".next"]);

/** One package version npm will ask the registry about. `installed` ones have a tarball in the cache. */
type Pin = {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly installed: boolean;
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly libc?: readonly string[];
};

const fileOf = (pin: Pin): string => `${pin.name.split("/").at(-1)}-${pin.version}.tgz`;
const cachePath = (pin: Pin): string => path.join(TARBALLS, pin.name.replace("/", "+"), fileOf(pin));
const integrityOf = (bytes: Uint8Array): string =>
  `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}`;

/** npm's own rule for an optional dependency with platform fields, on the guest: linux, wasm32, no libc. */
const fitsGuest = (entry: { os?: string[]; cpu?: string[]; libc?: string[] }): boolean =>
  (entry.os === undefined || entry.os.includes("linux")) &&
  (entry.cpu === undefined || entry.cpu.includes("wasm32")) &&
  entry.libc === undefined;

function readPins(fixture: string): Pin[] {
  return (JSON.parse(fs.readFileSync(path.join(fixture, "tarballs.json"), "utf8")) as { packages: Pin[] }).packages;
}

const treeOf = (fixture: string) =>
  FIXTURES.find((candidate) => candidate.tree && candidate.name === path.basename(fixture));
let hostLibc: string | undefined | null = null;
/** npm's platform rule for this machine: a platform package host Node can load. */
function fitsHost(pin: Pin): boolean {
  if (pin.os === undefined && pin.cpu === undefined) return false;
  if (hostLibc === null)
    hostLibc =
      process.platform === "linux"
        ? (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime ===
          undefined
          ? "musl"
          : "glibc"
        : undefined;
  return (
    (pin.os === undefined || pin.os.includes(process.platform)) &&
    (pin.cpu === undefined || pin.cpu.includes(process.arch)) &&
    (pin.libc === undefined || (hostLibc !== undefined && pin.libc.includes(hostLibc)))
  );
}
/** The pins whose tarballs the cache holds: what the guest installs, and for a tree this machine's native packages too. */
const cachedPins = (fixture: string): Pin[] =>
  readPins(fixture).filter((pin) => pin.installed || (treeOf(fixture) !== undefined && fitsHost(pin)));

/** A scratch HOME with an empty npmrc and its own cache, so npm reads none of the user's settings. */
function npmEnv(
  registry: string,
  extra: Record<string, string> = {}
): { readonly env: NodeJS.ProcessEnv; readonly scratch: string } {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "test-inputs-npm-"));
  const userconfig = path.join(scratch, "npmrc");
  const globalconfig = path.join(scratch, "global-npmrc");
  fs.writeFileSync(userconfig, "");
  fs.writeFileSync(globalconfig, "");
  // Without NODE_ENV, which Next's ProcessEnv type requires where apps/web imports this file.
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: scratch,
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
    npm_config_cache: path.join(scratch, "cache"),
    npm_config_registry: registry,
    npm_config_update_notifier: "false",
    ...extra
  } as unknown as NodeJS.ProcessEnv;
  return { env, scratch };
}

function npmCli(args: readonly string[], cwd: string, capture = false): string {
  const { env, scratch } = npmEnv("https://registry.npmjs.org/");
  try {
    const out = execFileSync(process.execPath, [NPM_CLI, ...args], {
      cwd,
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
      env
    });
    return out === null ? "" : out.toString("utf8");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

type LockEntry = {
  version: string;
  integrity: string;
  os?: string[];
  cpu?: string[];
  libc?: string[];
  name?: string;
  inBundle?: boolean;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

/**
 * The newest version in range of every peer range nothing in the tree meets, cached with its tarball so its
 * packument carries the real manifest. npm reads a packument for each peer range, optional or not,
 * even where it installs nothing from it, and a registry with no version in range is not harmless:
 * with eslint 10, eslint-plugin-import's peer `eslint@^2 || ... || ^9` finds none, and npm's peer
 * resolution then loops without end. The real registry always has one.
 */
function peerPins(packages: Record<string, LockEntry>, dir: string): Pin[] {
  const versions = new Map<string, string[]>();
  for (const [key, entry] of Object.entries(packages)) {
    const name = entry.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
    versions.set(name, [...(versions.get(name) ?? []), entry.version]);
  }
  const unmet = new Map<string, string>();
  for (const entry of Object.values(packages)) {
    for (const [name, range] of Object.entries(entry.peerDependencies ?? {})) {
      if (range.startsWith("npm:") || (versions.get(name) ?? []).some((version) => semver.satisfies(version, range)))
        continue;
      unmet.set(`${name}@${range}`, name);
    }
  }
  return [...unmet].map(([spec, name]): Pin => {
    const found = JSON.parse(npmCli(["view", spec, "version", "dist.integrity", "--json"], dir, true)) as
      | { version: string; "dist.integrity": string }
      | { version: string; "dist.integrity": string }[];
    const newest = Array.isArray(found) ? found.at(-1) : found;
    if (newest === undefined) throw new Error(`no ${spec} on the registry`);
    return { name, version: newest.version, integrity: newest["dist.integrity"], installed: true };
  });
}

/** Re-resolves a fixture's pins with npm against the registry; `fromLock` keeps the versions an existing lock chose. */
function update(fixture: string, fromLock?: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-inputs-pins-"));
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const next = manifest.dependencies?.["next"];
    const resolving =
      next === undefined
        ? manifest
        : {
            ...manifest,
            devDependencies: {
              ...manifest.devDependencies,
              ...Object.fromEntries(RUNTIME_FETCHED.map((name) => [name, next]))
            }
          };
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(resolving));
    if (fromLock !== undefined) fs.copyFileSync(fromLock, path.join(dir, "package-lock.json"));
    npmCli(
      ["install", "--package-lock-only", "--os=linux", "--cpu=wasm32", "--no-audit", "--no-fund", "--ignore-scripts"],
      dir
    );
    const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8")) as {
      packages: Record<string, LockEntry>;
    };
    const seen = new Set<string>();
    const pins = Object.entries(lock.packages)
      // A bundled dependency ships inside its parent's tarball and is never asked of the registry.
      .filter(([key, entry]) => key !== "" && entry.inBundle !== true)
      .map(([key, entry]): Pin => ({
        name: entry.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length),
        version: entry.version,
        integrity: entry.integrity,
        installed: fitsGuest(entry),
        ...(entry.os === undefined ? {} : { os: entry.os }),
        ...(entry.cpu === undefined ? {} : { cpu: entry.cpu }),
        ...(entry.libc === undefined ? {} : { libc: entry.libc })
      }))
      .concat(peerPins(lock.packages, dir))
      .filter((pin) => !seen.has(`${pin.name}@${pin.version}`) && seen.add(`${pin.name}@${pin.version}`))
      .sort((a, b) => a.name.localeCompare(b.name) || semver.compare(a.version, b.version));
    fs.writeFileSync(path.join(fixture, "tarballs.json"), `${JSON.stringify({ packages: pins }, null, 2)}\n`);
    console.log(
      `${path.basename(fixture)}: ${pins.length} pins, ${pins.filter((pin) => pin.installed).length} with tarballs`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The pins of `fixture` whose cached tarball is missing or does not match its integrity. */
export function missingTarballs(fixture = NEXT_FIXTURE): string[] {
  return cachedPins(fixture)
    .filter((pin) => !fs.existsSync(cachePath(pin)) || integrityOf(fs.readFileSync(cachePath(pin))) !== pin.integrity)
    .map((pin) => `${pin.name}@${pin.version}`);
}

async function fetchMissing(fixture: string): Promise<void> {
  for (const pin of cachedPins(fixture)) {
    const file = cachePath(pin);
    if (fs.existsSync(file) && integrityOf(fs.readFileSync(file)) === pin.integrity) continue;
    const response = await fetch(`https://registry.npmjs.org/${pin.name}/-/${fileOf(pin)}`);
    if (!response.ok) throw new Error(`${pin.name}@${pin.version}: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (integrityOf(bytes) !== pin.integrity) throw new Error(`${pin.name}@${pin.version}: integrity mismatch`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    console.log(`fetched ${pin.name}@${pin.version} (${(bytes.byteLength / 1e6).toFixed(1)} MB)`);
  }
}

/**
 * Every pinned package as the fake registry serves it: cached tarballs with their own package.json,
 * and the platform packages npm skips on the guest as packument entries without a tarball.
 */
export function registryPackages(fixture = NEXT_FIXTURE): FixturePackage[] {
  return readPins(fixture).map((pin) => {
    if (!pin.installed) {
      const manifest = {
        name: pin.name,
        version: pin.version,
        ...(pin.os === undefined ? {} : { os: pin.os }),
        ...(pin.cpu === undefined ? {} : { cpu: pin.cpu }),
        ...(pin.libc === undefined ? {} : { libc: pin.libc })
      };
      return { name: pin.name, version: pin.version, file: fileOf(pin), integrity: pin.integrity, manifest };
    }
    const bytes = fs.readFileSync(cachePath(pin));
    const manifest = JSON.parse(untar(bytes).get("package.json")?.bytes.toString("utf8") ?? "{}") as Record<
      string,
      unknown
    >;
    return {
      name: pin.name,
      version: pin.version,
      file: fileOf(pin),
      integrity: pin.integrity,
      manifest,
      path: cachePath(pin)
    };
  });
}

/** A work directory for `name` under the OS temp dir, one per checkout: where benchmarks and tools put what they make. */
export function scratchDir(name: string): string {
  return path.join(
    os.tmpdir(),
    `nuriteo-${name}-${crypto.createHash("sha256").update(path.resolve(FIXTURES_ROOT, "../..")).digest("hex").slice(0, 12)}`
  );
}

/** The running script, as a failure names it. */
const RUNNING = path.relative(path.resolve(FIXTURES_ROOT, "../.."), process.argv[1] ?? "this test");

/** Prints why `test` cannot run and the command that fixes it, and exits 1: a missing input never reads as a pass. */
function cannotRun(test: string, why: string): never {
  console.error(`${test} cannot run: ${why}\nFetch and verify every pinned test input with: ${FETCH_COMMAND}`);
  process.exit(1);
}

/** `fixture`'s registry packages, or the test fails when a pinned tarball is missing or altered. */
export function requirePins(fixture: string, test = RUNNING): FixturePackage[] {
  const missing = missingTarballs(fixture);
  if (missing.length > 0)
    cannotRun(
      test,
      `${missing.length} pinned tarballs of tests/fixtures/${path.basename(fixture)} are missing from ${TARBALLS} (${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ", ..." : ""})`
    );
  return registryPackages(fixture);
}

/** A tree's project files, relative and sorted, each with the fixture it comes from: what the tree copies and its stamp covers. */
function treeFiles(name: string): { readonly file: string; readonly from: string }[] {
  const own = path.join(FIXTURES_ROOT, name);
  const sources = FIXTURES.find((fixture) => fixture.name === name)?.sources;
  const borrowed =
    sources === undefined
      ? []
      : projectFiles(path.join(FIXTURES_ROOT, sources))
          .filter((file) => file !== "package.json")
          .map((file) => ({ file, from: path.join(FIXTURES_ROOT, sources) }));
  return [...projectFiles(own).map((file) => ({ file, from: own })), ...borrowed].sort((a, b) =>
    a.file.localeCompare(b.file)
  );
}

/** The project files of a fixture, relative and sorted. */
function projectFiles(dir: string, prefix = ""): string[] {
  return fs
    .readdirSync(path.join(dir, prefix), { withFileTypes: true })
    .filter((entry) => !NOT_PROJECT.has(entry.name))
    .flatMap((entry) =>
      entry.isDirectory() ? projectFiles(dir, path.join(prefix, entry.name)) : [path.join(prefix, entry.name)]
    )
    .sort();
}

/** What a tree was built from: the npm that installed it, the platform, the pins, and the project's files. */
function treeStamp(name: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(
    `npm ${(JSON.parse(fs.readFileSync(path.join(path.dirname(NPM_CLI), "../package.json"), "utf8")) as { version: string }).version} ${process.platform}-${process.arch}\0`
  );
  for (const { file, from } of [...treeFiles(name), { file: "tarballs.json", from: path.join(FIXTURES_ROOT, name) }])
    hash
      .update(file)
      .update("\0")
      .update(fs.readFileSync(path.join(from, file)))
      .update("\0");
  return hash.digest("hex");
}

const stampPath = (name: string): string => path.join(TREES, `${name}.stamp`);
const treeCurrent = (name: string): boolean =>
  fs.existsSync(stampPath(name)) && fs.readFileSync(stampPath(name), "utf8") === treeStamp(name);

/** The installed tree of fixture `name` (its project files and node_modules), or the test fails when it is missing or stale. */
export function requireTree(name: TreeName, test = RUNNING): string {
  const missing = missingTarballs(path.join(FIXTURES_ROOT, name));
  if (missing.length > 0)
    cannotRun(test, `${missing.length} pinned tarballs of tests/fixtures/${name} are missing from ${TARBALLS}`);
  if (!treeCurrent(name))
    cannotRun(test, `the installed tree of tests/fixtures/${name} under ${TREES} is missing or older than its pins`);
  return path.join(TREES, name);
}

function runNpm(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [NPM_CLI, ...args], { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`npm ${args.join(" ")} exited ${code}`))));
  });
}

/**
 * Installs fixture `name` into its tree with npm, from a local registry that serves only its pins,
 * for the guest's platform. Nothing else is reachable, so npm can resolve nothing but the pins.
 */
async function buildTree(name: string): Promise<void> {
  const fixture = path.join(FIXTURES_ROOT, name);
  const target = path.join(TREES, name);
  const building = `${target}.building-${process.pid}`;
  fs.rmSync(building, { recursive: true, force: true });
  for (const { file, from } of treeFiles(name)) {
    fs.mkdirSync(path.dirname(path.join(building, file)), { recursive: true });
    fs.copyFileSync(path.join(from, file), path.join(building, file));
  }
  const registry = await startFakeRegistry("127.0.0.1", registryPackages(fixture));
  const { env, scratch } = npmEnv(registry.url, { npm_config_strict_ssl: "false" });
  try {
    await runNpm(
      [
        "install",
        "--os=linux",
        "--cpu=wasm32",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-package-lock",
        "--loglevel=warn"
      ],
      building,
      env
    );
  } finally {
    await registry.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  // npm installs one platform's optional packages; host Node, which runs the same files, needs its own.
  for (const pin of readPins(fixture).filter((candidate) => !candidate.installed && fitsHost(candidate))) {
    const into = path.join(building, "node_modules", pin.name);
    if (fs.existsSync(into)) continue;
    for (const [file, { mode, bytes }] of untar(fs.readFileSync(cachePath(pin)))) {
      const out = path.resolve(into, file);
      if (!out.startsWith(`${into}${path.sep}`))
        throw new Error(`${pin.name}@${pin.version}: ${file} leaves the package`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, bytes, { mode: (mode & 0o777) | 0o600 });
    }
  }
  fs.rmSync(stampPath(name), { force: true });
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(building, target);
  fs.writeFileSync(stampPath(name), treeStamp(name));
  console.log(`installed tests/fixtures/${name} into ${target}`);
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "--update") {
    const fromLockAt = rest.indexOf("--from-lock");
    const fromLock = fromLockAt === -1 ? undefined : rest[fromLockAt + 1];
    const only = rest.find((arg, index) => !arg.startsWith("--") && (fromLockAt === -1 || index !== fromLockAt + 1));
    if (fromLock !== undefined && only === undefined) throw new Error("--from-lock re-pins one fixture: name it");
    if (only !== undefined && !FIXTURES.some((fixture) => fixture.name === only))
      throw new Error(
        `no pinned fixture ${only}; the fixtures are ${FIXTURES.map((fixture) => fixture.name).join(", ")}`
      );
    // `--update next-default-app` re-pins one fixture; `--update` alone re-pins them all.
    for (const fixture of FIXTURES.filter((candidate) => only === undefined || candidate.name === only))
      update(path.join(FIXTURES_ROOT, fixture.name), fromLock);
  }
  if (mode !== "--check") for (const fixture of FIXTURES) await fetchMissing(path.join(FIXTURES_ROOT, fixture.name));
  const missing = FIXTURES.flatMap((fixture) => missingTarballs(path.join(FIXTURES_ROOT, fixture.name)));
  if (missing.length > 0) {
    console.error(`missing from ${TARBALLS}: ${missing.join(", ")}`);
    process.exit(1);
  }
  const trees = FIXTURES.filter((fixture) => fixture.tree).map((fixture) => fixture.name);
  if (mode !== "--check") {
    for (const name of trees.filter((candidate) => !treeCurrent(candidate))) await buildTree(name);
    // A tree whose fixture is gone or renamed.
    for (const entry of fs.existsSync(TREES) ? fs.readdirSync(TREES) : [])
      if (!trees.includes(entry.replace(/\.stamp$/u, "")))
        fs.rmSync(path.join(TREES, entry), { recursive: true, force: true });
  }
  const stale = trees.filter((name) => !treeCurrent(name));
  if (stale.length > 0) {
    console.error(`missing or stale trees under ${TREES}: ${stale.join(", ")}`);
    process.exit(1);
  }
  console.log(`all pinned tarballs present and verified in ${TARBALLS}; ${trees.length} trees current in ${TREES}`);
}
