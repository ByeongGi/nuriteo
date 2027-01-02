/**
 * What the translator's code costs programs that compute: those of
 * tests/fixtures/elf/compute-bench.c, in microseconds of this thread's CPU time for a round,
 * and the loops of shared-bench.c over the process's own memory, in nanoseconds an access.
 *
 *   pnpm build:elf-fixtures && node packages/process-runtime/test/compute-bench.ts [other checkout]
 *
 * With the root of another checkout whose fixtures are built, its emulator and translator run
 * too, in turns with this one's: every round times each once, in an order that is reversed
 * every other round. A line has the medians of `ROUNDS` rounds and, of the rounds, the median
 * of this one's time over the other's. `INTERPRET=1` times the interpreters instead. With
 * `EXTENDED=1` and no other checkout the two are this one's, running the programs built for
 * RV64GC and built for a processor with Zba, Zbb, Zbs, Zicond and the others.
 */
import path from "node:path";

import { benchProgram, median, ROOT, startProcess, timeProcess } from "./bench-process.ts";
import type { Process } from "./bench-process.ts";

const ROUNDS = Number(process.env["ROUNDS"] ?? "21");
const ONLY = new RegExp(process.env["ONLY"] ?? "", "u");
const INTERPRETED = process.env["INTERPRET"] === "1";
const EXTENDED = process.env["EXTENDED"] === "1";
const HEAP = 4 << 20;
const MIB = 1 << 20;
/** The CPU time one measurement should take, and all before the first, for the engine to compile the code well. */
const SAMPLE_US = INTERPRETED ? 20_000 : 10_000;
const WARM_US = INTERPRETED ? 20_000 : Number(process.env["WARM_US"] ?? "1500000");

type Work = {
  readonly name: string;
  readonly source: string;
  readonly which: number;
  readonly accesses?: number;
  readonly flags?: readonly string[];
};
const WORKS: readonly Work[] = [
  ...["sort", "matrix", "hash", "map", "pack", "machine", "calls"].map((name, which) => ({
    name,
    source: "compute-bench",
    which
  })),
  ...["bodies", "escape", "norm", "single", "mixed"].flatMap((name, which) => [
    { name, source: "float-bench", which, flags: ["-ffp-contract=off"] },
    { name: `${name}, fused`, source: "float-bench", which },
    { name: `${name}, fused, flags`, source: "float-bench", which, flags: ["-DFLAGS"] }
  ]),
  { name: "checked", source: "float-bench", which: 5 },
  { name: "load 8 bytes", source: "shared-bench", which: 0, accesses: MIB / 8 },
  { name: "store 8 bytes", source: "shared-bench", which: 1, accesses: MIB / 8 },
  { name: "load 1 byte", source: "shared-bench", which: 2, accesses: MIB },
  { name: "load and store", source: "shared-bench", which: 3, accesses: MIB / 4 },
  { name: "load at random", source: "shared-bench", which: 5, accesses: MIB / 8 }
];

/** The microseconds of CPU time `rounds` rounds of `work` take, and what they compute. */
const time = (of: Process, work: Work, rounds: number): readonly [number, bigint] =>
  timeProcess(of, [work.which, of.heap, MIB, rounds], INTERPRETED);

const other = process.argv[2];
/** What runs in turns: a checkout, and for which processor it has the programs built. */
type Side = { readonly root: string; readonly extended: boolean };
const plain: Side = { root: ROOT, extended: false };
const sides: readonly Side[] =
  other !== undefined
    ? [{ root: path.resolve(other), extended: false }, plain]
    : EXTENDED
      ? [plain, { root: ROOT, extended: true }]
      : [plain];
const programs = new Map<string, Uint8Array>();
const program = ({ source, flags = [] }: Work, extended: boolean): Uint8Array => {
  const key = `${source} ${extended} ${flags.join(" ")}`;
  const built = programs.get(key) ?? benchProgram(source, extended, flags);
  programs.set(key, built);
  return built;
};

const ratios: number[] = [];
for (const work of WORKS.filter(({ name }) => ONLY.test(name))) {
  const processes = await Promise.all(
    sides.map(({ root, extended }) => startProcess(root, program(work, extended), HEAP))
  );
  let rounds = 1;
  for (const of of processes) {
    for (let spent = 0; spent < WARM_US;) {
      const [took] = time(of, work, rounds);
      spent += took;
      if (took < SAMPLE_US / 2) rounds *= 2;
    }
  }
  const results = processes.map((of) => time(of, work, rounds)[1]);
  if (new Set(results).size !== 1) throw new Error(`${work.name}: the two do not agree`);
  const taken: number[][] = processes.map(() => []);
  const order = processes.map((_, index) => index);
  for (let round = 0; round < ROUNDS; round += 1) {
    for (const index of round % 2 === 0 ? order : order.toReversed())
      taken[index]?.push(time(processes[index] as Process, work, rounds)[0] / rounds);
  }
  const unit = work.accesses === undefined ? ([1, "us"] as const) : ([1000 / work.accesses, "ns"] as const);
  const fields = taken.map((values) => `${(median(values) * unit[0]).toFixed(2)} ${unit[1]}`);
  const [before, after] = taken;
  let ratio = "";
  if (before !== undefined && after !== undefined) {
    const of = median(after.map((value, index) => value / (before[index] ?? Number.NaN)));
    ratios.push(of);
    ratio = `, ${((of - 1) * 100).toFixed(1)}%`;
  }
  console.log(`${work.name}: ${fields.join(" -> ")}${ratio}`);
}
if (ratios.length > 1) {
  const mean = Math.exp(ratios.reduce((sum, ratio) => sum + Math.log(ratio), 0) / ratios.length);
  console.log(`geometric mean: ${((mean - 1) * 100).toFixed(1)}%`);
}
