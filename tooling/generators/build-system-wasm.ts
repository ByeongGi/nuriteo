// Builds target/wasm32-unknown-unknown/debug/system_wasm.wasm so every host gives the same bytes.
//
// Panic locations in std code that system-wasm instantiates carry the path of std's source. rustc
// writes /rustc/<commit>/library/... unless the toolchain has the rust-src component, in which case
// it writes that component's path under the host's sysroot (a home directory on a developer's
// machine). Remapping the sysroot's source directory back to /rustc/<commit> gives the bytes a
// toolchain without rust-src gives. The workspace crates' own paths are already relative, and the
// crate has no registry dependencies.
//
//   node tooling/generators/build-system-wasm.ts
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";

export const SYSTEM_WASM_BUILD = "target/wasm32-unknown-unknown/debug/system_wasm.wasm";

export function buildSystemWasm(root: string, stdio: "inherit" | "pipe" = "inherit"): void {
  const rustc = (args: readonly string[]): string =>
    execFileSync("rustc", args, { cwd: root, encoding: "utf8" }).trim();
  const sysroot = rustc(["--print", "sysroot"]);
  const commit = /^commit-hash: (\S+)$/mu.exec(rustc(["-vV"]))?.[1];
  if (commit === undefined) throw new Error("rustc -vV printed no commit-hash");
  const remap = `--remap-path-prefix=${path.join(sysroot, "lib/rustlib/src/rust")}=/rustc/${commit}`;
  // CARGO_ENCODED_RUSTFLAGS takes precedence over RUSTFLAGS and keeps a sysroot path with spaces whole.
  const inherited =
    process.env["CARGO_ENCODED_RUSTFLAGS"] ?? (process.env["RUSTFLAGS"] ?? "").split(" ").filter(Boolean).join("\x1f");
  const result = spawnSync("cargo", ["build", "-p", "system-wasm", "--target", "wasm32-unknown-unknown"], {
    cwd: root,
    encoding: "utf8",
    stdio,
    // Incremental compilation partitions code differently, so its bytes differ; CI's toolchain
    // action turns it off, and a developer's cargo leaves it on. Pin it.
    env: {
      ...process.env,
      CARGO_INCREMENTAL: "0",
      CARGO_ENCODED_RUSTFLAGS: [inherited, remap].filter(Boolean).join("\x1f")
    }
  });
  if (result.status !== 0) {
    if (stdio === "pipe") console.error(result.stderr || result.stdout);
    throw new Error(`cargo build -p system-wasm exited with ${result.status ?? result.signal}`);
  }
}

if (import.meta.main) buildSystemWasm(process.cwd());
