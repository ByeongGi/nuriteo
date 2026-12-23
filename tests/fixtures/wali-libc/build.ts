/**
 * Builds `probe.c`, a portable C program, twice: against wali-musl for the kernel and with the
 * host's `cc` for this machine, so a test compares the two. `pnpm build:wali-probe` builds both;
 * tests call `requireLibcProbe`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { compileWali } from "../../../tooling/wali/toolchain.ts";

const SOURCE = fileURLToPath(new URL("./probe.c", import.meta.url));
const OUT = fileURLToPath(new URL("../../../target/wali-fixtures/", import.meta.url));

export type LibcProbe = { readonly wasm: string; readonly native: string };
const PROBE: LibcProbe = { wasm: `${OUT}libc-probe.wasm`, native: `${OUT}libc-probe` };

const fresh = (file: string): boolean => fs.existsSync(file) && fs.statSync(file).mtimeMs >= fs.statSync(SOURCE).mtimeMs;

/** The built pair, or undefined when either is missing or older than the source. */
export function findLibcProbe(): LibcProbe | undefined {
  return fresh(PROBE.wasm) && fresh(PROBE.native) ? PROBE : undefined;
}

export function buildLibcProbe(): LibcProbe {
  if (!fresh(PROBE.wasm)) compileWali([SOURCE], PROBE.wasm, { libc: true });
  // No -Werror here: which unused results a host's libc warns about is the host's business.
  if (!fresh(PROBE.native)) {
    const built = spawnSync("cc", ["-O1", "-Wall", SOURCE, "-lm", "-o", PROBE.native], { stdio: "inherit" });
    if (built.status !== 0) throw new Error(`cc could not build ${PROBE.native}`);
  }
  return PROBE;
}

/** The built pair; a missing or stale one fails with the command that builds it. */
export function requireLibcProbe(): LibcProbe {
  const found = findLibcProbe();
  if (found === undefined) throw new Error(`${PROBE.wasm} or its native build is missing or stale; run pnpm build:wali-probe`);
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(Object.values(buildLibcProbe()).join("\n"));
