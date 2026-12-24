/**
 * Builds crates/rv64-emu, the CPU emulator of the ELF runner, as a WebAssembly module. The
 * target and its flags are in the crate's own cargo configuration, which cargo reads only when
 * it runs in the crate's directory, and the output goes to a target directory of its own: the
 * workspace's other wasm builds keep their flags.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** The built module. */
export const EMULATOR = `${ROOT}target/rv64-emu/wasm32-unknown-unknown/release/rv64_emu.wasm`;

/** Runs cargo; returns the module's path. */
export function buildEmulator(): string {
  const cargo = spawnSync("cargo", ["build", "--locked", "--release", "--lib"], {
    cwd: `${ROOT}crates/rv64-emu`,
    stdio: ["ignore", "ignore", "inherit"]
  });
  if (cargo.status !== 0) throw new Error("cargo could not build rv64-emu");
  return EMULATOR;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(buildEmulator());
