import assert from "node:assert/strict";

import {
  AsyncClient,
  attachChannel,
  ChannelClosedError,
  ERRNO,
  FRAME,
  FRAME_FIELD,
  input,
  KernelDiedError,
  KernelServer,
  output,
  ParkClosedError,
  SLOT_STATE,
  SyscallError
} from "../../src/kernel-channel/index.ts";
import { publish, takeResponse, waitAsyncWhilePending } from "../../src/kernel-channel/client-slot.ts";
import type { SlotName } from "../../src/kernel-channel/index.ts";
import { checksumReply, createFakeKernel, NR } from "./fake-kernel.ts";
import type { FakeHostEvent } from "./fake-kernel.ts";
import { withTimeout } from "./harness.ts";

const realWait = Atomics.wait;
let blockingWaits = 0;
Atomics.wait = (): never => {
  blockingWaits += 1;
  throw new Error("Atomics.wait called on a thread that must not block");
};

function startKernel() {
  const server = new KernelServer<FakeHostEvent>({ spinBudget: 0 });
  const kernel = createFakeKernel(server);
  const running = server.run(kernel);
  const client = (capacity?: Readonly<Record<SlotName, number>>) => {
    const opened = server.openChannel(capacity);
    return { task: opened.task, client: new AsyncClient(attachChannel(opened.endpoint)) };
  };
  return { server, running, client };
}

async function rejectsWith(
  promise: Promise<unknown>,
  check: (error: unknown) => boolean,
  label: string
): Promise<void> {
  await assert.rejects(withTimeout(promise, 2000, label), check, label);
}

const isErrno = (errno: number) => (error: unknown) => error instanceof SyscallError && error.errno === errno;
const isDead = (error: unknown) => error instanceof KernelDiedError && error.errno === ERRNO.EIO;

function pending(promise: Promise<unknown>, ms = 20): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => false,
      () => false
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), ms))
  ]);
}

{
  const { server, running, client } = startKernel();
  const a = client();
  const b = client();

  assert.equal((await a.client.call(NR.getpid, [])).value, a.task, "the server, not the client, names the task");
  assert.notEqual(a.task, b.task);

  const payload = new TextEncoder().encode("checksummed payload");
  const sum = await a.client.call(NR.checksum, [9, input(payload), payload.byteLength, output(payload.byteLength)]);
  const expected = checksumReply(9, payload);
  assert.equal(sum.value, expected.ret);
  assert.deepEqual(sum.outputs[0], expected.echo);

  await rejectsWith(a.client.call(12345, []), isErrno(ERRNO.ENOSYS), "unknown syscall surfaces its errno");

  const queued = Array.from({ length: 50 }, (_value, seq) =>
    a.client.call(NR.checksum, [seq, input(payload), payload.byteLength, output(payload.byteLength)])
  );
  const results = await Promise.all(queued);
  assert.deepEqual(
    results.map((result) => result.value),
    results.map((_result, seq) => checksumReply(seq, payload).ret),
    "queued calls keep their order"
  );

  const read = a.client.call(NR.read, [0, output(16), 16]);
  assert.equal(await pending(read), true, "read on an empty pipe stays blocked");
  assert.equal(server.isBlocked(a.task, "sync"), true);
  const wrote = await b.client.call(NR.write, [0, input(new TextEncoder().encode("hello")), 5]);
  assert.equal(wrote.value, 5);
  const delivered = await withTimeout(read, 2000, "blocked read completed by a write");
  assert.equal(delivered.value, 5);
  assert.equal(new TextDecoder().decode(delivered.outputs[0]?.subarray(0, delivered.value)), "hello");

  const parked = a.client.park(NR.waitHost, []);
  for (let call = 0; call < 10; call += 1) {
    assert.equal((await a.client.call(NR.getpid, [])).value, a.task, "sync slot works while park is pending");
  }
  assert.equal(await pending(parked), true);
  server.postHostEvent({ kind: "wake", value: 42 });
  assert.equal((await withTimeout(parked, 2000, "park woken by a host event")).value, 42);

  const sleepStarted = performance.now();
  await withTimeout(a.client.call(NR.nanosleep, [15]), 2000, "nanosleep driven by wakeAt");
  assert.ok(performance.now() - sleepStarted >= 14, "timer fires no earlier than its deadline");

  const signalled = a.client.call(NR.read, [0, output(4), 4]);
  await pending(signalled);
  server.postHostEvent({ kind: "signal", task: a.task, signal: 2 });
  await rejectsWith(signalled, isErrno(ERRNO.EINTR), "signal interrupts a blocked call");
  assert.equal(Atomics.load(a.client.channel.words, 0), 2, "signal word set for the client");

  const overflow = client();
  const overflowRead = overflow.client.call(NR.read, [0, output(4), 4]);
  await pending(overflowRead);
  assert.throws(
    () => server.complete(overflow.task, "sync", 8, new Uint8Array(8)),
    RangeError,
    "complete cannot write past out_len"
  );
  assert.equal(server.complete(overflow.task, "sync", 4, Uint8Array.of(1, 2, 3, 4)), true);
  assert.deepEqual([...((await overflowRead).outputs[0] ?? [])], [1, 2, 3, 4]);

  const small = client({ sync: FRAME.headerLength + 64, park: FRAME.headerLength + 64 });
  await rejectsWith(
    small.client.call(NR.write, [0, input(new Uint8Array(65)), 65]),
    isErrno(ERRNO.E2BIG),
    "frame larger than the slot"
  );
  assert.equal(
    Atomics.load(small.client.channel.words, small.client.channel.slots.sync.stateIndex),
    SLOT_STATE.idle,
    "rejected call never left idle"
  );
  assert.equal((await small.client.call(NR.getpid, [])).value, small.task, "slot still usable after E2BIG");

  const liar = client({ sync: FRAME.headerLength + 64, park: FRAME.headerLength + 64 });
  const { sync: liarSync, park: liarPark } = liar.client.channel.slots;
  liarPark.frame.bytes.fill(0xab);
  const forged = publish(liar.client.channel, liarSync, NR.getpid, []);
  liarSync.frame.view.setUint32(FRAME_FIELD.inLen, FRAME.maxDataLength, true);
  await withTimeout(waitAsyncWhilePending(liar.client.channel, forged), 2000, "forged frame answered");
  assert.throws(
    () => takeResponse(liar.client.channel, forged, (result) => result),
    isErrno(ERRNO.EINVAL),
    "forged in_len is rejected by the decoder"
  );
  assert.ok(
    liarPark.frame.bytes.every((byte) => byte === 0xab),
    "neighbor park frame untouched"
  );

  const doomed = client();
  const doomedRead = doomed.client.call(NR.read, [0, output(4), 4]);
  await pending(doomedRead);
  assert.equal(server.closeChannel(doomed.task), true);
  assert.equal(server.closeChannel(doomed.task), false, "close is idempotent");
  assert.equal(server.complete(doomed.task, "sync", 0), false, "completing a removed channel is a no-op");
  await rejectsWith(
    doomedRead,
    (error) =>
      error instanceof ChannelClosedError && !(error instanceof KernelDiedError) && error.errno === ERRNO.ESRCH,
    "close wakes the waiter with ChannelClosedError, not kernel death"
  );
  await rejectsWith(
    doomed.client.call(NR.read, [0, output(4), 4]),
    (error) => error instanceof ChannelClosedError,
    "and every later call fails the same way"
  );

  const exiting = client();
  const before = server.channelCount;
  const exitCall = exiting.client.call(NR.exitGroup, [0]);
  assert.equal(await pending(exitCall, 30), true, "exit_group never answers");
  assert.equal(server.channelCount, before - 1, "exited channel leaves the registry");

  const cancelled = a.client.park(NR.waitHost, []);
  a.client.parkClient.close();
  await rejectsWith(cancelled, (error) => error instanceof ParkClosedError, "park cancelled on close");
  await rejectsWith(
    a.client.park(NR.waitHost, []),
    (error) => error instanceof ParkClosedError,
    "closed park stays closed"
  );

  server.stop();
  await withTimeout(running, 2000, "server stops");
}

{
  const { server, running, client } = startKernel();
  const a = client();
  const b = client();
  const waits = [
    a.client.call(NR.read, [0, output(4), 4]),
    b.client.call(NR.waitHost, []),
    b.client.park(NR.waitHost, [])
  ];
  for (const wait of waits) assert.equal(await pending(wait), true);
  server.fail();
  for (const wait of waits) await rejectsWith(wait, isDead, "kernel death wakes every waiter with EIO");
  await rejectsWith(a.client.call(NR.getpid, []), isDead, "calls after death fail fast");
  const late = client();
  await rejectsWith(late.client.call(NR.getpid, []), isDead, "a channel opened after death is dead");
  await withTimeout(running, 2000, "server loop ends on death");
}

{
  const { running, client } = startKernel();
  const a = client();
  const b = client();
  const waiting = b.client.call(NR.read, [0, output(4), 4]);
  await pending(waiting);
  const trap = a.client.call(NR.trap, []);
  await assert.rejects(withTimeout(running, 2000, "trap ends the loop"), /fake kernel trap/);
  await rejectsWith(trap, isDead, "the trapping call fails with EIO");
  await rejectsWith(waiting, isDead, "other waiters fail with EIO");
}

Atomics.wait = realWait;
assert.equal(blockingWaits, 0, "async client never calls Atomics.wait");
console.log("kernel-channel server test ok");
