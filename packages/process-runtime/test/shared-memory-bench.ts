/**
 * What an access to memory processes share costs translated code, next to one to the process's
 * own memory: the loops of tests/fixtures/elf/shared-bench.c over 1 MiB, in nanoseconds of this
 * thread's CPU time for each access.
 *
 * - `alone`: own memory, in a process that holds no shared page.
 * - `own`: own memory, in a process that holds some, whose code can reach them.
 * - `shared`: shared memory.
 *
 *   pnpm build:elf-fixtures && node packages/process-runtime/test/shared-memory-bench.ts [other checkout]
 *
 * With the root of another checkout, its translator runs too, in turns with this one's: every
 * round times each case once, in an order that is reversed every other round, and the medians
 * of `ROUNDS` rounds are printed.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { compileRiscv } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator, withArena } from "../../browser-host/src/kernel/cpu-emulator.ts";
import type { Emulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import type { ElfHost } from "../src/elf/host.ts";
import type { Jit as JitClass } from "../src/elf/jit.ts";
import { EXIT, Machine, REG } from "../src/elf/machine.ts";
import { PAGE, Space } from "../src/elf/space.ts";
import { WINDOW, WINDOW_SIZE } from "../src/elf/window.ts";

const ROUNDS = Number(process.env["ROUNDS"] ?? "15");
const BYTES = 1 << 20;
const ADDRESS_SPACE = 1 << 26;
/** Times a loop goes over the memory in one measurement, and before the first, to be compiled well. */
const PASSES = 40;
const WARM_PASSES = 400;
const LOOPS = [
  { name: "load 8 bytes", which: 0, accesses: BYTES / 8 },
  { name: "store 8 bytes", which: 1, accesses: BYTES / 8 },
  { name: "load 1 byte", which: 2, accesses: BYTES },
  { name: "load and store", which: 3, accesses: BYTES / 4 },
  { name: "store with release", which: 4, accesses: BYTES / 8 },
  { name: "load at random", which: 5, accesses: BYTES / 8 }
] as const;

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PROGRAM = `${ROOT}target/elf-fixtures/shared-bench`;

type Process = { readonly machine: Machine; readonly jit: JitClass; readonly entry: number; readonly own: number };

/** A process of the program under the translator of the checkout at `root`, which holds shared pages or none. */
async function start(root: string, emulator: Emulator, program: Uint8Array, shares: boolean): Promise<Process> {
  const { Jit } = (await import(
    pathToFileURL(path.join(root, "packages/process-runtime/src/elf/jit.ts")).href
  )) as typeof import("../src/elf/jit.ts");
  const machine = Machine.create(emulator, ADDRESS_SPACE);
  if (machine === undefined) throw new Error("no memory for a machine");
  const space = new Space(machine.size - PAGE, (from, to) => machine.bytes.fill(0, from, to));
  space.layout(16 << 20, 17 << 20, 18 << 20, 0);
  const header = new DataView(program.buffer, program.byteOffset, program.byteLength);
  const segments = Number(header.getBigUint64(32, true));
  for (let index = 0; index < header.getUint16(56, true); index += 1) {
    const at = segments + index * 56;
    if (header.getUint32(at, true) !== 1) continue;
    const [offset, address, size] = [8, 16, 32].map((field) => Number(header.getBigUint64(at + field, true)));
    machine.bytes.set(program.subarray(offset, (offset ?? 0) + (size ?? 0)), address);
  }
  const own = space.map(BYTES);
  if (own === undefined) throw new Error("no room for the memory");
  if (shares) {
    const held = space.map(WINDOW_SIZE / PAGE / 8);
    if (held === undefined) throw new Error("no room for the set of pages");
    machine.bytes.fill(0xff, held, held + BYTES / PAGE / 8);
    space.adoptHeld(held);
    machine.share(held);
  }
  const jit = Jit.create({ machine, space, scratch: undefined } as unknown as ElfHost, emulator.maxPages);
  if (jit === undefined) throw new Error("no room for the translator");
  return { machine, jit, entry: Number(header.getBigUint64(24, true)), own };
}

/** The nanoseconds of CPU time `passes` passes of a loop over the memory at `at` take, for each access. */
function time(process_: Process, loop: (typeof LOOPS)[number], at: number, passes: number): number {
  const { machine, jit, entry } = process_;
  [loop.which, at, BYTES, passes].forEach((value, index) => machine.setNumber(REG.a0 + index, value));
  machine.setNumber(REG.sp, 8 << 20);
  machine.pc = entry;
  const before = process.threadCpuUsage();
  let exit: number = EXIT.budget;
  while (exit === EXIT.budget) exit = jit.run(1 << 20);
  const used = process.threadCpuUsage(before);
  if (exit !== EXIT.ecall) throw new Error(`${loop.name} stopped with exit ${exit}`);
  return ((used.user + used.system) * 1000) / (loop.accesses * passes);
}

const median = (values: readonly number[]): number =>
  [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? Number.NaN;

const shared = withArena({ rv64: true }) as { readonly arena?: WebAssembly.Memory };
if (shared.arena === undefined) throw new Error("this engine has no shared memory");
shared.arena.grow(BYTES / 65_536);
const emulator: Emulator = { ...(await compileEmulator(fs.readFileSync(requireElfFixtures().emulator))), ...shared };
compileRiscv([`${ROOT}tests/fixtures/elf/shared-bench.c`], PROGRAM, {
  flags: ["-O2", "-Wl,--image-base=0x100000", "-Wl,--entry=bench"]
});
const program = new Uint8Array(fs.readFileSync(PROGRAM));

const other = process.argv[2];
const checkouts = [...(other === undefined ? [] : [["other", path.resolve(other)] as const]), ["this", ROOT] as const];
type Case = { readonly label: string; readonly process: Process; readonly at: number };
for (const loop of LOOPS) {
  const cases: Case[] = [];
  for (const [name, root] of checkouts) {
    // A process for each case, as a unit is compiled for what it was seen to do.
    const alone = await start(root, emulator, program, false);
    const own = await start(root, emulator, program, true);
    const far = await start(root, emulator, program, true);
    cases.push({ label: `${name} alone`, process: alone, at: alone.own });
    cases.push({ label: `${name} own`, process: own, at: own.own });
    cases.push({ label: `${name} shared`, process: far, at: WINDOW });
  }
  const taken = new Map<string, number[]>(cases.map(({ label }) => [label, []]));
  for (const { process: of, at } of cases) time(of, loop, at, WARM_PASSES);
  for (let round = 0; round < ROUNDS; round += 1) {
    for (const { label, process: of, at } of round % 2 === 0 ? cases : cases.toReversed())
      taken.get(label)?.push(time(of, loop, at, PASSES));
  }
  const fields = [...taken].map(([label, values]) => `${label} ${median(values).toFixed(2)}`);
  console.log(`${loop.name}: ${fields.join(", ")}`);
}
