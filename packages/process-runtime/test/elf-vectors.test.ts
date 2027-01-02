/**
 * The vector extension, RVV 1.0 with registers of 128 bits (crates/rv64-emu/src/vector.rs and
 * src/elf/vector.ts), and what the kernel does with its registers.
 *
 * - tests/fixtures/elf/vectors.c, which runs every instruction on edge values and pseudo-random
 *   ones in many shapes, by the interpreter alone and with the translator. Both must print what
 *   QEMU 10.0.0 did, in vectors.expected.txt. To write that file again, which takes podman and
 *   fetches QEMU from Alpine Linux:
 *
 *     node packages/process-runtime/test/elf-vectors.test.ts --write
 *
 * - tests/fixtures/elf/vector-state.c, which looks at signal frames, `prctl`, threads, children,
 *   `ptrace` and a core dump. QEMU's user mode is no Linux there, so STATE says what Linux 6.18
 *   does by its source: arch/riscv/kernel/signal.c, vector.c and ptrace.c.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait } from "./harness.ts";

const EXPECTED = fileURLToPath(new URL("../../../tests/fixtures/elf/vectors.expected.txt", import.meta.url));
const MODES = ["compute", "float", "memory", "shape"];
const title = (mode: string): string => `== ${mode}\n`;
const fixtures = requireElfFixtures();
const QEMU_CPU = "rv64,v=on,vlen=128,elen=64,zvbb=on,zvbc=on,zvfh=on,zvfhmin=on,zfh=on";

if (process.argv.includes("--write")) {
  const script = [
    "apk add --no-cache qemu-riscv64 >&2",
    "qemu-riscv64 --version >&2",
    ...MODES.map((mode) => `echo "== ${mode}"; qemu-riscv64 -cpu ${QEMU_CPU} /fixtures/vectors ${mode}`)
  ].join(" && ");
  const mount = `${path.dirname(fixtures.vectors)}:/fixtures:ro`;
  const ran = spawnSync("podman", ["run", "--rm", "-v", mount, "docker.io/library/alpine:3.22", "sh", "-c", script], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"]
  });
  assert.equal(ran.status, 0, "QEMU did not run the program");
  fs.writeFileSync(EXPECTED, ran.stdout);
  process.exit(0);
}

const STATE: Readonly<Record<string, string>> = {
  signals: `
no vectors in the frame, and 0 after
magic 53465457 size 568 vstart 0 vl 5 vtype 49 vcsr 5 vlenb 16
registers as given, at their address: 1
then 0 0, and aligned: 1
after: 0 wrong, vl 3 vcsr 5
magic 53465457 size 568 vstart 0 vl 5 vtype 49 vcsr 5 vlenb 16
registers as given, at their address: 1
then 0 0, and aligned: 1
a wrong size: signal 11
`,
  control: `
hwcap 1, smallest stack 1664
at first: 2, and run: 1
off: 1, 3: 22, next 3: 22, more: 22
only the next off: 0, now 6
a new program: 1, and run: 0, on: 0, and run: 1
a new program: 2, and run: 1
all after off: 0, now 22
a new program: 21, and run: 0, on: 0, and run: 1
a new program: 2, and run: 1
in a thread: 22
`,
  tasks: `
threads: 0 wrong
child: 0
`,
  ptrace: `
stop 0: EINVAL
stop 1: 552 bytes, vl 5 vtype 49 vcsr 5 vlenb 16, registers as given
another vlenb: 22
set: 0
the child found what was set: 1
`,
  dump: `
signal 5, a core: 1
LINUX: 552 bytes, vl 5 vtype 49 vcsr 5 vlenb 16, registers as given
`
};

const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
for (const translate of [false, true]) {
  const machine = await bootMachine(undefined, [], { rv64: { ...rv64, translate } });
  const run = async (program: string, mode: string): Promise<string> => {
    const child = await spawn(machine, [`/home/user/${program}`, mode], { path: `/home/user/${program}` });
    const output = await drain(machine, child.stdoutFd);
    const status = JSON.stringify(await wait(machine, child.pid));
    assert.equal(status, '{"kind":"exited","code":0}', `${program} ${mode} ended with ${output.slice(-200)}`);
    return output;
  };
  const by = translate ? "translated" : "interpreted";
  try {
    await installRoot(
      (await asRoot(machine)).shell,
      Object.entries({ vectors: fixtures.vectors, "vector-state": fixtures.vectorState }).map(([name, file]) => ({
        kind: "file",
        path: `home/user/${name}`,
        mode: 0o755,
        bytes: new Uint8Array(fs.readFileSync(file))
      }))
    );
    await machine.shell.chdir("/workspace");
    let printed = "";
    for (const mode of MODES) printed += title(mode) + (await run("vectors", mode));
    const expected = fs.readFileSync(EXPECTED, "utf8");
    assert.deepEqual(printed.split("\n"), expected.split("\n"), `${by}, an instruction does not do what QEMU's does`);
    console.log(`  ok ${by}: ${expected.trimEnd().split("\n").length - MODES.length} lines of results are QEMU's`);
    for (const [mode, told] of Object.entries(STATE)) assert.equal(`\n${await run("vector-state", mode)}`, told, mode);
    console.log(`  ok ${by}: signals, prctl, threads, ptrace and a core dump have the registers as Linux does`);
  } catch (failure) {
    throw await explain(machine, failure);
  } finally {
    await shutdown(machine);
  }
}
console.log("the vector extension");
