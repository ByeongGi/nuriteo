import assert from "node:assert/strict";

import { AsyncClient, attachChannel, input, markEndpointDead, output } from "../../src/kernel-channel/index.ts";
import { NR } from "./fake-kernel.ts";
import { ClientProcess, KernelProcess, message, nowMs, num, str, withTimeout } from "./harness.ts";
import type { Message } from "./harness.ts";

const STRESS = process.env["KERNEL_CHANNEL_STRESS"] === "1";
const HAMMER_CALLS = STRESS ? 50_000 : 2_000;
const STRESS_CALLS = STRESS ? 100_000 : 10_000;
const DEADLINE_MS = STRESS ? 600_000 : 20_000;
const DEATH_BOUND_MS = 1_000;

async function waitForBlocked(kernel: KernelProcess, count: number): Promise<Message[]> {
  const blocked: Message[] = [];
  while (blocked.length < count) blocked.push(await withTimeout(kernel.blocked(), 5_000, "client blocked in the kernel"));
  return blocked;
}

for (const clients of [1, 2, 8, 16]) {
  const kernel = new KernelProcess();
  const channels = await kernel.open(clients);
  const progress = new Int32Array(new SharedArrayBuffer(clients * Int32Array.BYTES_PER_ELEMENT));
  const workers = channels.map((opened, index) => new ClientProcess("hammer", opened.endpoint, {
    calls: HAMMER_CALLS,
    maxPayload: 1024,
    seed: 1000 + index,
    index,
    progress: progress.buffer
  }));
  const results = workers.map((worker) => worker.result());
  await withTimeout(Promise.race(results), DEADLINE_MS, `first of ${clients} hammering clients`);
  const snapshot = Array.from(progress);
  const finished = await withTimeout(Promise.all(results), DEADLINE_MS, `${clients} hammering clients`);
  const mismatches = finished.reduce((sum, result) => sum + num(result, "mismatches"), 0);
  assert.equal(mismatches, 0, `${clients} clients: every checksum and echo matched`);
  const fairness = Math.min(...snapshot) / Math.max(...snapshot);
  const stats = await kernel.stop();
  assert.equal(num(stats, "calls"), clients * HAMMER_CALLS, `${clients} clients: kernel handled every call exactly once`);
  console.log(`  hammer ${clients} clients x ${HAMMER_CALLS} calls: 0 mismatches, fairness min/max progress ${fairness.toFixed(2)} when the first finished, kernel parks ${num(stats, "parks")}`);
}

{
  const kernel = new KernelProcess();
  const [opened] = await kernel.open(1);
  assert.ok(opened);
  const worker = new ClientProcess("parkAndSync", opened.endpoint, { syncCalls: 500 });
  await waitForBlocked(kernel, 1);
  const progress = await withTimeout(worker.inbox.next("progress"), 5_000, "sync calls while parked");
  assert.equal(progress["parkedDuringSync"], true, "park request outstanding during sync calls");
  assert.equal(num(progress, "pid"), opened.task);
  kernel.host({ kind: "wake", value: 7 });
  assert.equal(num(await withTimeout(worker.result(), 5_000, "park woken"), "parkValue"), 7);
  await kernel.stop();
}

{
  const kernel = new KernelProcess();
  const [readerChannel, signalChannel, sleepChannel, mainChannel] = await kernel.open(4);
  assert.ok(readerChannel && signalChannel && sleepChannel && mainChannel);
  const main = new AsyncClient(attachChannel(mainChannel.endpoint));

  const reader = new ClientProcess("pipeRead", readerChannel.endpoint, { count: 16 });
  await waitForBlocked(kernel, 1);
  await main.call(NR.write, [0, input(new TextEncoder().encode("ping")), 4]);
  const read = await withTimeout(reader.result(), 5_000, "blocked read completed later");
  assert.equal(str(read, "text").slice(0, num(read, "value")), "ping");

  const signalled = new ClientProcess("signalRead", signalChannel.endpoint);
  await waitForBlocked(kernel, 1);
  kernel.host({ kind: "signal", task: signalChannel.task, signal: 2 });
  const interrupted = await withTimeout(signalled.result(), 5_000, "signal interrupts the blocked read");
  assert.equal(num(interrupted, "errno"), 4, "EINTR");
  assert.deepEqual(interrupted["signals"], [2], "signal callback ran once, after the call, and the ack cleared the word");
  assert.equal(num(interrupted, "afterAck"), signalChannel.task);

  const sleeper = new ClientProcess("sleep", sleepChannel.endpoint, { ms: 20 });
  assert.ok(num(await withTimeout(sleeper.result(), 5_000, "nanosleep"), "elapsed") >= 19, "kernel timer woke the sleeper on time");
  await kernel.stop();
}

{
  const kernel = new KernelProcess();
  const opened = await kernel.open(6);
  const [doomedA, doomedB, survivorA, survivorB, doomedReader, mainChannel] = opened;
  assert.ok(doomedA && doomedB && survivorA && survivorB && doomedReader && mainChannel);
  const progress = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
  const hammer = (index: number, channel: (typeof opened)[number]) =>
    new ClientProcess("hammer", channel.endpoint, { calls: 1e9, maxPayload: 256, seed: index + 7, index, progress: progress.buffer });
  const workers = [hammer(0, doomedA), hammer(1, doomedB), hammer(2, survivorA), hammer(3, survivorB)];
  const reader = new ClientProcess("pipeRead", doomedReader.endpoint, { count: 4 });
  await waitForBlocked(kernel, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const [first, second] = workers;
  assert.ok(first && second);
  await Promise.all([first.terminate(), second.terminate(), reader.terminate()]);
  for (const dead of [doomedA, doomedB, doomedReader]) assert.equal(await kernel.close(dead.task), true, "registry drops a dead client's channel");
  const before = [Atomics.load(progress, 2), Atomics.load(progress, 3)];
  await new Promise((resolve) => setTimeout(resolve, 100));
  const after = [Atomics.load(progress, 2), Atomics.load(progress, 3)];
  assert.ok(after.every((count, index) => count > (before[index] ?? 0) + 100), `survivors keep running: ${before} -> ${after}`);

  const main = new AsyncClient(attachChannel(mainChannel.endpoint));
  await withTimeout(main.call(NR.write, [0, input(new TextEncoder().encode("left")), 4]), 5_000, "write after the reader died");
  const [lateReaderChannel] = await kernel.open(1);
  assert.ok(lateReaderChannel);
  const lateReader = new ClientProcess("pipeRead", lateReaderChannel.endpoint, { count: 4 });
  assert.equal(str(await withTimeout(lateReader.result(), 5_000, "a new reader gets the data"), "text"), "left");
  await Promise.all(workers.slice(2).map((worker) => worker.terminate()));
  await kernel.stop();
  console.log(`  client death: survivors progressed ${before} -> ${after} in 100 ms after 3 clients died mid-call`);
}

for (const death of ["trap", "terminated"] as const) {
  const kernel = new KernelProcess();
  const opened = await kernel.open(4);
  const mainChannel = opened.pop();
  assert.ok(mainChannel);
  const workers = opened.map((channel) => new ClientProcess("awaitDeath", channel.endpoint));
  const main = new AsyncClient(attachChannel(mainChannel.endpoint));
  const mainWaits = [main.call(NR.read, [0, output(4), 4]), main.park(NR.waitHost, [])].map((wait) =>
    wait.then(() => ({ name: "resolved", at: nowMs() }), (error: unknown) => ({ name: error instanceof Error ? error.name : "unknown", at: nowMs() }))
  );
  await waitForBlocked(kernel, opened.length * 2 + 2);
  const diedAt = nowMs();
  if (death === "trap") {
    kernel.host({ kind: "trap" });
  } else {
    await kernel.inbox.worker.terminate();
    for (const channel of [...opened, mainChannel]) markEndpointDead(channel.endpoint);
  }
  const outcomes: Message[] = [];
  for (const worker of workers) {
    const result = await withTimeout(worker.result(), 5_000, `client after kernel ${death}`);
    outcomes.push(message(result["sync"]), message(result["park"]));
  }
  outcomes.push(...(await withTimeout(Promise.all(mainWaits), 5_000, "main thread after kernel death")));
  for (const outcome of outcomes) {
    assert.equal(outcome["name"], "KernelDiedError", `every waiter fails with EIO after kernel ${death}`);
    assert.ok(num(outcome, "at") - diedAt < DEATH_BOUND_MS, `woke within ${DEATH_BOUND_MS} ms of kernel ${death}`);
  }
  const slowest = Math.max(...outcomes.map((outcome) => num(outcome, "at") - diedAt));
  if (death === "trap") await kernel.inbox.worker.terminate();
  console.log(`  kernel ${death}: ${outcomes.length} waiters threw KernelDiedError, slowest after ${slowest.toFixed(1)} ms`);
}

// Liveness of the doorbell under a kernel that parks after every pass. Whether a wakeup can be lost
// is settled by doorbell-interleaving.test.ts over every interleaving; here every call must be
// answered exactly once. With one client nothing else rings the bell, so a lost wakeup hangs the
// run until the deadline.
for (const clients of [1, 2, 8]) {
  const kernel = new KernelProcess({ spinBudget: 0 });
  const opened = await kernel.open(clients);
  const workers = opened.map((channel, index) => new ClientProcess("hammer", channel.endpoint, {
    calls: STRESS_CALLS,
    maxPayload: 64,
    seed: 77 + index,
    gapMax: 0.05,
    spinBudget: index % 2 === 0 ? 0 : 2000
  }));
  const finished = await withTimeout(Promise.all(workers.map((worker) => worker.result())), DEADLINE_MS, `doorbell stress with ${clients} clients`);
  const stats = await kernel.stop();
  assert.equal(finished.reduce((sum, result) => sum + num(result, "mismatches"), 0), 0);
  assert.equal(num(stats, "calls"), clients * STRESS_CALLS, `${clients} clients: kernel answered every call exactly once`);
  assert.ok(num(stats, "parks") >= STRESS_CALLS / 2, `kernel parked often (${num(stats, "parks")} parks)`);
  console.log(`  doorbell stress: ${clients} clients x ${STRESS_CALLS} calls, ${num(stats, "parks")} kernel parks, every call answered once`);
}

console.log("kernel-channel workers test ok");
