/**
 * Builds `probe.c`, a WALI program with no libc, with the toolchain of tooling/wali.
 * `pnpm build:wali-probe` builds it; tests call `requireProbe`.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { compileWali } from "../../../tooling/wali/toolchain.ts";

const SOURCE = fileURLToPath(new URL("./probe.c", import.meta.url));
const PROBE = fileURLToPath(new URL("../../../target/wali-fixtures/probe.wasm", import.meta.url));

/** The built probe, or undefined when it is missing or older than its source. */
export function findProbe(): string | undefined {
  return fs.existsSync(PROBE) && fs.statSync(PROBE).mtimeMs >= fs.statSync(SOURCE).mtimeMs ? PROBE : undefined;
}

/** Compiles the probe unless it is newer than its source. */
export function buildProbe(): string {
  const built = findProbe();
  if (built !== undefined) return built;
  compileWali([SOURCE], PROBE, { libc: false });
  return PROBE;
}

/** The built probe; a missing or stale one fails with the command that builds it. */
export function requireProbe(): string {
  const found = findProbe();
  if (found === undefined) throw new Error(`${PROBE} is missing or older than probe.c; run pnpm build:wali-probe`);
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(buildProbe());
