import assert from "node:assert/strict";
import fs from "node:fs";

import { AsyncClient, attachChannel, ERRNO, SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { asyncSys, waitStatus } from "../../protocol/src/sys/index.ts";
import type { AsyncSys, InotifyEvent, SockAddr } from "../../protocol/src/sys/index.ts";
import type { PortEvent } from "../../browser-host/src/kernel/kernel-host.ts";
import { ProcessHost } from "../../browser-host/src/kernel/process-host.ts";
import { nodeWorkerRunners } from "../../browser-host/src/kernel/worker-runner.ts";
import { TestRelay } from "../../browser-host/test/kernel/test-relay.ts";
import { Lines, withTimeout } from "./harness.ts";
import { BIN } from "./programs.ts";
import { NET_PROGRAMS } from "./net-programs.ts";

const { at: AT, open: O, inotify: IN, futex: FX } = SYSCALL_FLAGS;
const KERNEL_WASM = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
const MiB = 1 << 20;
const encoder = new TextEncoder();

let checks = 0;
function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

if (!fs.existsSync(KERNEL_WASM)) throw new Error(`${KERNEL_WASM.pathname} is missing; run pnpm build:kernel-wasm`);
const ports: PortEvent[] = [];
const relayAddress: SockAddr = { family: "inet", address: "192.0.2.7", port: 7 };
let relay: TestRelay | undefined;
const host = await ProcessHost.boot(new Uint8Array(fs.readFileSync(KERNEL_WASM)), {
  factory: await nodeWorkerRunners({
    entry: new URL("./net-worker.ts", import.meta.url).href,
    programs: new Set(NET_PROGRAMS.keys())
  }),
  onPortEvent: (event) => ports.push(event),
  relay: (net) => {
    relay = new TestRelay(net, [relayAddress]);
    return relay;
  }
});
host.kernel.installPrograms(NET_PROGRAMS.keys());
const serving = host.kernel.run();
// The kernel runs on this thread, and Node does not count a pending Atomics.waitAsync as work: a
// call parked until a kernel timer fires would otherwise let the process exit under it.
const keepAlive = setInterval(() => undefined, 1_000);
if (relay === undefined) throw new Error("the host made no relay");
const testRelay = relay;

function client(task: number): AsyncSys {
  return asyncSys(new AsyncClient(attachChannel(host.thread(task).endpoint)));
}

const opened = host.spawn();
const shell = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
const reader = client(opened.task);
for (const fd of [0, 1, 2]) assert.equal(await shell.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0), fd);

type Child = { readonly pid: number; readonly out: Lines };

async function run(argv: readonly string[]): Promise<Child> {
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/${argv[0] ?? ""}`, {
    argv,
    actions: [
      { kind: "dup2", from: outWrite, to: 1 },
      { kind: "dup2", from: outWrite, to: 2 }
    ]
  });
  await shell.close(outWrite);
  return { pid, out: new Lines(client(opened.task), outRead) };
}

async function json(child: Child, ms = 20_000): Promise<Record<string, unknown>> {
  const line = await child.out.next(ms);
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error(`pid ${child.pid} printed ${JSON.stringify(line)}`);
  }
}

async function exited(pid: number): Promise<void> {
  const reaped = await withTimeout(reader.wait4(pid, 0), 20_000, `wait4 ${pid}`);
  assert.deepEqual(
    reaped.wstatus === null ? null : waitStatus(reaped.wstatus),
    { kind: "exited", code: 0 },
    `pid ${pid} exits cleanly`
  );
}

function portOf(report: Record<string, unknown>): number {
  const addr = report["listening"] as SockAddr;
  assert.notEqual(addr.family, "unix");
  return addr.family === "unix" ? 0 : addr.port;
}

/** More than both ways hold: as on Linux, a connected socket may have 2.5 MiB to send and some received. */
const ECHOED = 12 * MiB;
for (const address of ["127.0.0.1", "::1"]) {
  const server = await run(["tcp-echo", address]);
  const port = portOf(await json(server));
  const started = performance.now();
  const peer = await run(["tcp-client", address, String(port), String(ECHOED)]);
  const result = await json(peer, 60_000);
  const ms = performance.now() - started;
  assert.equal(result["connectErrno"], ERRNO.EINPROGRESS, "a non-blocking loopback connect reports EINPROGRESS");
  assert.equal(result["soError"], 0, "SO_ERROR is 0 once epoll says writable");
  assert.equal(result["sent"], ECHOED);
  assert.equal(result["received"], ECHOED, "every byte came back");
  assert.equal(result["intact"], true, "in order and unchanged");
  assert.equal(result["eof"], true, "the echo ended its stream after ours");
  assert.ok(
    Number(result["stalls"]) > 0,
    `the writer hit a full buffer and waited (${String(result["stalls"])} times)`
  );
  const done = await json(server);
  assert.equal(done["echoed"], ECHOED);
  await exited(server.pid);
  await exited(peer.pid);
  check(
    `TCP echo over ${address}: non-blocking connect, ${ECHOED / MiB} MiB both ways under backpressure in ${ms.toFixed(0)} ms (${String(result["stalls"])} stalls)`
  );
}

{
  const refused = await run(["tcp-client", "127.0.0.1", "9", "0"]);
  const result = await json(refused);
  assert.deepEqual(
    result,
    { connectErrno: ERRNO.EINPROGRESS, writable: true, soError: ERRNO.ECONNREFUSED },
    "a refused connect wakes epoll and reports through SO_ERROR"
  );
  await exited(refused.pid);
  check("a non-blocking connect to a closed loopback port: EINPROGRESS, then EPOLLOUT and SO_ERROR = ECONNREFUSED");
}

{
  const parent = await run(["unix-parent"]);
  const result = await json(parent);
  assert.equal(result["sent"], 1);
  assert.deepEqual(waitStatus(Number(result["status"])), { kind: "exited", code: 0 });
  const answer = JSON.parse(String(result["answer"])) as Record<string, unknown>;
  assert.equal(answer["text"], "carried by SCM_RIGHTS", "the child read the pipe through the descriptor it received");
  assert.equal(answer["data"], "!");
  assert.ok(Number(answer["fd"]) > 3, "the received descriptor is a new one in the child");
  assert.equal(answer["flags"], 0, "nothing was truncated");
  await exited(parent.pid);
  check("Unix socketpair across nuriteo_spawn: a pipe passed with SCM_RIGHTS is readable in the child");
}

{
  const server = await run(["udp-echo"]);
  const port = portOf(await json(server));
  const peer = await run(["udp-client", String(port)]);
  const result = await json(peer);
  assert.equal(result["reply"], "pdu olleh");
  assert.deepEqual(result["from"], { family: "inet", address: "127.0.0.1", port });
  assert.equal(result["bigLength"], 60_000);
  assert.equal(result["whole"], true, "a 60000-byte datagram arrives whole");
  await exited(peer.pid);
  await exited(server.pid);
  check("UDP over loopback: recvfrom reports the sender, a 60000-byte datagram is not split");
}

{
  const before = ports.length;
  const server = await run(["greeter", "5173"]);
  assert.equal(portOf(await json(server)), 5173);
  await withTimeout(
    (async () => {
      while (ports.length === before) await new Promise((resolve) => setTimeout(resolve, 5));
    })(),
    5_000,
    "the port event"
  );
  assert.deepEqual(
    ports.at(-1),
    { addr: { family: "inet", address: "0.0.0.0", port: 5173 }, pid: server.pid, listening: true },
    "a wildcard listener is announced with its process"
  );
  assert.deepEqual(host.kernel.net.listeners(), [ports.at(-1)]);
  const visitor = testRelay.dial(
    { family: "inet", address: "127.0.0.1", port: 5173 },
    { family: "inet", address: "10.0.2.2", port: 40_000 }
  );
  visitor.send(encoder.encode("preview\n"));
  await visitor.until(() => visitor.text().includes("\n"), "the greeting");
  assert.equal(
    visitor.text(),
    `hello preview, from ${JSON.stringify({ family: "inet", address: "10.0.2.2", port: 40_000 })}\n`
  );
  visitor.send(encoder.encode("bye"));
  visitor.end();
  const served = await json(server);
  assert.deepEqual(served, {
    served: "preview",
    peer: { family: "inet", address: "10.0.2.2", port: 40_000 },
    rest: "bye"
  });
  await visitor.until(() => visitor.guestEnded, "the guest's end of stream");
  await exited(server.pid);
  await withTimeout(
    (async () => {
      while (ports.at(-1)?.listening !== false) await new Promise((resolve) => setTimeout(resolve, 5));
    })(),
    5_000,
    "the port going away"
  );
  assert.equal(ports.at(-1)?.pid, server.pid);
  assert.deepEqual(host.kernel.net.listeners(), []);
  assert.throws(
    () =>
      testRelay.dial(
        { family: "inet", address: "127.0.0.1", port: 5173 },
        { family: "inet", address: "10.0.2.2", port: 1 }
      ),
    (error: unknown) => (error as { errno?: number }).errno === ERRNO.ECONNREFUSED
  );
  check("a guest listener's port event reaches the host, and a host client talks to it through the relay and back");
}

{
  const shortBefore = testRelay.shortGives;
  const peer = await run([
    "tcp-client",
    relayAddress.family === "inet" ? relayAddress.address : "",
    "7",
    String(2 * MiB)
  ]);
  const result = await json(peer, 60_000);
  assert.equal(result["soError"], 0, "the relay connected");
  assert.equal(result["received"], 2 * MiB);
  assert.equal(result["intact"], true);
  assert.equal(result["eof"], true, "the remote ended its stream after the guest's");
  assert.ok(testRelay.shortGives > shortBefore, "the relay waited for the guest to make room");
  assert.deepEqual(testRelay.connects.at(-1), relayAddress);
  await exited(peer.pid);
  const unreachable = await run(["tcp-client", "192.0.2.8", "7", "0"]);
  assert.deepEqual(await json(unreachable), {
    connectErrno: ERRNO.EINPROGRESS,
    writable: true,
    soError: ERRNO.ECONNREFUSED
  });
  await exited(unreachable.pid);
  check(
    `an outbound connect through the relay: 2 MiB echoed with ${testRelay.shortGives - shortBefore} short gives, a refusal reported through SO_ERROR`
  );
}

{
  const dir = "/tmp/watched";
  await shell.mkdirat(AT.AT_FDCWD, dir, 0o755);
  const seen: InotifyEvent[] = [];
  const mask = IN.IN_CREATE | IN.IN_MODIFY | IN.IN_CLOSE_WRITE | IN.IN_MOVED_FROM | IN.IN_MOVED_TO | IN.IN_DELETE;
  const stop = host.kernel.watch(dir, mask, (event) => seen.push(event));
  const watcher = await run(["inotify-watch", dir, "6"]);
  assert.ok(Number((await json(watcher))["watching"]) > 0);
  const fd = await shell.openat(AT.AT_FDCWD, `${dir}/a.txt`, O.O_CREAT | O.O_WRONLY | O.O_CLOEXEC, 0o644);
  await shell.write(fd, encoder.encode("edited"));
  await shell.close(fd);
  await shell.renameat2(AT.AT_FDCWD, `${dir}/a.txt`, AT.AT_FDCWD, `${dir}/b.txt`, 0);
  await shell.unlinkat(AT.AT_FDCWD, `${dir}/b.txt`, 0);
  const events = (await json(watcher))["events"] as InotifyEvent[];
  const summary = (list: readonly InotifyEvent[]): [number, string][] => list.map((event) => [event.mask, event.name]);
  const expected: [number, string][] = [
    [IN.IN_CREATE, "a.txt"],
    [IN.IN_MODIFY, "a.txt"],
    [IN.IN_CLOSE_WRITE, "a.txt"],
    [IN.IN_MOVED_FROM, "a.txt"],
    [IN.IN_MOVED_TO, "b.txt"],
    [IN.IN_DELETE, "b.txt"]
  ];
  assert.deepEqual(summary(events), expected, "the guest sees create, modify, close, rename, delete in order");
  const [from, to] = [events[3], events[4]];
  assert.ok(
    from !== undefined && to !== undefined && from.cookie !== 0 && from.cookie === to.cookie,
    "the rename's halves share a cookie"
  );
  await withTimeout(
    (async () => {
      while (seen.length < expected.length) await new Promise((resolve) => setTimeout(resolve, 5));
    })(),
    5_000,
    "the host's watch events"
  );
  assert.deepEqual(summary(seen), expected, "the host's watch sees the same events");
  stop();
  await exited(watcher.pid);
  check("inotify: create, modify, rename, delete reach a guest inotify descriptor and a host watch alike");
}

{
  const waiter = client(opened.task);
  const waker = client(opened.task);
  const word = { addr: 0x1000n, value: 0 };
  const parked = waiter.futex(word, FX.FUTEX_WAIT | FX.FUTEX_PRIVATE_FLAG, 0, null, null, 0);
  let woken = false;
  void parked.then(() => {
    woken = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(woken, false, "FUTEX_WAIT blocks while the word holds the expected value");
  assert.equal(
    await waker.futex(word, FX.FUTEX_WAKE | FX.FUTEX_PRIVATE_FLAG, 1, null, null, 0),
    1,
    "FUTEX_WAKE wakes the one waiter"
  );
  assert.equal(await withTimeout(parked, 5_000, "the woken waiter"), 0);
  await assert.rejects(
    waiter.futex({ addr: 0x1000n, value: 1 }, FX.FUTEX_WAIT | FX.FUTEX_PRIVATE_FLAG, 0, null, null, 0),
    (error) => error instanceof SyscallError && error.errno === ERRNO.EAGAIN,
    "a word that changed fails with EAGAIN"
  );
  const started = performance.now();
  await assert.rejects(
    waiter.futex(word, FX.FUTEX_WAIT | FX.FUTEX_PRIVATE_FLAG, 0, { tv_sec: 0, tv_nsec: 50_000_000 }, null, 0),
    (error) => error instanceof SyscallError && error.errno === ERRNO.ETIMEDOUT,
    "a wait with a timeout ends with ETIMEDOUT"
  );
  const waited = performance.now() - started;
  assert.ok(waited >= 45, `the timeout waited ${waited.toFixed(1)} ms`);
  assert.equal(
    await waker.futex(word, FX.FUTEX_WAKE | FX.FUTEX_PRIVATE_FLAG, 1, null, null, 0),
    0,
    "nobody is left waiting"
  );
  check(
    `futex between two threads of one process: wait, wake, EAGAIN, and a 50 ms timeout after ${waited.toFixed(0)} ms`
  );
}

host.kernel.server.stop();
await serving;
clearInterval(keepAlive);
console.log(`process network end-to-end test ok (${checks} scenarios)`);
