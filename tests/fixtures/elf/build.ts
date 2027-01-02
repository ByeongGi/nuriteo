/**
 * What the ELF runner's tests run: the emulator, the portable C probe of ../wali-libc built
 * for riscv64 Linux (statically, and again against a shared libc) and for this machine, the
 * threads program of this directory built for both, and the Alpine binaries and packages of
 * tooling/elf/toolchain.ts. `pnpm build:elf-fixtures` builds them all;
 * tests call `requireElfFixtures`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { buildEmulator, EMULATOR } from "../../../tooling/elf/build-emulator.ts";
import { alpineFile, compileBpf, compileRiscv, EXTENDED_CPU, fetchAlpineRoot } from "../../../tooling/elf/toolchain.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE = fileURLToPath(new URL("../wali-libc/probe.c", import.meta.url));
const THREADS_SOURCE = fileURLToPath(new URL("./threads.c", import.meta.url));
const TRANSLATIONS_SOURCE = fileURLToPath(new URL("./translations.c", import.meta.url));
const EXTENSIONS_SOURCE = fileURLToPath(new URL("./extensions.c", import.meta.url));
const VECTORS_SOURCE = fileURLToPath(new URL("./vectors.c", import.meta.url));
const VECTOR_STATE_SOURCE = fileURLToPath(new URL("./vector-state.c", import.meta.url));
const CONNECT_SOURCE = fileURLToPath(new URL("./connect.bpf.c", import.meta.url));
const OUT = `${ROOT}target/elf-fixtures/`;

/** Where the dynamic linker is in a Linux root, and where a test, which is not root, can put it. */
export const INTERPRETER = "/lib/ld-musl-riscv64.so.1";
export const TEST_INTERPRETER = "/tmp/ld-musl-riscv64.so.1";

export type ElfFixtures = {
  /** crates/rv64-emu as a WebAssembly module. */
  readonly emulator: string;
  /**
   * The probe as a static riscv64 program, as a dynamic one that names `INTERPRETER`, the same
   * naming `TEST_INTERPRETER`, and built for this machine.
   */
  readonly probe: string;
  readonly sharedProbe: string;
  readonly dynamicProbe: string;
  readonly native: string;
  /** threads.c as a static riscv64 program and built for this machine. */
  readonly threads: string;
  readonly threadsNative: string;
  /** translations.c, which changes its code. */
  readonly translations: string;
  /** extensions.c, and the probe and threads.c built again for a processor with `EXTENDED_CPU`, their libc too. */
  readonly extensions: string;
  readonly extendedProbe: string;
  readonly extendedThreads: string;
  /** vectors.c, which runs the vector instructions, and vector-state.c, which looks at what the kernel does with them. */
  readonly vectors: string;
  readonly vectorState: string;
  /** connect.bpf.c, for the virtual machine of eBPF. */
  readonly connect: string;
  /** Alpine's static busybox and its musl, the dynamic linker of `dynamicProbe`. */
  readonly busybox: string;
  readonly musl: string;
};

const FIXTURES = {
  emulator: EMULATOR,
  probe: `${OUT}libc-probe`,
  sharedProbe: `${OUT}libc-probe-shared`,
  dynamicProbe: `${OUT}libc-probe-dynamic`,
  native: `${OUT}libc-probe-native`,
  threads: `${OUT}threads`,
  threadsNative: `${OUT}threads-native`,
  translations: `${OUT}translations`,
  extensions: `${OUT}extensions`,
  extendedProbe: `${OUT}libc-probe-extended`,
  extendedThreads: `${OUT}threads-extended`,
  vectors: `${OUT}vectors`,
  vectorState: `${OUT}vector-state`,
  connect: `${OUT}connect.bpf.o`
};

const fresh = (file: string, source = SOURCE): boolean =>
  fs.existsSync(file) && fs.statSync(file).mtimeMs >= fs.statSync(source).mtimeMs;

/** Builds `source` with this machine's compiler. No -Werror: which unused results a host's libc warns about is the host's business. */
function compileNative(source: string, out: string): void {
  const built = spawnSync("cc", ["-O1", "-Wall", source, "-lm", "-lpthread", "-o", out], { stdio: "inherit" });
  if (built.status !== 0) throw new Error(`cc could not build ${out}`);
}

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
  buildEmulator();
  if (!fresh(FIXTURES.probe)) compileRiscv([SOURCE], FIXTURES.probe);
  if (!fresh(FIXTURES.sharedProbe)) compileRiscv([SOURCE], FIXTURES.sharedProbe, { dynamic: true });
  if (!fresh(FIXTURES.dynamicProbe)) {
    fs.copyFileSync(FIXTURES.sharedProbe, FIXTURES.dynamicProbe);
    relocateInterpreter(FIXTURES.dynamicProbe);
  }
  if (!fresh(FIXTURES.native)) compileNative(SOURCE, FIXTURES.native);
  if (!fresh(FIXTURES.threads, THREADS_SOURCE)) compileRiscv([THREADS_SOURCE], FIXTURES.threads);
  if (!fresh(FIXTURES.threadsNative, THREADS_SOURCE)) compileNative(THREADS_SOURCE, FIXTURES.threadsNative);
  const extended = { flags: [`-mcpu=${EXTENDED_CPU}`] };
  if (!fresh(FIXTURES.translations, TRANSLATIONS_SOURCE))
    compileRiscv([TRANSLATIONS_SOURCE], FIXTURES.translations);
  if (!fresh(FIXTURES.extensions, EXTENSIONS_SOURCE)) compileRiscv([EXTENSIONS_SOURCE], FIXTURES.extensions, extended);
  if (!fresh(FIXTURES.extendedProbe)) compileRiscv([SOURCE], FIXTURES.extendedProbe, extended);
  if (!fresh(FIXTURES.extendedThreads, THREADS_SOURCE))
    compileRiscv([THREADS_SOURCE], FIXTURES.extendedThreads, extended);
  if (!fresh(FIXTURES.vectors, VECTORS_SOURCE)) compileRiscv([VECTORS_SOURCE], FIXTURES.vectors);
  if (!fresh(FIXTURES.vectorState, VECTOR_STATE_SOURCE))
    compileRiscv([VECTOR_STATE_SOURCE], FIXTURES.vectorState);
  if (!fresh(FIXTURES.connect, CONNECT_SOURCE)) compileBpf(CONNECT_SOURCE, FIXTURES.connect);
  fetchAlpineRoot();
  return { ...FIXTURES, busybox: alpineFile("busybox"), musl: alpineFile("musl") };
}

/** The fixtures when all are built and none is older than the probe's source. */
export function findElfFixtures(): ElfFixtures | undefined {
  const built = fs.existsSync(EMULATOR) && fresh(FIXTURES.probe) &&
    fresh(FIXTURES.sharedProbe) &&
    fresh(FIXTURES.dynamicProbe) &&
    fresh(FIXTURES.native) &&
    fresh(FIXTURES.threads, THREADS_SOURCE) &&
    fresh(FIXTURES.threadsNative, THREADS_SOURCE) &&
    fresh(FIXTURES.translations, TRANSLATIONS_SOURCE) &&
    fresh(FIXTURES.extensions, EXTENSIONS_SOURCE) &&
    fresh(FIXTURES.extendedProbe) &&
    fresh(FIXTURES.extendedThreads, THREADS_SOURCE) &&
    fresh(FIXTURES.vectors, VECTORS_SOURCE) &&
    fresh(FIXTURES.vectorState, VECTOR_STATE_SOURCE) &&
    fresh(FIXTURES.connect, CONNECT_SOURCE);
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
