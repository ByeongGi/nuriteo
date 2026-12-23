import { attachChannel, SLOT_STATE } from "../../../protocol/src/kernel-channel/index.ts";
import { publish, takeResponse } from "../../../protocol/src/kernel-channel/client-slot.ts";
import type { Decode } from "../../../protocol/src/kernel-channel/client-slot.ts";
import { writeRet } from "../../../protocol/src/kernel-channel/frame.ts";
import type { FrameArg } from "../../../protocol/src/kernel-channel/frame.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { syncSys } from "../../../protocol/src/sys/index.ts";
import { KernelHost } from "../../src/kernel/kernel-host.ts";
import { kernelWasmBytes } from "./harness.ts";

/**
 * The work one call costs the kernel thread and its client, on one thread: encode, host glue,
 * the wasm kernel, respond, decode. No scan, no cross-thread wakeup, so scheduler noise from a
 * busy machine stays out of it. At 8 clients this service time bounds throughput.
 */
const { open: O, at: AT } = SYSCALL_FLAGS;
const RUNS = Number(process.env["RUNS"] ?? 7);
const CALLS = Number(process.env["CALLS"] ?? 200_000);

const host = await KernelHost.boot(kernelWasmBytes(), { cpuCount: 8 });
const channel = attachChannel(host.spawn().endpoint);
const slot = channel.slots.sync;
let blocked = 0;
const sys = syncSys({
  channel,
  invoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): T {
    const call = publish(channel, slot, nr, args);
    const outcome = host.handle(channel.task, "sync", slot.frame);
    if (outcome.kind !== "done") blocked += 1;
    else writeRet(slot.frame.view, outcome.ret);
    Atomics.store(channel.words, slot.stateIndex, SLOT_STATE.response);
    Atomics.store(channel.bell, channel.pendingWord, 0);
    return takeResponse(channel, call, decode);
  }
});

sys.mkdirat(AT.AT_FDCWD, "/workspace/b", 0o755);
for (const [name, size] of [
  ["f4k", 4096],
  ["f100", 100]
] as const) {
  const fd = sys.openat(AT.AT_FDCWD, `/workspace/b/${name}`, O.O_CREAT | O.O_WRONLY, 0o644);
  sys.write(fd, new Uint8Array(size).fill(7));
  sys.close(fd);
}
const readSmall = (request: number) => {
  const fd = sys.openat(AT.AT_FDCWD, "/workspace/b/f100", O.O_RDONLY, 0);
  const ok = sys.read(fd, request).byteLength === 100;
  sys.close(fd);
  return ok;
};
const ops: Readonly<Record<string, () => boolean>> = {
  getpid: () => sys.getpid() === channel.task,
  newfstatat: () => sys.newfstatat(AT.AT_FDCWD, "/workspace/b/f4k", 0).st_size === 4096,
  openReadClose: () => {
    const fd = sys.openat(AT.AT_FDCWD, "/workspace/b/f4k", O.O_RDONLY, 0);
    const ok = sys.read(fd, 4096).byteLength === 4096;
    sys.close(fd);
    return ok;
  },
  readfile: () => sys.nuriteo_readfile(AT.AT_FDCWD, "/workspace/b/f4k", 0, 4096).buf.byteLength === 4096,
  small1m: () => readSmall(1 << 20)
};
const selected = (process.env["OPS"] ?? Object.keys(ops).join(",")).split(",");
const results = new Map<string, number[]>();
let wrong = 0;
let done = 0;
for (let run = 0; run < RUNS; run += 1) {
  for (const name of selected) {
    const op = ops[name];
    if (op === undefined) throw new Error(`unknown op ${name}`);
    const calls = name === "small1m" ? CALLS / 10 : CALLS;
    for (let call = 0; call < calls / 10; call += 1) if (!op()) wrong += 1;
    const started = performance.now();
    for (let call = 0; call < calls; call += 1) if (!op()) wrong += 1;
    results.set(name, [...(results.get(name) ?? []), ((performance.now() - started) * 1e3) / calls]);
    done += calls;
  }
}
const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[values.length >> 1] ?? Number.NaN;
console.log(`service time per op, one thread, ${RUNS} runs; ops ${done}, wrong ${wrong}, blocked ${blocked}`);
for (const [name, values] of results) {
  console.log(
    `${name} | ${median(values).toFixed(3)} µs (${Math.min(...values).toFixed(3)}-${Math.max(...values).toFixed(3)})`
  );
}
