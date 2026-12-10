import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import { attachChannel, ERRNO, FRAME, output, ParkClient, SyncClient, SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { encodeRequest, FRAME_FIELD } from "../../../protocol/src/kernel-channel/frame.ts";
import { announceRequest, SLOT_STATE } from "../../../protocol/src/kernel-channel/layout.ts";
import { parkSys, SYSCALLS, syncSys } from "../../../protocol/src/sys/index.ts";
import { endpoint, message, num, str } from "../../../protocol/test/kernel-channel/harness.ts";
import type { Message } from "../../../protocol/test/kernel-channel/harness.ts";

const port = parentPort;
if (port === null) throw new Error("guest-worker must run in a worker thread");

const { open: O, at: AT, epoll: EPOLL } = SYSCALL_FLAGS;
const data = message(workerData);
const params = message(data["params"]);
const channel = attachChannel(endpoint(data["endpoint"]));
const client = new SyncClient(channel);
const sys = syncSys(client);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fnv1a(bytes: Uint8Array, seed = 0x811c9dc5): number {
  let hash = seed;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash;
}

function random(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function fill(bytes: Uint8Array, next: () => number): Uint8Array {
  for (let at = 0; at < bytes.byteLength; at += 1) bytes[at] = Math.floor(next() * 256);
  return bytes;
}

function errnoOf(call: () => unknown): number {
  try {
    call();
    return 0;
  } catch (error) {
    if (error instanceof SyscallError) return error.errno;
    throw error;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : String(error);
}

function next(kind: string): Promise<Message> {
  return new Promise((resolve) => {
    const listener = (value: unknown) => {
      const received = message(value);
      if (received["kind"] !== kind) return;
      port?.off("message", listener);
      resolve(received);
    };
    port?.on("message", listener);
  });
}

function writeFile(file: string, bytes: Uint8Array): void {
  const fd = sys.openat(AT.AT_FDCWD, file, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, 0o644);
  for (let done = 0; done < bytes.byteLength; ) done += sys.write(fd, bytes.subarray(done));
  sys.close(fd);
}

/** As Node's readFileSync reads a regular file: exactly its size, because each call costs its requested length. */
function readSized(fd: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let at = 0; at < size; ) {
    const part = sys.read(fd, size - at);
    if (part.byteLength === 0) break;
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

function files(): Message {
  const root = str(params, "root");
  const sub = `${root}/sub`;
  sys.mkdirat(AT.AT_FDCWD, root, 0o755);
  sys.mkdirat(AT.AT_FDCWD, sub, 0o755);
  writeFile(`${sub}/a.txt`, encoder.encode("hello kernel"));

  const fd = sys.openat(AT.AT_FDCWD, `${sub}/a.txt`, O.O_RDONLY, 0);
  const text = decoder.decode(sys.read(fd, 64));
  const pread = decoder.decode(sys.pread64(fd, 6, 6));
  sys.close(fd);

  const stat = sys.newfstatat(AT.AT_FDCWD, `${sub}/a.txt`, 0);
  const dir = sys.openat(AT.AT_FDCWD, sub, O.O_RDONLY | O.O_DIRECTORY, 0);
  const names = sys.getdents64(dir, 4096).map((entry) => `${entry.d_name}:${entry.d_type}`).sort();
  sys.close(dir);

  sys.renameat2(AT.AT_FDCWD, `${sub}/a.txt`, AT.AT_FDCWD, `${sub}/b.txt`, 0);
  sys.symlinkat("b.txt", AT.AT_FDCWD, `${sub}/link`);
  const readlink = decoder.decode(sys.readlinkat(AT.AT_FDCWD, `${sub}/link`, 256));
  const followed = sys.newfstatat(AT.AT_FDCWD, `${sub}/link`, 0);
  const lstat = sys.newfstatat(AT.AT_FDCWD, `${sub}/link`, AT.AT_SYMLINK_NOFOLLOW);
  const readfile = sys.nuriteo_readfile(AT.AT_FDCWD, `${sub}/link`, 0, 4096);
  const closed = sys.openat(AT.AT_FDCWD, `${sub}/b.txt`, O.O_RDONLY, 0);
  sys.close(closed);

  return {
    text,
    pread,
    size: stat.st_size,
    mode: stat.st_mode,
    names,
    readlink,
    followedSize: followed.st_size,
    lstatMode: lstat.st_mode,
    readfileText: decoder.decode(readfile.buf),
    readfileSize: readfile.statbuf.st_size,
    errnos: {
      renamedAway: errnoOf(() => sys.newfstatat(AT.AT_FDCWD, `${sub}/a.txt`, 0)),
      missing: errnoOf(() => sys.openat(AT.AT_FDCWD, `${root}/nope`, O.O_RDONLY, 0)),
      exclusive: errnoOf(() => sys.openat(AT.AT_FDCWD, `${sub}/b.txt`, O.O_CREAT | O.O_EXCL | O.O_WRONLY, 0o644)),
      mkdirExisting: errnoOf(() => sys.mkdirat(AT.AT_FDCWD, sub, 0o755)),
      unlinkDir: errnoOf(() => sys.unlinkat(AT.AT_FDCWD, sub, 0)),
      rmdirNonEmpty: errnoOf(() => sys.unlinkat(AT.AT_FDCWD, sub, AT.AT_REMOVEDIR)),
      notDirectory: errnoOf(() => sys.openat(AT.AT_FDCWD, `${sub}/b.txt`, O.O_RDONLY | O.O_DIRECTORY, 0)),
      closedFd: errnoOf(() => sys.read(closed, 4)),
      symlinkLoop: errnoOf(() => {
        sys.symlinkat("loop", AT.AT_FDCWD, `${sub}/loop`);
        sys.openat(AT.AT_FDCWD, `${sub}/loop`, O.O_RDONLY, 0);
      })
    }
  };
}

function readText(): Message {
  const read = sys.nuriteo_readfile(AT.AT_FDCWD, str(params, "path"), 0, 65_536);
  return { text: decoder.decode(read.buf), size: read.statbuf.st_size };
}

/**
 * Reads a short file into a large `read` buffer, once laid out as the encoder lays it out and
 * once with a second output after the buffer, and reports whether `marker` reached this slot.
 */
function tails(): Message {
  const marker = num(params, "marker");
  const frame = channel.slots.sync.frame.bytes;
  const fd = sys.openat(AT.AT_FDCWD, str(params, "path"), O.O_RDONLY, 0);
  const probe = (args: Parameters<typeof client.call>[1]) => {
    frame.fill(0, FRAME.headerLength);
    sys.lseek(fd, 0, 0);
    const result = client.call(SYSCALLS.read.nr, args);
    const first = result.outputs[0] ?? new Uint8Array();
    return { text: decoder.decode(first.subarray(0, result.value)), leaked: frame.includes(marker, FRAME.headerLength) };
  };
  const size = num(params, "size");
  const honest = probe([fd, output(size), size]);
  const shifted = probe([fd, output(size / 2), size / 2, output(size / 2)]);
  sys.close(fd);
  return { honest, shifted };
}

/** Sends a getpid frame whose header claims a longer output region than the slot holds. */
function overclaim(): Message {
  const { words } = channel;
  const slot = channel.slots.sync;
  slot.frame.bytes.set(encodeRequest({ nr: SYSCALLS.getpid.nr, tid: channel.task, args: [] }));
  slot.frame.view.setUint32(FRAME_FIELD.outLen, slot.frame.bytes.byteLength, true);
  Atomics.store(words, slot.stateIndex, SLOT_STATE.request);
  announceRequest(channel);
  while (Atomics.load(words, slot.stateIndex) === SLOT_STATE.request) Atomics.wait(words, slot.stateIndex, SLOT_STATE.request, 50);
  const ret = slot.frame.view.getInt32(FRAME_FIELD.ret, true);
  Atomics.store(words, slot.stateIndex, SLOT_STATE.idle);
  return { ret, pidAfter: sys.getpid() };
}

function writeText(): Message {
  writeFile(str(params, "path"), encoder.encode(str(params, "text")));
  return {};
}

function pipeRead(): Message {
  const [readEnd, writeEnd] = sys.pipe2(0);
  port?.postMessage({ kind: "pipe", readEnd, writeEnd });
  const chunk = num(params, "chunk");
  let total = 0;
  let checksum = 0x811c9dc5;
  let firstAt = 0;
  for (let part = sys.read(readEnd, chunk); part.byteLength > 0; part = sys.read(readEnd, chunk)) {
    if (firstAt === 0) firstAt = performance.timeOrigin + performance.now();
    total += part.byteLength;
    checksum = fnv1a(part, checksum);
  }
  return { total, checksum, firstAt };
}

function pipeWrite(): Message {
  const fd = num(params, "fd");
  const bytes = fill(new Uint8Array(num(params, "size")), random(num(params, "seed")));
  const startedAt = performance.timeOrigin + performance.now();
  const written = sys.write(fd, bytes);
  sys.close(fd);
  return { written, checksum: fnv1a(bytes), startedAt };
}

async function epollPark(): Promise<Message> {
  const efd = sys.eventfd2(0, 0);
  const ep = sys.epoll_create1(0);
  sys.epoll_ctl(ep, EPOLL.EPOLL_CTL_ADD, efd, { events: EPOLL.EPOLLIN, data: 42n });
  let parked = true;
  const woke = parkSys(new ParkClient(channel))
    .epoll_pwait(ep, 8, -1, null)
    .finally(() => {
      parked = false;
    });
  port?.postMessage({ kind: "ready", efd });
  const calls = num(params, "syncCalls");
  let pid = 0;
  for (let call = 0; call < calls; call += 1) {
    pid = sys.getpid();
    sys.newfstatat(AT.AT_FDCWD, "/workspace", 0);
  }
  await Promise.resolve();
  port?.postMessage({ kind: "synced", calls, pid, parkedThroughout: parked });
  const events = await woke;
  return { events: events.map((event) => ({ events: event.events, data: String(event.data) })) };
}

function eventfdWrite(): Message {
  const value = new Uint8Array(new BigUint64Array([1n]).buffer);
  return { written: sys.write(num(params, "fd"), value) };
}

function timeouts(): Message {
  const sleepMs = num(params, "sleepMs");
  let started = performance.now();
  sys.nanosleep({ tv_sec: 0, tv_nsec: sleepMs * 1_000_000 });
  const nanosleepMs = performance.now() - started;
  const ep = sys.epoll_create1(0);
  started = performance.now();
  const events = sys.epoll_pwait(ep, 4, num(params, "epollMs"), null);
  return { nanosleepMs, epollMs: performance.now() - started, epollCount: events.length };
}

function blockedRead(): Message {
  port?.postMessage({ kind: "blocking" });
  sys.read(num(params, "fd"), 16);
  return { returned: true };
}

async function parkForever(): Promise<Message> {
  const ep = sys.epoll_create1(0);
  const [readEnd] = sys.pipe2(0);
  const parked = parkSys(new ParkClient(channel)).epoll_pwait(ep, 1, -1, null).then(() => "resolved", errorName);
  port?.postMessage({ kind: "blocking" });
  let sync = "returned";
  try {
    sys.read(readEnd, 1);
  } catch (error) {
    sync = errorName(error);
  }
  return { sync, park: await parked, after: errnoOf(() => sys.getpid()) };
}

/** Writer and reader threads of one process share a pipe; both also cycle files. */
async function stress(): Promise<Message> {
  const index = num(params, "index");
  const role = str(params, "role");
  const next = random(num(params, "seed"));
  const dir = `/workspace/stress/${index}`;
  const created = errnoOf(() => sys.mkdirat(AT.AT_FDCWD, "/workspace/stress", 0o755));
  if (created !== 0 && created !== ERRNO.EEXIST) throw new Error(`mkdir /workspace/stress failed with errno ${created}`);
  sys.mkdirat(AT.AT_FDCWD, dir, 0o755);
  let fileMismatches = 0;
  let fileCycles = 0;
  const cycleFile = () => {
    const bytes = fill(new Uint8Array(1 + Math.floor(next() * 65_536)), next);
    const file = `${dir}/f${fileCycles % 8}`;
    writeFile(file, bytes);
    const back = sys.nuriteo_readfile(AT.AT_FDCWD, file, 0, 65_536);
    if (back.statbuf.st_size !== bytes.byteLength || fnv1a(back.buf) !== fnv1a(bytes)) fileMismatches += 1;
    fileCycles += 1;
  };
  let streamChecksum = 0x811c9dc5;
  let streamBytes = 0;
  const total = num(params, "streamBytes");
  if (role === "writer") {
    const [readEnd, writeEnd] = sys.pipe2(0);
    port?.postMessage({ kind: "pipe", readEnd });
    const stream = random(num(params, "streamSeed"));
    while (streamBytes < total) {
      const chunk = fill(new Uint8Array(Math.min(total - streamBytes, 1 + Math.floor(stream() * 200_000))), stream);
      for (let done = 0; done < chunk.byteLength; ) done += sys.write(writeEnd, chunk.subarray(done));
      streamChecksum = fnv1a(chunk, streamChecksum);
      streamBytes += chunk.byteLength;
      cycleFile();
    }
    sys.close(writeEnd);
  } else {
    const readEnd = num(params, "readEnd");
    for (let part = sys.read(readEnd, 1 + Math.floor(next() * 100_000)); part.byteLength > 0; part = sys.read(readEnd, 1 + Math.floor(next() * 100_000))) {
      streamChecksum = fnv1a(part, streamChecksum);
      streamBytes += part.byteLength;
      if (next() < 0.2) cycleFile();
    }
  }
  return { streamChecksum, streamBytes, fileMismatches, fileCycles };
}

function listTree(root: string): { readonly dirs: string[]; readonly files: string[] } {
  const dirs: string[] = [];
  const found: string[] = [];
  const visit = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        dirs.push(child);
        visit(child);
      } else if (entry.isFile()) {
        found.push(child);
      }
    }
  };
  visit("");
  return { dirs, files: found };
}

/** Copies a host directory tree into the kernel and reports how long the syscalls took. */
function load(): Message {
  const host = str(params, "host");
  const guest = str(params, "guest");
  const tree = listTree(host);
  const contents = tree.files.map((file) => fs.readFileSync(path.join(host, file)));
  const started = performance.now();
  sys.mkdirat(AT.AT_FDCWD, guest, 0o755);
  for (const dir of tree.dirs) sys.mkdirat(AT.AT_FDCWD, `${guest}/${dir}`, 0o755);
  let bytes = 0;
  tree.files.forEach((file, at) => {
    const content = contents[at] ?? new Uint8Array();
    writeFile(`${guest}/${file}`, content);
    bytes += content.byteLength;
  });
  return { ms: performance.now() - started, dirs: tree.dirs.length, files: tree.files.length, bytes };
}

/** Checksums outside the timed region: a byte-at-a-time JS hash was slower than the reads it checked. */
function digest(contents: readonly Uint8Array[]): Message {
  return {
    readBytes: contents.reduce((total, bytes) => total + bytes.byteLength, 0),
    checksum: contents.reduce((total, bytes) => (total + fnv1a(bytes)) >>> 0, 0)
  };
}

/** Lists the guest tree with getdents64, then stats and reads every file in this worker's share. */
function walk(): Message {
  const guest = str(params, "guest");
  const workers = num(params, "workers");
  const index = num(params, "index");
  const files: string[] = [];
  const visit = (dir: string) => {
    const fd = sys.openat(AT.AT_FDCWD, dir, O.O_RDONLY | O.O_DIRECTORY, 0);
    for (let batch = sys.getdents64(fd, 65_536); batch.length > 0; batch = sys.getdents64(fd, 65_536)) {
      for (const entry of batch) {
        if (entry.d_name === "." || entry.d_name === "..") continue;
        const child = `${dir}/${entry.d_name}`;
        if (entry.d_type === SYSCALL_FLAGS.dirent.DT_DIR) visit(child);
        else if (entry.d_type === SYSCALL_FLAGS.dirent.DT_REG) files.push(child);
      }
    }
    sys.close(fd);
  };
  let started = performance.now();
  visit(guest);
  const listMs = performance.now() - started;
  const mine = files.filter((_file, at) => at % workers === index);
  started = performance.now();
  let statBytes = 0;
  for (const file of mine) statBytes += sys.newfstatat(AT.AT_FDCWD, file, 0).st_size;
  const statMs = performance.now() - started;
  started = performance.now();
  const contents = mine.map((file) => {
    const fd = sys.openat(AT.AT_FDCWD, file, O.O_RDONLY, 0);
    const bytes = readSized(fd, sys.fstat(fd).st_size);
    sys.close(fd);
    return bytes;
  });
  const readMs = performance.now() - started;
  return { listMs, statMs, readMs, files: mine.length, statBytes, ...digest(contents) };
}

const BUCKET_NS = 10;
const BUCKETS = 200_000;

/** Latency histogram in 10 ns buckets up to 2 ms, plus the calls above that. */
function histogram(): { readonly counts: Uint32Array; record(ms: number): void; over: number[] } {
  const counts = new Uint32Array(BUCKETS);
  const over: number[] = [];
  return {
    counts,
    over,
    record(ms: number) {
      const bucket = Math.floor((ms * 1e6) / BUCKET_NS);
      if (bucket < BUCKETS) counts[bucket] = (counts[bucket] ?? 0) + 1;
      else over.push(ms * 1e6);
    }
  };
}

/** Repeats one operation for a fixed time after a warmup; reports a latency histogram. */
async function bench(): Promise<Message> {
  const op = str(params, "op");
  const file = str(params, "file");
  const size = num(params, "size");
  const smallFile = str(params, "smallFile");
  const smallSize = num(params, "smallSize");
  const readSmall = (request: number) => {
    const fd = sys.openat(AT.AT_FDCWD, smallFile, O.O_RDONLY, 0);
    const ok = sys.read(fd, request).byteLength === smallSize;
    sys.close(fd);
    return ok;
  };
  const operations: Readonly<Record<string, () => boolean>> = {
    getpid: () => sys.getpid() === channel.task,
    newfstatat: () => sys.newfstatat(AT.AT_FDCWD, file, 0).st_size === size,
    openReadClose: () => {
      const fd = sys.openat(AT.AT_FDCWD, file, O.O_RDONLY, 0);
      const ok = sys.read(fd, size).byteLength === size;
      sys.close(fd);
      return ok;
    },
    readfile: () => sys.nuriteo_readfile(AT.AT_FDCWD, file, 0, size).buf.byteLength === size,
    small4k: () => readSmall(4096),
    small1m: () => readSmall(1 << 20)
  };
  const run = operations[op];
  if (run === undefined) throw new Error(`unknown bench op ${op}`);
  const until = (ms: number, record: (elapsed: number) => void) => {
    const end = performance.now() + ms;
    let calls = 0;
    let wrong = 0;
    for (let now = performance.now(); now < end; ) {
      const ok = run();
      const after = performance.now();
      record(after - now);
      now = after;
      calls += 1;
      if (!ok) wrong += 1;
    }
    return { calls, wrong };
  };
  until(num(params, "warmupMs"), () => undefined);
  port?.postMessage({ kind: "warm" });
  await next("go");
  const latencies = histogram();
  const started = performance.now();
  const { calls, wrong } = until(num(params, "durationMs"), (elapsed) => latencies.record(elapsed));
  return { calls, wrong, elapsedMs: performance.now() - started, counts: latencies.counts, over: latencies.over };
}

/** The walk script's work with Node's own synchronous fs, for comparison. */
function hostWalk(): Message {
  const host = str(params, "host");
  const workers = num(params, "workers");
  const index = num(params, "index");
  let started = performance.now();
  const files = listTree(host).files.map((file) => path.join(host, file));
  const listMs = performance.now() - started;
  const mine = files.filter((_file, at) => at % workers === index);
  started = performance.now();
  let statBytes = 0;
  for (const file of mine) statBytes += fs.statSync(file).size;
  const statMs = performance.now() - started;
  started = performance.now();
  const contents = mine.map((file) => fs.readFileSync(file));
  const readMs = performance.now() - started;
  return { listMs, statMs, readMs, files: mine.length, statBytes, ...digest(contents) };
}

const scripts: Readonly<Record<string, () => Message | Promise<Message>>> = {
  bench,
  hostWalk,
  files,
  overclaim,
  readText,
  tails,
  writeText,
  pipeRead,
  pipeWrite,
  epollPark,
  eventfdWrite,
  timeouts,
  blockedRead,
  parkForever,
  stress,
  load,
  walk
};

const script = scripts[str(data, "script")];
if (script === undefined) throw new Error(`unknown guest script ${str(data, "script")}`);
if (params["waitForGo"] === true) await next("go");
// Node lets a worker exit while only an Atomics.waitAsync promise is pending.
const keepAlive = setInterval(() => undefined, 1_000);
port.postMessage({ kind: "result", ...(await script()) });
clearInterval(keepAlive);
