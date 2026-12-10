import { parentPort, workerData } from "node:worker_threads";

import { attachChannel, input, output, ParkClient, SyncClient, SyscallError } from "../../src/kernel-channel/index.ts";
import type { Channel } from "../../src/kernel-channel/index.ts";
import { checksumReply, NR } from "./fake-kernel.ts";
import { endpoint, message, nowMs, num, str } from "./harness.ts";
import type { Message } from "./harness.ts";

const port = parentPort;
if (port === null) throw new Error("client-worker must run in a worker thread");

const data = message(workerData);
const params = message(data["params"]);
const channel = attachChannel(endpoint(data["endpoint"]));

function random(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function errorFields(error: unknown): Message {
  if (error instanceof SyscallError) return { name: error.name, errno: error.errno, at: nowMs() };
  if (error instanceof Error) return { name: error.name, message: error.message, at: nowMs() };
  return { name: "unknown", message: String(error), at: nowMs() };
}

function optionalNumber(key: string): number | undefined {
  const value = params[key];
  return typeof value === "number" ? value : undefined;
}

function hammer(target: Channel): Message {
  const calls = num(params, "calls");
  const maxPayload = num(params, "maxPayload");
  const gapMax = optionalNumber("gapMax") ?? 0;
  const spinBudget = optionalNumber("spinBudget");
  const progressBuffer = params["progress"];
  const progress = progressBuffer instanceof SharedArrayBuffer ? new Int32Array(progressBuffer) : undefined;
  const index = optionalNumber("index") ?? 0;
  const next = random(num(params, "seed"));
  const client = new SyncClient(target, spinBudget === undefined ? {} : { spinBudget });
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const payload = new Uint8Array(maxPayload);
  let mismatches = 0;
  const started = nowMs();
  for (let seq = 0; seq < calls; seq += 1) {
    const size = Math.floor(next() * (maxPayload + 1));
    const sent = payload.subarray(0, size);
    for (let byte = 0; byte < size; byte += 1) sent[byte] = Math.floor(next() * 256);
    const result = client.call(NR.checksum, [seq, input(sent), size, output(size)]);
    const expected = checksumReply(seq, sent);
    const echo = result.outputs[0];
    if (result.value !== expected.ret || echo === undefined || !echo.every((byte, at) => byte === expected.echo[at])) {
      mismatches += 1;
    }
    if (progress !== undefined) Atomics.store(progress, index, seq + 1);
    if (gapMax > 0) {
      const gap = next() * gapMax;
      if (next() < 0.5) Atomics.wait(sleeper, 0, 0, gap);
      else for (let spin = 0, end = gap * 2000; spin < end; spin += 1);
    }
  }
  return { calls, mismatches, ms: nowMs() - started };
}

function pipeRead(target: Channel): Message {
  const count = num(params, "count");
  const result = new SyncClient(target).call(NR.read, [0, output(count), count]);
  return { value: result.value, text: new TextDecoder().decode(result.outputs[0]) };
}

function signalRead(target: Channel): Message {
  const signals: number[] = [];
  const client: SyncClient = new SyncClient(target, {
    onSignal: (signal) => {
      signals.push(signal);
      client.call(NR.ackSignal, []);
    }
  });
  try {
    client.call(NR.read, [0, output(8), 8]);
    return { errno: 0, signals };
  } catch (error) {
    const afterAck = client.call(NR.getpid, []).value;
    return { ...errorFields(error), signals, afterAck };
  }
}

async function parkAndSync(target: Channel): Promise<Message> {
  const park = new ParkClient(target);
  const parked = park.park(NR.waitHost, []);
  const client = new SyncClient(target);
  const syncCalls = num(params, "syncCalls");
  let pid = 0;
  for (let call = 0; call < syncCalls; call += 1) pid = client.call(NR.getpid, []).value;
  port?.postMessage({ kind: "progress", syncCalls, pid, parkedDuringSync: park.parked });
  const woke = await parked;
  return { parkValue: woke.value, pid };
}

async function awaitDeath(target: Channel): Promise<Message> {
  const park = new ParkClient(target);
  const parked = park.park(NR.waitHost, []).then(
    () => ({ name: "resolved" }),
    (error: unknown) => errorFields(error)
  );
  let syncError: Message = { name: "resolved" };
  try {
    new SyncClient(target).call(NR.read, [0, output(8), 8]);
  } catch (error) {
    syncError = errorFields(error);
  }
  return { sync: syncError, park: await parked };
}

function sleep(target: Channel): Message {
  const ms = num(params, "ms");
  const started = nowMs();
  new SyncClient(target).call(NR.nanosleep, [ms]);
  return { elapsed: nowMs() - started };
}

const scripts: Readonly<Record<string, (target: Channel) => Message | Promise<Message>>> = {
  hammer,
  pipeRead,
  signalRead,
  parkAndSync,
  awaitDeath,
  sleep
};

const script = scripts[str(data, "script")];
if (script === undefined) throw new Error(`unknown client script ${str(data, "script")}`);
// Node does not keep a worker alive for a pending Atomics.waitAsync, so a parked call would
// otherwise let the worker exit before the kernel answers.
const keepAlive = setInterval(() => undefined, 60_000);
try {
  port.postMessage({ kind: "result", ...(await script(channel)) });
} catch (error) {
  port.postMessage({ kind: "error", ...errorFields(error) });
} finally {
  clearInterval(keepAlive);
}
