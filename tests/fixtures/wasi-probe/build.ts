import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(new URL("./probe.rs", import.meta.url));
const OUT = fileURLToPath(new URL("../../../target/wasi-fixtures/", import.meta.url));

/** The probe built for WASI preview 1 and for this machine, and the directory holding both. */
export type Probe = { readonly wasm: string; readonly native: string; readonly dir: string };

/** Builds `probe.rs` both ways with rustc, unless both outputs are newer than the source. */
export function buildProbe(): Probe {
  const probe: Probe = { wasm: `${OUT}probe.wasm`, native: `${OUT}probe`, dir: OUT };
  fs.mkdirSync(OUT, { recursive: true });
  const changed = fs.statSync(SOURCE).mtimeMs;
  for (const [out, target] of [
    [probe.wasm, ["--target", "wasm32-wasip1"]],
    [probe.native, []]
  ] as const) {
    if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= changed) continue;
    const built = spawnSync("rustc", ["--edition", "2024", "-O", ...target, SOURCE, "-o", out], { encoding: "utf8" });
    if (built.status !== 0) {
      throw new Error(
        `rustc could not build ${out}; the WASI build needs \`rustup target add wasm32-wasip1\`\n${built.stderr}`
      );
    }
  }
  return probe;
}
