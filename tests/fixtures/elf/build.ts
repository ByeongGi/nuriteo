/**
 * What the ELF runner's tests run: the emulator, the portable C probe of ../wali-libc built
 * for riscv64 Linux (statically, and again against a shared libc) and for this machine, and
 * the Alpine binaries of tooling/elf/toolchain.ts. `pnpm build:elf-fixtures` builds them all;
 * tests call `requireElfFixtures`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { alpineFile, compileRiscv } from "../../../tooling/elf/toolchain.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE = fileURLToPath(new URL("../wali-libc/probe.c", import.meta.url));
const OUT = `${ROOT}target/elf-fixtures/`;
const EMULATOR = `${ROOT}target/wasm32-unknown-unknown/release/rv64_emu.wasm`;

/** Where the dynamic linker is in a Linux root, and where a test, which is not root, can put it. */
const INTERPRETER = "/lib/ld-musl-riscv64.so.1";
export const TEST_INTERPRETER = "/tmp/ld-musl-riscv64.so.1";

export type ElfFixtures = {
  /** crates/rv64-emu as a WebAssembly module. */
  readonly emulator: string;
  /** The probe as a static riscv64 program, as a dynamic one, and built for this machine. */
  readonly probe: string;
  readonly dynamicProbe: string;
  readonly native: string;
  /** Alpine's static busybox and its musl, the dynamic linker of `dynamicProbe`. */
  readonly busybox: string;
  readonly musl: string;
};

const FIXTURES = {
  emulator: EMULATOR,
  probe: `${OUT}libc-probe`,
  dynamicProbe: `${OUT}libc-probe-dynamic`,
  native: `${OUT}libc-probe-native`
};

const fresh = (file: string): boolean => fs.existsSync(file) && fs.statSync(file).mtimeMs >= fs.statSync(SOURCE).mtimeMs;

/**
 * Rewrites the dynamic linker's path in a program to `TEST_INTERPRETER`, which is as long. The
 * path is data in the file, so nothing else moves.
 */
function relocateInterpreter(file: string): void {
  const bytes = fs.readFileSync(file);
  const at = bytes.indexOf(INTERPRETER);
  if (at < 0 || bytes.indexOf(INTERPRETER, at + 1) >= 0) throw new Error(`${file} does not name ${INTERPRETER} once`);
  if (INTERPRETER.length !== TEST_INTERPRETER.length) throw new Error("the interpreter paths differ in length");
  bytes.write(TEST_INTERPRETER, at, "latin1");
  fs.writeFileSync(file, bytes);
}

export function buildElfFixtures(): ElfFixtures {
  const cargo = spawnSync("cargo", ["build", "-p", "rv64-emu", "--release", "--target", "wasm32-unknown-unknown"], {
    cwd: ROOT,
    stdio: "inherit"
  });
  if (cargo.status !== 0) throw new Error("cargo could not build rv64-emu");
  if (!fresh(FIXTURES.probe)) compileRiscv([SOURCE], FIXTURES.probe);
  if (!fresh(FIXTURES.dynamicProbe)) {
    compileRiscv([SOURCE], FIXTURES.dynamicProbe, { dynamic: true });
    relocateInterpreter(FIXTURES.dynamicProbe);
  }
  // No -Werror here: which unused results a host's libc warns about is the host's business.
  if (!fresh(FIXTURES.native)) {
    const built = spawnSync("cc", ["-O1", "-Wall", SOURCE, "-lm", "-o", FIXTURES.native], { stdio: "inherit" });
    if (built.status !== 0) throw new Error(`cc could not build ${FIXTURES.native}`);
  }
  return { ...FIXTURES, busybox: alpineFile("busybox"), musl: alpineFile("musl") };
}

/** The fixtures when all are built and none is older than the probe's source. */
export function findElfFixtures(): ElfFixtures | undefined {
  const built = fs.existsSync(EMULATOR) && fresh(FIXTURES.probe) && fresh(FIXTURES.dynamicProbe) && fresh(FIXTURES.native);
  const alpine = `${ROOT}target/elf-toolchain/alpine/`;
  const [busybox, musl] = [`${alpine}busybox.static`, `${alpine}ld-musl-riscv64.so.1`];
  return built && fs.existsSync(busybox) && fs.existsSync(musl) ? { ...FIXTURES, busybox, musl } : undefined;
}

/** The fixtures; missing or stale ones fail with the command that builds them. */
export function requireElfFixtures(): ElfFixtures {
  const found = findElfFixtures();
  if (found === undefined) throw new Error("the ELF fixtures are missing or stale; run pnpm build:elf-fixtures");
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(Object.values(buildElfFixtures()).join("\n"));
