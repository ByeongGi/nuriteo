import { bootMachine, shutdown } from "./harness.ts";
import { sampleSpawns, summarize } from "./spawn-bench.ts";

const RUNS = Number(process.env["RUNS"] ?? "5");
const SPAWNS = Number(process.env["SPAWNS"] ?? "60");
const WARMUP = 5;
const label = process.env["RUNNER_ENTRY"] === undefined ? "node" : "node bundled";

for (let run = 1; run <= RUNS; run += 1) {
  const machine = await bootMachine(
    process.env["RUNNER_ENTRY"] === undefined ? undefined : new URL(process.env["RUNNER_ENTRY"])
  );
  await sampleSpawns(machine.shell, machine.reader, WARMUP);
  const summary = summarize(await sampleSpawns(machine.shell, machine.reader, SPAWNS));
  const fields = Object.entries(summary).map(
    ([key, { median, p99 }]) => `${key} ${median.toFixed(2)}/${p99.toFixed(2)}`
  );
  console.log(`${label} run ${run} (${SPAWNS} spawns, median/p99 ms): ${fields.join(", ")}`);
  await shutdown(machine);
}
