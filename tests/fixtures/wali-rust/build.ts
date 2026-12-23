/**
 * Builds the Rust probe twice: for `wasm32-wali-linux-musl` against the sysroot of tooling/wali,
 * and for this machine, so a test compares the two. `pnpm build:wali-rust` builds both.
 *
 * The WALI target is tier 3: there is no prebuilt standard library, so cargo builds it from
 * source (`-Zbuild-std`), which needs a nightly toolchain with `rust-src`. The nightly is pinned
 * by date; `rustup toolchain install <it> --profile minimal --component rust-src` installs it.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BUILTINS, sysroot, TARGET, wasiSdk } from "../../../tooling/wali/toolchain.ts";

export const RUST_NIGHTLY = "nightly-2026-12-20";
const RUST_TARGET = "wasm32-wali-linux-musl";

const HERE = fileURLToPath(new URL("./", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WORK = path.join(ROOT, "target/wali-rust");
const UNWIND = path.join(ROOT, "tooling/wali/unwind.c");
const SOURCES = [path.join(HERE, "src/main.rs"), path.join(HERE, "Cargo.toml"), fileURLToPath(import.meta.url)];

export type RustProbe = { readonly wasm: string; readonly native: string };
const PROBE: RustProbe = {
  wasm: path.join(ROOT, "target/wali-fixtures/rust-probe.wasm"),
  native: path.join(ROOT, "target/wali-fixtures/rust-probe")
};

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): void {
  // The repository pins another toolchain for its own crates; cargo is asked for this one by name.
  const ran = spawnSync(command, [...args], { stdio: ["ignore", "inherit", "inherit"], cwd: ROOT, env });
  if (ran.status !== 0) throw new Error(`${command} ${args.slice(0, 5).join(" ")} exited with ${ran.status}`);
}

const fresh = (file: string): boolean =>
  fs.existsSync(file) && SOURCES.every((source) => fs.statSync(file).mtimeMs >= fs.statSync(source).mtimeMs);

/** The built pair, or undefined when either is missing or older than its sources. */
export function findRustProbe(): RustProbe | undefined {
  return fresh(PROBE.wasm) && fresh(PROBE.native) ? PROBE : undefined;
}

export function buildRustProbe(): RustProbe {
  if (findRustProbe() !== undefined) return PROBE;
  const sdk = wasiSdk();
  const root = sysroot();
  const manifest = path.join(HERE, "Cargo.toml");
  fs.mkdirSync(path.join(WORK, "lib"), { recursive: true });
  fs.mkdirSync(path.dirname(PROBE.wasm), { recursive: true });

  // What std asks the linker for besides libc: an unwinder, which this target does not have.
  const unwind = path.join(WORK, "unwind.o");
  run(path.join(sdk, "bin/clang"), [`--target=${TARGET}`, "-O1", "-matomics", "-mbulk-memory", "-c", UNWIND, "-o", unwind]);
  fs.rmSync(path.join(WORK, "lib/libunwind.a"), { force: true });
  run(path.join(sdk, "bin/llvm-ar"), ["rcs", path.join(WORK, "lib/libunwind.a"), unwind]);

  const flags = [
    "-L",
    path.join(root, "lib"),
    "-L",
    path.join(WORK, "lib"),
    // rustc would link the startup objects of a musl it ships; this target ships none.
    "-C",
    "link-self-contained=no",
    "-C",
    `link-arg=${path.join(root, "lib/crt1.o")}`,
    "-C",
    "link-arg=--import-memory=wali,memory",
    "-C",
    "link-arg=--export-table",
    "-C",
    `link-arg=${BUILTINS(sdk)}`
  ];
  run(
    "cargo",
    [
      `+${RUST_NIGHTLY}`,
      "build",
      "--release",
      "-Zbuild-std=std,panic_abort",
      "--target",
      RUST_TARGET,
      "--manifest-path",
      manifest,
      "--target-dir",
      path.join(WORK, "target")
    ],
    {
      ...process.env,
      CARGO_TARGET_WASM32_WALI_LINUX_MUSL_LINKER: path.join(sdk, "bin/wasm-ld"),
      CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS: flags.join(" ")
    }
  );
  fs.copyFileSync(path.join(WORK, "target", RUST_TARGET, "release/rust-probe.wasm"), PROBE.wasm);

  run("cargo", [`+${RUST_NIGHTLY}`, "build", "--release", "--manifest-path", manifest, "--target-dir", path.join(WORK, "target")]);
  fs.copyFileSync(path.join(WORK, "target/release/rust-probe"), PROBE.native);
  return PROBE;
}

/** The built pair; a missing or stale one fails with the command that builds it. */
export function requireRustProbe(): RustProbe {
  const found = findRustProbe();
  if (found === undefined) throw new Error(`${PROBE.wasm} or its native build is missing or stale; run pnpm build:wali-rust`);
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(Object.values(buildRustProbe()).join("\n"));
