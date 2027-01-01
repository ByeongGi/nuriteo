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
import path from "node:path";

import { withArena } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { WINDOW } from "../src/elf/window.ts";
import { benchProgram, median, ROOT, startProcess, timeProcess } from "./bench-process.ts";
import type { Process } from "./bench-process.ts";

const ROUNDS = Number(process.env["ROUNDS"] ?? "15");
const BYTES = 1 << 20;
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

/** The nanoseconds of CPU time `passes` passes of a loop over the memory at `at` take, for each access. */
const time = (of: Process, loop: (typeof LOOPS)[number], at: number, passes: number): number =>
  (timeProcess(of, [loop.which, at, BYTES, passes])[0] * 1000) / (loop.accesses * passes);

const shared = withArena({ rv64: true }) as { readonly arena?: WebAssembly.Memory };
if (shared.arena === undefined) throw new Error("this engine has no shared memory");
shared.arena.grow(BYTES / 65_536);
const program = benchProgram("shared-bench");

const other = process.argv[2];
const checkouts = [...(other === undefined ? [] : [["other", path.resolve(other)] as const]), ["this", ROOT] as const];
type Case = { readonly label: string; readonly process: Process; readonly at: number };
for (const loop of LOOPS) {
  const cases: Case[] = [];
  for (const [name, root] of checkouts) {
    // A process for each case, as a unit is compiled for what it was seen to do.
    const alone = await startProcess(root, program, BYTES);
    const own = await startProcess(root, program, BYTES, shared.arena);
    const far = await startProcess(root, program, BYTES, shared.arena);
    cases.push({ label: `${name} alone`, process: alone, at: alone.heap });
    cases.push({ label: `${name} own`, process: own, at: own.heap });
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
