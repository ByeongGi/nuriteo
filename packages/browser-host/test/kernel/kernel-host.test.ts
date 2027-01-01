import assert from "node:assert/strict";

import {
  AsyncClient,
  attachChannel,
  ERRNO,
  KernelDiedError,
  ParkClient,
  SyscallError
} from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys, parkSys } from "../../../protocol/src/sys/index.ts";
import { bootKernel, Guest, message, shutdown, sleep, withTimeout } from "./harness.ts";
import type { Message } from "./harness.ts";

const { open: O, at: AT, dirent: DT } = SYSCALL_FLAGS;
const S_IFMT = 0o170_000;
const MiB = 1 << 20;
const STRESS = process.env["KERNEL_HOST_STRESS"] === "1";
/** A hang detector for waits the design guarantees will end: generous, since only a hang should trip it. */
const HANG_MS = 30_000;
let checks = 0;

function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

function field(record: Message, key: string): Message {
  return message(record[key]);
}

type Sys = ReturnType<typeof asyncSys>;
const decoder = new TextDecoder();

/** Waits until `/proc/<pid>/stat` shows the process's main thread asleep in a syscall (`S`, as Linux shows it). */
async function sleeping(sys: Sys, pid: number): Promise<void> {
  let stat = "";
  await withTimeout(
    (async () => {
      for (;;) {
        stat = decoder.decode((await sys.nuriteo_readfile(AT.AT_FDCWD, `/proc/${pid}/stat`, 0, 4096)).buf);
        if (stat.slice(stat.lastIndexOf(") ") + 2).startsWith("S")) return;
        await sleep(1);
      }
    })(),
    HANG_MS,
    `pid ${pid} asleep in a syscall`
  ).catch((error: unknown) => {
    throw new Error(`${String(error)}; its stat reads ${JSON.stringify(stat)}`);
  });
}

/** Threads asleep in a syscall, from `/proc/loadavg`'s runnable/total field: what shows a thread that is not a process's main one. */
async function sleepingThreads(sys: Sys): Promise<number> {
  const [running, total] = (
    decoder.decode((await sys.nuriteo_readfile(AT.AT_FDCWD, "/proc/loadavg", 0, 256)).buf).split(" ")[3] ?? ""
  )
    .split("/")
    .map(Number);
  assert.ok(
    running !== undefined && total !== undefined && Number.isInteger(running) && Number.isInteger(total),
    "loadavg lists runnable/total threads"
  );
  return total - running;
}

{
  const kernel = await bootKernel();
  const guest = new Guest("files", await kernel.client.spawn(), { root: "/workspace/files" });
  const result = await guest.result();
  const errnos = field(result, "errnos");
  assert.equal(result["text"], "hello kernel", "write then read back");
  assert.equal(result["pread"], "kernel", "pread64 at an offset");
  assert.equal(result["size"], 12);
  assert.equal(Number(result["mode"]) & S_IFMT, 0o100_000, "regular file");
  assert.deepEqual(
    result["names"],
    [`..:${DT.DT_DIR}`, `.:${DT.DT_DIR}`, `a.txt:${DT.DT_REG}`],
    "getdents64 lists the directory"
  );
  assert.equal(result["readlink"], "b.txt");
  assert.equal(result["followedSize"], 12, "stat follows the symlink to the renamed file");
  assert.equal(Number(result["lstatMode"]) & S_IFMT, 0o120_000, "AT_SYMLINK_NOFOLLOW sees the link");
  assert.equal(result["readfileText"], "hello kernel", "nuriteo_readfile through a symlink");
  assert.equal(result["readfileSize"], 12);
  assert.deepEqual(
    errnos,
    {
      renamedAway: ERRNO.ENOENT,
      missing: ERRNO.ENOENT,
      exclusive: ERRNO.EEXIST,
      mkdirExisting: ERRNO.EEXIST,
      unlinkDir: ERRNO.EISDIR,
      rmdirNonEmpty: ERRNO.ENOTEMPTY,
      notDirectory: ERRNO.ENOTDIR,
      closedFd: ERRNO.EBADF,
      symlinkLoop: ERRNO.ELOOP
    },
    "errors carry Linux errno"
  );
  check("one worker: mkdir, write, read, getdents64, rename, stat, symlinks, nuriteo_readfile, errno cases");

  const main = asyncSys(new AsyncClient(attachChannel((await kernel.client.spawn()).endpoint)));
  const fd = await main.openat(AT.AT_FDCWD, "/workspace/shared.txt", O.O_CREAT | O.O_WRONLY, 0o644);
  await main.write(fd, new TextEncoder().encode("from the main thread"));
  await main.close(fd);
  const reader = new Guest("readText", await kernel.client.spawn(), { path: "/workspace/shared.txt" });
  assert.equal((await reader.result())["text"], "from the main thread", "worker reads what the main thread wrote");
  const writer = new Guest("writeText", await kernel.client.spawn(), {
    path: "/workspace/shared.txt",
    text: "from a worker"
  });
  await writer.result();
  const back = await main.nuriteo_readfile(AT.AT_FDCWD, "/workspace/shared.txt", 0, 1024);
  assert.equal(new TextDecoder().decode(back.buf), "from a worker", "main thread reads what a worker wrote");
  await assert.rejects(
    main.openat(AT.AT_FDCWD, "/workspace/none", O.O_RDONLY, 0),
    (error) => error instanceof SyscallError && error.errno === ERRNO.ENOENT
  );
  check("main-thread async client and a worker see the same file");

  const marker = 0x5a;
  const secret = await main.openat(AT.AT_FDCWD, "/workspace/secret", O.O_CREAT | O.O_RDWR, 0o600);
  await main.write(secret, new Uint8Array(64 * 1024).fill(marker));
  await main.lseek(secret, 0, 0);
  assert.equal(
    (await main.read(secret, 64 * 1024)).byteLength,
    64 * 1024,
    "another process reads its secret through the kernel"
  );
  await main.close(secret);
  const prober = new Guest("tails", await kernel.client.spawn(), {
    path: "/workspace/shared.txt",
    size: 64 * 1024,
    marker
  });
  const probed = await prober.result();
  assert.deepEqual(
    probed["honest"],
    { text: "from a worker", leaked: false },
    "a read leaves no byte of an earlier frame in the unwritten part of its buffer"
  );
  assert.deepEqual(
    probed["shifted"],
    { text: "from a worker", leaked: false },
    "a frame laid out unlike the encoder's is copied whole and leaks nothing either"
  );
  await prober.terminate();
  check("a large read of a short file returns its bytes and nothing an earlier call left in the kernel");

  const overclaimer = new Guest("overclaim", await kernel.client.spawn());
  const claimed = await overclaimer.result();
  assert.equal(claimed["ret"], -ERRNO.EINVAL, "a header claiming more than the slot holds is rejected");
  assert.equal(claimed["pidAfter"], overclaimer.task, "and the kernel keeps serving");
  await overclaimer.terminate();
  check("a frame whose header claims more than its slot is answered with EINVAL, not kernel death");

  {
    const bytes = (...parts: (string | number[])[]): Uint8Array =>
      new Uint8Array(parts.flatMap((part) => (typeof part === "string" ? [...new TextEncoder().encode(part)] : part)));
    const odd = bytes("caf", [0xff], "-", [0x80]);
    const moved = bytes([0xc3, 0x28], "moved");
    const target = bytes("to-", [0xfe, 0x80]);
    const under = (...name: Uint8Array[]): Uint8Array => bytes("/workspace/names/", ...name.map((part) => [...part]));
    await main.mkdirat(AT.AT_FDCWD, "/workspace/names", 0o755);
    await main.close(await main.openat(AT.AT_FDCWD, under(odd), O.O_CREAT | O.O_WRONLY, 0o644));
    await main.symlinkat(target, AT.AT_FDCWD, under(bytes("link")));
    await main.mkdirat(AT.AT_FDCWD, under(odd, bytes("-dir")), 0o755);
    const dir = await main.openat(AT.AT_FDCWD, "/workspace/names", O.O_RDONLY | O.O_DIRECTORY, 0);
    const listed = await main.getdents64(dir, 4096);
    await main.close(dir);
    assert.ok(
      listed.some((entry) => Buffer.from(entry.d_name_bytes).equals(odd)),
      "getdents64 hands back a non-UTF-8 name byte for byte"
    );
    assert.ok(
      listed.some((entry) => entry.d_name === "link"),
      "a UTF-8 name still decodes to a string"
    );
    assert.deepEqual(
      await main.readlinkat(AT.AT_FDCWD, under(bytes("link")), 256),
      target,
      "readlinkat returns the target's bytes"
    );
    await main.renameat2(AT.AT_FDCWD, under(odd), AT.AT_FDCWD, under(moved), 0);
    assert.equal((await main.newfstatat(AT.AT_FDCWD, under(moved), 0)).st_size, 0, "the renamed name stats");
    const cwd = await main.getcwd_bytes(4096);
    await main.chdir(under(odd, bytes("-dir")));
    assert.deepEqual(
      await main.getcwd_bytes(4096),
      under(odd, bytes("-dir")),
      "getcwd_bytes returns a non-UTF-8 directory byte for byte"
    );
    await main.chdir(cwd);
    check("getdents64, readlinkat, rename, stat, and getcwd keep non-UTF-8 names byte for byte");
  }

  const huge = await main.openat(AT.AT_FDCWD, "/workspace/huge", O.O_CREAT | O.O_RDWR, 0o644);
  const tooLarge = (error: unknown): boolean =>
    error instanceof SyscallError && !(error instanceof KernelDiedError) && error.errno === ERRNO.EFBIG;
  const most = 2 ** 53 - 4096;
  await assert.rejects(main.ftruncate(huge, most + 1), tooLarge);
  await assert.rejects(main.pwrite64(huge, new Uint8Array(8), most), tooLarge);
  await main.pwrite64(huge, new TextEncoder().encode("far"), 5 * 2 ** 30);
  const far = await main.fstat(huge);
  assert.deepEqual([far.st_size, far.st_blocks], [5 * 2 ** 30 + 3, 8], "only what was written is stored");
  await main.ftruncate(huge, most);
  assert.equal((await main.fstat(huge)).st_size, most, "the longest file is told exactly");
  await main.ftruncate(huge, 1 << 20);
  assert.equal((await main.fstat(huge)).st_size, 1 << 20, "and the kernel keeps serving");
  await main.close(huge);
  check("a file past 4 GiB stores what was written, and one past the longest is EFBIG");
  await Promise.all([guest, reader, writer].map((done) => done.terminate()));
  await shutdown(kernel);
}

{
  const kernel = await bootKernel();
  const observer = asyncSys(new AsyncClient(attachChannel((await kernel.client.spawn()).endpoint)));
  const readerChannel = await kernel.client.spawn();
  const reader = new Guest("pipeRead", readerChannel, { chunk: 64 * 1024 });
  const pipe = await reader.next("pipe");
  // Asleep in read before the writer exists: whatever it reads, the writer wrote after it blocked.
  await sleeping(observer, readerChannel.task);
  assert.equal(reader.inbox.failure, undefined);
  const writer = new Guest("pipeWrite", await kernel.client.thread(readerChannel.task), {
    fd: pipe["writeEnd"],
    size: MiB,
    seed: 7
  });
  const [read, wrote] = await Promise.all([reader.result(), writer.result()]);
  assert.equal(wrote["written"], MiB, "a 1 MiB write through a 64 KiB pipe returns the full count");
  assert.equal(read["total"], MiB, "reader drained every byte, then saw EOF when the writer closed");
  assert.equal(read["checksum"], wrote["checksum"], "bytes arrived intact and in order");
  check("two workers on a pipe: blocking read, EOF on close, 1 MiB write through a 64 KiB pipe");

  const parkedReaderChannel = await kernel.client.spawn();
  const parkedReader = new Guest("pipeRead", parkedReaderChannel, { chunk: 128 * 1024 });
  const parkedPipe = await parkedReader.next("pipe");
  await sleeping(observer, parkedReaderChannel.task);
  const overfill = 64 * 1024 + 1_277;
  const filler = new Guest("pipeWrite", await kernel.client.thread(parkedReaderChannel.task), {
    fd: parkedPipe["writeEnd"],
    size: overfill,
    seed: 9
  });
  const [drained, filled] = await Promise.all([parkedReader.result(), filler.result()]);
  assert.equal(
    filled["written"],
    overfill,
    "a write that parks and finishes within its own submit still gets its reply"
  );
  assert.equal(drained["total"], overfill);
  check("a write that fills the pipe, wakes a parked reader, and finishes before its submit returns");
  await Promise.all([parkedReader, filler].map((done) => done.terminate()));

  const epollChannel = await kernel.client.spawn();
  const parked = new Guest("epollPark", epollChannel, { syncCalls: 500 });
  const ready = await parked.next("ready");
  const synced = await parked.next("synced");
  assert.equal(synced["parkedThroughout"], true, "epoll_pwait stayed parked while the same task made 1,000 sync calls");
  assert.equal(synced["pid"], epollChannel.task);
  const poker = new Guest("eventfdWrite", await kernel.client.thread(epollChannel.task), { fd: ready["efd"] });
  assert.equal((await poker.result())["written"], 8);
  assert.deepEqual(
    (await parked.result())["events"],
    [{ events: SYSCALL_FLAGS.epoll.EPOLLIN, data: "42" }],
    "eventfd write from another worker woke the parked epoll_pwait"
  );
  check("epoll_pwait parked on the park slot during sync calls; woken by an eventfd write from another worker");

  const timed = new Guest("timeouts", await kernel.client.spawn(), { sleepMs: 50, epollMs: 30 });
  const timing = await timed.result(HANG_MS);
  // A timer must not fire early; how late it fires depends on the machine, so only a hang fails here.
  assert.ok(
    Number(timing["nanosleepMs"]) >= 50,
    `nanosleep(50 ms) returned early, after ${Number(timing["nanosleepMs"]).toFixed(1)} ms`
  );
  assert.ok(
    Number(timing["epollMs"]) >= 30,
    `epoll_pwait(30 ms) returned early, after ${Number(timing["epollMs"]).toFixed(1)} ms`
  );
  assert.equal(timing["epollCount"], 0);
  check(
    `timeouts from real wake_at timers: nanosleep 50 ms took ${Number(timing["nanosleepMs"]).toFixed(1)} ms, epoll_pwait 30 ms took ${Number(timing["epollMs"]).toFixed(1)} ms`
  );
  await Promise.all([reader, writer, parked, poker, timed].map((done) => done.terminate()));
  await shutdown(kernel);
}

{
  const kernel = await bootKernel();
  const owner = await kernel.client.spawn();
  const main = asyncSys(new AsyncClient(attachChannel(owner.endpoint)));
  const [readEnd, writeEnd] = await main.pipe2(0);
  const asleep = await sleepingThreads(main);
  const victimChannel = await kernel.client.thread(owner.task);
  const victim = new Guest("blockedRead", victimChannel, { fd: readEnd });
  await victim.next("blocking");
  // The victim is a thread, which /proc/<pid>/stat does not show; loadavg counts it once it sleeps in read.
  await withTimeout(
    (async () => {
      while ((await sleepingThreads(main)) <= asleep) await sleep(1);
    })(),
    HANG_MS,
    "the victim thread asleep in read"
  );
  await victim.terminate();
  assert.equal(await kernel.client.release(victimChannel.task), true, "kernel host closed the dead client's channel");
  assert.equal(await kernel.client.release(victimChannel.task), false, "release is idempotent");
  assert.equal(await main.write(writeEnd, new Uint8Array([1, 2, 3])), 3);
  const queued = new DataView((await main.ioctl(readEnd, "FIONREAD")).buffer).getInt32(0, true);
  assert.equal(queued, 3, "the cancelled read consumed nothing");
  const alive = await main.openat(AT.AT_FDCWD, "/workspace/alive.txt", O.O_CREAT | O.O_WRONLY, 0o644);
  await main.write(alive, new TextEncoder().encode("still here"));
  await main.close(alive);
  const survivor = new Guest("readText", await kernel.client.spawn(), { path: "/workspace/alive.txt" });
  assert.equal((await survivor.result())["text"], "still here", "other clients keep working");
  await survivor.terminate();
  check("client killed mid-read: its slots are cancelled and other clients continue");
  await shutdown(kernel);
}

{
  const kernel = await bootKernel();
  const waiters = await Promise.all([0, 1, 2].map(async () => new Guest("parkForever", await kernel.client.spawn())));
  await Promise.all(waiters.map((waiter) => waiter.next("blocking")));
  const mainChannel = attachChannel((await kernel.client.spawn()).endpoint);
  const main = asyncSys(new AsyncClient(mainChannel));
  const [readEnd] = await main.pipe2(0);
  const mainEpoll = await main.epoll_create1(0);
  const mainRead = main.read(readEnd, 1).then(
    () => "resolved",
    (error: unknown) => (error instanceof KernelDiedError ? error.name : String(error))
  );
  const mainPark = parkSys(new ParkClient(mainChannel))
    .epoll_pwait(mainEpoll, 1, -1, null)
    .then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.name : String(error))
    );
  // Each waiter's sync read is asleep in the kernel when it dies. (The main thread's waits are on its
  // async and park slots, which /proc does not show; they fail the same whether or not they arrived.
  // `main`'s async slot is taken by its read, so another client reads /proc.)
  const observer = asyncSys(new AsyncClient(attachChannel((await kernel.client.spawn()).endpoint)));
  for (const waiter of waiters) await sleeping(observer, waiter.task);
  const started = performance.now();
  kernel.client.injectPanic();
  const panic = await withTimeout(kernel.client.died, HANG_MS, "kernel death report");
  const results = await Promise.all(waiters.map((waiter) => waiter.result()));
  const deathMs = performance.now() - started;
  assert.match(panic, /kernel_inject_panic called/, "the panic message reaches the parent");
  for (const result of results) {
    assert.equal(result["sync"], "KernelDiedError", "blocked sync read fails");
    assert.equal(result["park"], "KernelDiedError", "parked epoll_pwait fails");
    assert.equal(result["after"], ERRNO.EIO, "later calls fail with EIO");
  }
  assert.equal(await mainRead, "KernelDiedError", "main thread's blocked read fails");
  assert.equal(await mainPark, "KernelDiedError", "main thread's parked epoll_pwait fails");
  check(`kernel panic: 8 waiters failed with KernelDiedError within ${deathMs.toFixed(1)} ms`);
  await Promise.all(waiters.map((waiter) => waiter.terminate()));
  await kernel.worker.terminate();
}

{
  const kernel = await bootKernel();
  const pairs = 4;
  const streamBytes = STRESS ? 64 * MiB : 4 * MiB;
  const started = performance.now();
  const results = await Promise.all(
    Array.from({ length: pairs }, async (_pair, index) => {
      const writerChannel = await kernel.client.spawn();
      const writer = new Guest("stress", writerChannel, {
        index: index * 2,
        role: "writer",
        seed: 100 + index,
        streamSeed: 900 + index,
        streamBytes
      });
      const pipe = await writer.next("pipe");
      const reader = new Guest("stress", await kernel.client.thread(writerChannel.task), {
        index: index * 2 + 1,
        role: "reader",
        seed: 200 + index,
        readEnd: pipe["readEnd"],
        streamBytes
      });
      const done = await Promise.all([writer.result(60_000), reader.result(60_000)]);
      await Promise.all([writer.terminate(), reader.terminate()]);
      return done;
    })
  );
  let mismatches = 0;
  let cycles = 0;
  for (const [wrote, read] of results) {
    if (
      wrote["streamChecksum"] !== read["streamChecksum"] ||
      wrote["streamBytes"] !== streamBytes ||
      read["streamBytes"] !== streamBytes
    )
      mismatches += 1;
    mismatches += Number(wrote["fileMismatches"]) + Number(read["fileMismatches"]);
    cycles += Number(wrote["fileCycles"]) + Number(read["fileCycles"]);
  }
  assert.equal(mismatches, 0, "every pipe stream and file round trip matched its checksum");
  assert.ok(cycles > 0);
  const stats = await kernel.client.stats();
  check(
    `stress: 8 workers, ${pairs} pipes x ${streamBytes / MiB} MiB, ${cycles} file round trips, 0 mismatches, ${stats.calls} calls in ${(performance.now() - started).toFixed(0)} ms`
  );
  assert.deepEqual([...(await kernel.client.enosysCounts())], [], "no test call reached an unimplemented syscall");
  await shutdown(kernel);
}

console.log(`kernel-host end-to-end test ok (${checks} scenarios)`);
