/**
 * The tarballs the Next.js fixtures need, each pinned by integrity in the fixture's tarballs.json and
 * cached outside git, so `test:next-chrome` and `test:next-default-chrome` install with the real npm
 * from a local registry and never reach the internet. The fixtures are tests/fixtures/next-app,
 * tests/fixtures/next-default-app and tests/fixtures/next-app-turbopack; they share one cache.
 *
 *   node packages/module-loader/test/browser/next-tarballs.ts           # fetch what the cache lacks, verify all
 *   node packages/module-loader/test/browser/next-tarballs.ts --check   # verify only; exit 1 when incomplete
 *   node packages/module-loader/test/browser/next-tarballs.ts --update [fixture]  # re-resolve the pins with npm (network)
 *
 * The cache is NURITEO_NEXT_TARBALLS, or tests/fixtures/next-app/.tarballs. Fetches are anonymous GETs
 * of public tarballs from registry.npmjs.org; nothing else is sent.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { untar } from "./npm-registry.ts";
import type { FixturePackage } from "./npm-registry.ts";

export const NEXT_FIXTURE = path.resolve(import.meta.dirname, "../../../../tests/fixtures/next-app");
/** What `create-next-app` writes with its default answers, plus what the default journey test adds. */
export const NEXT_DEFAULT_FIXTURE = path.resolve(import.meta.dirname, "../../../../tests/fixtures/next-default-app");
/** next-app's package.json once a user opted into Turbopack, for the registry of `test:next-turbopack-chrome`. */
export const NEXT_TURBOPACK_FIXTURE = path.resolve(import.meta.dirname, "../../../../tests/fixtures/next-app-turbopack");
const FIXTURES = [NEXT_FIXTURE, NEXT_DEFAULT_FIXTURE, NEXT_TURBOPACK_FIXTURE];
export const NEXT_TARBALLS = process.env["NURITEO_NEXT_TARBALLS"] ?? path.join(NEXT_FIXTURE, ".tarballs");
/** The npm that ships with this Node; its semver orders and matches versions as npm does. */
const NPM_CLI = path.join(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
const semver = createRequire(NPM_CLI)("semver") as { satisfies(version: string, range: string): boolean; compare(a: string, b: string): number };
/** Fetched at run time by Next itself on a platform with no native SWC binding. */
const RUNTIME_FETCHED = ["@next/swc-wasm-nodejs"];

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
const cachePath = (pin: Pin): string => path.join(NEXT_TARBALLS, pin.name.replace("/", "+"), fileOf(pin));
const integrityOf = (bytes: Uint8Array): string => `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}`;

/** npm's own rule for an optional dependency with platform fields, on the guest: linux, wasm32, no libc. */
const fitsGuest = (entry: { os?: string[]; cpu?: string[]; libc?: string[] }): boolean =>
  (entry.os === undefined || entry.os.includes("linux")) && (entry.cpu === undefined || entry.cpu.includes("wasm32")) && entry.libc === undefined;

function readPins(fixture: string): Pin[] {
  return (JSON.parse(fs.readFileSync(path.join(fixture, "tarballs.json"), "utf8")) as { packages: Pin[] }).packages;
}

function npmCli(args: readonly string[], cwd: string, capture = false): string {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "next-pins-home-"));
  const userconfig = path.join(scratch, "npmrc");
  fs.writeFileSync(userconfig, "");
  try {
    // Without NODE_ENV, which Next's ProcessEnv type requires where apps/web imports this file.
    const out = execFileSync(process.execPath, [NPM_CLI, ...args], {
      cwd,
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
      env: { PATH: process.env["PATH"] ?? "", HOME: scratch, npm_config_userconfig: userconfig, npm_config_cache: path.join(scratch, "cache"), npm_config_registry: "https://registry.npmjs.org/" } as unknown as NodeJS.ProcessEnv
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
      if (range.startsWith("npm:") || (versions.get(name) ?? []).some((version) => semver.satisfies(version, range))) continue;
      unmet.set(`${name}@${range}`, name);
    }
  }
  return [...unmet].map(([spec, name]): Pin => {
    const found = JSON.parse(npmCli(["view", spec, "version", "dist.integrity", "--json"], dir, true)) as { version: string; "dist.integrity": string } | { version: string; "dist.integrity": string }[];
    const newest = Array.isArray(found) ? found.at(-1) : found;
    if (newest === undefined) throw new Error(`no ${spec} on the registry`);
    return { name, version: newest.version, integrity: newest["dist.integrity"], installed: true };
  });
}

function update(fixture: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "next-pins-"));
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture, "package.json"), "utf8")) as { dependencies: Record<string, string>; devDependencies?: Record<string, string> };
    const next = manifest.dependencies["next"];
    const resolving = { ...manifest, devDependencies: { ...manifest.devDependencies, ...Object.fromEntries(RUNTIME_FETCHED.map((name) => [name, next])) } };
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(resolving));
    npmCli(["install", "--package-lock-only", "--os=linux", "--cpu=wasm32", "--no-audit", "--no-fund", "--ignore-scripts"], dir);
    const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8")) as { packages: Record<string, LockEntry> };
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
    console.log(`${path.basename(fixture)}: ${pins.length} pins, ${pins.filter((pin) => pin.installed).length} with tarballs`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The pins of `fixture` whose cached tarball is missing or does not match its integrity. */
export function missingTarballs(fixture = NEXT_FIXTURE): string[] {
  return readPins(fixture)
    .filter((pin) => pin.installed)
    .filter((pin) => !fs.existsSync(cachePath(pin)) || integrityOf(fs.readFileSync(cachePath(pin))) !== pin.integrity)
    .map((pin) => `${pin.name}@${pin.version}`);
}

async function fetchMissing(fixture: string): Promise<void> {
  for (const pin of readPins(fixture).filter((candidate) => candidate.installed)) {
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
export function nextRegistryPackages(fixture = NEXT_FIXTURE): FixturePackage[] {
  return readPins(fixture).map((pin) => {
    if (!pin.installed) {
      const manifest = { name: pin.name, version: pin.version, ...(pin.os === undefined ? {} : { os: pin.os }), ...(pin.cpu === undefined ? {} : { cpu: pin.cpu }), ...(pin.libc === undefined ? {} : { libc: pin.libc }) };
      return { name: pin.name, version: pin.version, file: fileOf(pin), integrity: pin.integrity, manifest };
    }
    const bytes = fs.readFileSync(cachePath(pin));
    const manifest = JSON.parse(untar(bytes).get("package.json")?.bytes.toString("utf8") ?? "{}") as Record<string, unknown>;
    return { name: pin.name, version: pin.version, file: fileOf(pin), integrity: pin.integrity, manifest, path: cachePath(pin) };
  });
}

if (import.meta.main) {
  const mode = process.argv[2];
  // `--update next-default-app` re-pins one fixture; `--update` alone re-pins them all.
  if (mode === "--update") FIXTURES.filter((fixture) => process.argv[3] === undefined || path.basename(fixture) === process.argv[3]).forEach(update);
  if (mode !== "--check") for (const fixture of FIXTURES) await fetchMissing(fixture);
  const missing = FIXTURES.flatMap((fixture) => missingTarballs(fixture));
  if (missing.length > 0) {
    console.error(`missing from ${NEXT_TARBALLS}: ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(`all pinned tarballs present and verified in ${NEXT_TARBALLS}`);
}
