/**
 * What vector instructions are worth in this process, in nanoseconds of thread CPU time.
 *
 * `node packages/process-runtime/test/vector-bench.ts` runs tests/fixtures/elf/vector-bench.c:
 * loops with and without them, by turns in one process; and the string functions of the C library
 * of Ubuntu 26.04, which has them with vectors, and of Debian 13, which has not, by turns of the
 * two libraries. Medians. `INTERPRET=1` has the emulator translate nothing. Fetches both roots.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { debianRoot } from "../../../tooling/elf/debian.ts";
import { compileRiscv } from "../../../tooling/elf/toolchain.ts";
import { ubuntuRoot } from "../../../tooling/elf/ubuntu.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, installRoot, shutdown, spawn, wait, type RootEntry } from "./harness.ts";

const SOURCE = fileURLToPath(new URL("../../../tests/fixtures/elf/vector-bench.c", import.meta.url));
const OUT = fileURLToPath(new URL("../../../target/elf-fixtures/vector-bench", import.meta.url));
const TURNS = 3;
const LOADER = "ld-linux-riscv64-lp64d.so.1";
const LIBRARY = /\/(ld-linux-riscv64-lp64d\.so\.1|libc\.so\.6)$/u;

const flags = ["-mcpu=baseline_rv64+v", "-fno-vectorize", "-fno-slp-vectorize", "-fno-builtin"];
compileRiscv([SOURCE], OUT, { flags, target: "riscv64-linux-gnu.2.38", dynamic: true });

/** The loader and the C library of a root, in a directory of their own. */
function library(name: string, root: readonly RootEntry[]): RootEntry[] {
  const files = root.filter((entry) => entry.kind === "file" && LIBRARY.test(`/${entry.path}`));
  return files.map((entry) => ({ ...entry, path: `${name}/${entry.path.split("/").at(-1) ?? ""}` }));
}

const rv64 = await compileEmulator(fs.readFileSync(requireElfFixtures().emulator), {
  translate: process.env["INTERPRET"] === undefined
});
const machine = await bootMachine(undefined, [], { rv64 });
try {
  const root = await asRoot(machine);
  await installRoot(root.shell, [
    { kind: "dir", path: "ubuntu", mode: 0o755 },
    { kind: "dir", path: "debian", mode: 0o755 },
    ...library("ubuntu", ubuntuRoot()),
    ...library("debian", debianRoot()),
    { kind: "file", path: "bench", mode: 0o755, bytes: new Uint8Array(fs.readFileSync(OUT)) }
  ]);
  const run = async (name: string, mode: string): Promise<string[][]> => {
    const argv = [LOADER, "--library-path", `/${name}`, "/bench", mode];
    const child = await spawn(machine, argv, { path: `/${name}/${LOADER}` });
    const output = await drain(machine, child.stdoutFd);
    const status = await wait(machine, child.pid);
    if (status.kind !== "exited" || status.code !== 0) throw new Error(`${JSON.stringify(status)} ${output}`);
    return output
      .trim()
      .split("\n")
      .map((line) => line.split(" "));
  };
  const median = (values: readonly number[]): number => values.toSorted((a, b) => a - b)[values.length >> 1] ?? 0;
  const loops: string[][][] = [];
  const libraries: { readonly debian: string[][]; readonly ubuntu: string[][] }[] = [];
  for (let turn = 0; turn < TURNS; turn += 1) {
    loops.push(await run("ubuntu", "loops"));
    libraries.push({ debian: await run("debian", "library"), ubuntu: await run("ubuntu", "library") });
  }
  const row = (what: string, scalar: number, vector: number): void =>
    console.log(
      `${what.padEnd(20)} ${String(scalar).padStart(8)} ${String(vector).padStart(8)} ${(scalar / vector).toFixed(2).padStart(6)}`
    );
  console.log("ns                     scalar   vector  ratio");
  loops[0]?.forEach(([name, size], at) => {
    const of = (column: number): number => median(loops.map((lines) => Number(lines[at]?.[column])));
    row(`${name} ${size}`, of(2), of(3));
  });
  console.log("ns                     Debian   Ubuntu  ratio");
  libraries[0]?.debian.forEach(([name, size], at) => {
    const of = (which: "debian" | "ubuntu"): number => median(libraries.map((lines) => Number(lines[which][at]?.[2])));
    row(`${name} ${size}`, of("debian"), of("ubuntu"));
  });
} finally {
  await shutdown(machine);
}
