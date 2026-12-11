/**
 * The tarballs the Next.js fixture (tests/fixtures/next-app) needs, pinned by integrity in
 * tests/fixtures/next-app/tarballs.json and cached outside git, so `test:next-chrome` installs with
 * the real npm from a local registry and never reaches the internet.
 *
 *   node packages/module-loader/test/browser/next-tarballs.ts           # fetch what the cache lacks, verify all
 *   node packages/module-loader/test/browser/next-tarballs.ts --check   # verify only; exit 1 when incomplete
 *   node packages/module-loader/test/browser/next-tarballs.ts --update  # re-resolve the pins with npm (network)
 *
 * The cache is NURITEO_NEXT_TARBALLS, or tests/fixtures/next-app/.tarballs. Fetches are anonymous GETs
 * of public tarballs from registry.npmjs.org; nothing else is sent.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { untar } from "./npm-registry.ts";
import type { FixturePackage } from "./npm-registry.ts";

export const NEXT_FIXTURE = path.resolve(import.meta.dirname, "../../../../tests/fixtures/next-app");
const PINS = path.join(NEXT_FIXTURE, "tarballs.json");
export const NEXT_TARBALLS = process.env["NURITEO_NEXT_TARBALLS"] ?? path.join(NEXT_FIXTURE, ".tarballs");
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

function readPins(): Pin[] {
  return (JSON.parse(fs.readFileSync(PINS, "utf8")) as { packages: Pin[] }).packages;
}

function npmCli(args: readonly string[], cwd: string): void {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "next-pins-home-"));
  const userconfig = path.join(scratch, "npmrc");
  fs.writeFileSync(userconfig, "");
  const npm = path.join(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
  try {
    // Without NODE_ENV, which Next's ProcessEnv type requires where apps/web imports this file.
    execFileSync(process.execPath, [npm, ...args], {
      cwd,
      stdio: "inherit",
      env: { PATH: process.env["PATH"] ?? "", HOME: scratch, npm_config_userconfig: userconfig, npm_config_cache: path.join(scratch, "cache"), npm_config_registry: "https://registry.npmjs.org/" } as unknown as NodeJS.ProcessEnv
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function update(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "next-pins-"));
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(NEXT_FIXTURE, "package.json"), "utf8")) as { dependencies: Record<string, string>; devDependencies?: Record<string, string> };
    const next = manifest.dependencies["next"];
    const resolving = { ...manifest, devDependencies: { ...manifest.devDependencies, ...Object.fromEntries(RUNTIME_FETCHED.map((name) => [name, next])) } };
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(resolving));
    npmCli(["install", "--package-lock-only", "--os=linux", "--cpu=wasm32", "--no-audit", "--no-fund", "--ignore-scripts"], dir);
    const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8")) as { packages: Record<string, { version: string; integrity: string; os?: string[]; cpu?: string[]; libc?: string[]; name?: string }> };
    const pins = Object.entries(lock.packages)
      .filter(([key]) => key !== "")
      .map(([key, entry]): Pin => ({
        name: entry.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length),
        version: entry.version,
        integrity: entry.integrity,
        installed: fitsGuest(entry),
        ...(entry.os === undefined ? {} : { os: entry.os }),
        ...(entry.cpu === undefined ? {} : { cpu: entry.cpu }),
        ...(entry.libc === undefined ? {} : { libc: entry.libc })
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    fs.writeFileSync(PINS, `${JSON.stringify({ packages: pins }, null, 2)}\n`);
    console.log(`${pins.length} pins, ${pins.filter((pin) => pin.installed).length} with tarballs`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The pins whose cached tarball is missing or does not match its integrity. */
export function missingTarballs(): string[] {
  return readPins()
    .filter((pin) => pin.installed)
    .filter((pin) => !fs.existsSync(cachePath(pin)) || integrityOf(fs.readFileSync(cachePath(pin))) !== pin.integrity)
    .map((pin) => `${pin.name}@${pin.version}`);
}

async function fetchMissing(): Promise<void> {
  for (const pin of readPins().filter((candidate) => candidate.installed)) {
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
export function nextRegistryPackages(): FixturePackage[] {
  return readPins().map((pin) => {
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
  if (mode === "--update") update();
  if (mode !== "--check") await fetchMissing();
  const missing = missingTarballs();
  if (missing.length > 0) {
    console.error(`missing from ${NEXT_TARBALLS}: ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(`all pinned tarballs present and verified in ${NEXT_TARBALLS}`);
}
