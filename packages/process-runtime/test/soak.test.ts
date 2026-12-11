// Thousands of short processes on one kernel with Node workers: `true`, `sh -c true` and a
// three-process pipeline, until SOAK_PROCESSES ran (default 3,000). After every few cycles the
// host must hold what an idle machine holds and the kernel heap must stay within a bound.
import assert from "node:assert/strict";

import { bootMachine, drain, shutdown, sleep, spawn, wait } from "./harness.ts";

const TARGET = Number(process.env["SOAK_PROCESSES"] ?? "3000");
const KERNEL_HEAP_GROWTH = 256 * 1024;
const CYCLE: readonly { readonly argv: readonly string[]; readonly stdout: string; readonly count: number; readonly processes: number }[] = [
  { argv: ["true"], stdout: "", count: 20, processes: 1 },
  { argv: ["sh", "-c", "true"], stdout: "", count: 10, processes: 1 },
  { argv: ["sh", "-c", "echo a | cat | wc -l"], stdout: "1\n", count: 5, processes: 3 }
];

const machine = await bootMachine();
try {
  const idle = await machine.client.processes();
  let warm: number | undefined;
  let ran = 0;
  for (let cycle = 1; ran < TARGET; cycle += 1) {
    for (const workload of CYCLE) {
      for (let index = 0; index < workload.count; index += 1) {
        const child = await spawn(machine, workload.argv);
        assert.equal(await drain(machine, child.stdoutFd), workload.stdout, workload.argv.join(" "));
        assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 0 }, workload.argv.join(" "));
        await machine.shell.close(child.stdoutFd);
      }
      ran += workload.count * workload.processes;
    }
    if (cycle % 5 !== 0 && ran < TARGET) continue;
    // A Node worker reports its exit asynchronously after the host terminates it.
    let snapshot = await machine.client.processes();
    for (let waited = 0; snapshot.runners > 0 && waited < 2_000; waited += 10) {
      await sleep(10);
      snapshot = await machine.client.processes();
    }
    const { heapBytes } = await machine.client.storageStats();
    warm ??= heapBytes;
    assert.deepEqual(
      { processes: snapshot.processes.length, channels: snapshot.channels, runners: snapshot.runners, threads: snapshot.threads },
      { processes: idle.processes.length, channels: idle.channels, runners: 0, threads: 0 },
      `after ${ran} processes the host holds no process, channel, runner or thread more than an idle machine`
    );
    assert.ok(heapBytes - warm <= KERNEL_HEAP_GROWTH, `after ${ran} processes the kernel heap grew ${heapBytes - warm} bytes since the first checkpoint`);
  }
  const { heapBytes } = await machine.client.storageStats();
  console.log(`process soak ok: ${ran} processes, host back to ${idle.processes.length} processes and ${idle.channels} channels, kernel heap ${warm} to ${heapBytes} bytes after the first checkpoint`);
} finally {
  await shutdown(machine);
}
