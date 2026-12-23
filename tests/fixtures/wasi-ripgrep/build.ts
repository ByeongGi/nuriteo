/**
 * ripgrep at a pinned version, built from crates.io with its own lockfile for WASI preview 1 and
 * for this machine, so a test can compare the two. `pnpm build:wasi-ripgrep` builds both into
 * target/wasi-fixtures (a few minutes the first time); tests call `requireRipgrep`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RIPGREP_VERSION = "14.1.1";
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const OUT = path.join(ROOT, "target/wasi-fixtures", `ripgrep-${RIPGREP_VERSION}`);

export type Ripgrep = { readonly wasm: string; readonly native: string };

const PATHS: Ripgrep = { wasm: path.join(OUT, "wasi/bin/rg.wasm"), native: path.join(OUT, "native/bin/rg") };

/** The built pair, or `undefined` when either is missing. */
export function findRipgrep(): Ripgrep | undefined {
  return fs.existsSync(PATHS.wasm) && fs.existsSync(PATHS.native) ? PATHS : undefined;
}

/** The built pair; a missing one fails with the command that builds it, so no test passes without its input. */
export function requireRipgrep(): Ripgrep {
  const found = findRipgrep();
  if (found === undefined) throw new Error(`ripgrep ${RIPGREP_VERSION} is not built in ${OUT}; run pnpm build:wasi-ripgrep`);
  return found;
}

function install(root: string, target: readonly string[]): void {
  const built = spawnSync(
    "cargo",
    ["install", "ripgrep", "--version", RIPGREP_VERSION, "--locked", "--root", root, ...target],
    { cwd: ROOT, stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: path.join(OUT, "build") } }
  );
  if (built.status !== 0) throw new Error(`cargo install ripgrep ${target.join(" ")} exited with ${built.status}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!fs.existsSync(PATHS.wasm)) install(path.join(OUT, "wasi"), ["--target", "wasm32-wasip1"]);
  if (!fs.existsSync(PATHS.native)) install(path.join(OUT, "native"), []);
  console.log(`ripgrep ${RIPGREP_VERSION}: ${PATHS.wasm}, ${PATHS.native}`);
}
