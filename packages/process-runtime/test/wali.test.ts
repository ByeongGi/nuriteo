/**
 * The WALI host (src/wali/host.ts) run by a program with no libc: tests/fixtures/wali-probe
 * calls the `wali` imports directly with the layouts of the WALI specification. What the program
 * prints is compared with what the kernel says through the test's own syscalls. Needs
 * `pnpm build:wali-probe`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { ERRNO, SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireProbe } from "../../../tests/fixtures/wali-probe/build.ts";
import { bootMachine, drain, shutdown, spawn, wait } from "./harness.ts";
import type { Spawned, SpawnOptions } from "./harness.ts";

const { at: AT, open: O, signal: SIG, dirent: DT } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const HOME = "/workspace";
const PROBE = "/home/user/probe.wasm";
const NOTES = "notes for the probe\n";

let checks = 0;
function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

const machine = await bootMachine();
const { shell } = machine;

async function put(path: string, bytes: Uint8Array, mode: number): Promise<void> {
  const fd = await shell.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, mode);
  for (let rest = bytes; rest.byteLength > 0;) rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
  await shell.close(fd);
}

/** The names in `directory`, sorted, without `.` and `..`. */
async function listing(directory: string): Promise<string[]> {
  const fd = await shell.openat(AT.AT_FDCWD, directory, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  try {
    const entries = await shell.getdents64(fd, 4096);
    return entries
      .map((entry) => entry.d_name)
      .filter((name) => name !== "." && name !== "..")
      .sort();
  } finally {
    await shell.close(fd);
  }
}

function probe(args: readonly string[], options: SpawnOptions = {}): Promise<Spawned> {
  return spawn(machine, ["probe", ...args], { ...options, path: PROBE });
}

/** Runs the probe to its end: what it wrote, and how it ended. */
async function ran(args: readonly string[], options: SpawnOptions = {}): Promise<[string, unknown]> {
  const child = await probe(args, options);
  const output = await drain(machine, child.stdoutFd);
  return [output, await wait(machine, child.pid)];
}

const lines = (...text: readonly string[]): string => text.map((line) => `${line}\n`).join("");
const EXITED = { kind: "exited", code: 0 };

try {
  await put(PROBE, new Uint8Array(fs.readFileSync(requireProbe())), 0o755);
  await shell.chdir(HOME);
  await put("notes.txt", encoder.encode(NOTES), 0o640);

  assert.deepEqual(await ran(["args", "one", "two words", "한글"]), [lines("one", "two words", "한글"), EXITED]);
  check("a WALI image starts and copies its arguments");

  assert.deepEqual(await ran(["env"], { env: ["GREETING=hi there", "EMPTY=", "한=글"] }), [
    lines("GREETING=hi there", "EMPTY=", "한=글"),
    EXITED
  ]);
  assert.deepEqual(await ran(["env"]), [lines("no environment"), EXITED]);
  check("the environment comes as a file the host serves: access, open, fstat, mmap");

  assert.deepEqual(await ran(["cat", "notes.txt"]), [NOTES, EXITED]);
  assert.deepEqual(await ran(["cat", "missing"]), [lines(`open -${ERRNO.ENOENT}`), { kind: "exited", code: 1 }]);
  check("open and read by the names x86-64 has, with -errno results");

  {
    const stat = await shell.newfstatat(AT.AT_FDCWD, "notes.txt", 0);
    const fields = `mode ${stat.st_mode.toString(8)} size ${NOTES.length} nlink 1 uid ${stat.st_uid} gid ${stat.st_gid} ino ${stat.st_ino} mtime ${stat.st_mtime}.${stat.st_mtime_nsec}`;
    assert.equal(stat.st_mode & 0o777, 0o640);
    assert.deepEqual(await ran(["stat", "notes.txt"]), [
      lines(`stat ${fields}`, `lstat ${fields}`, `fstat ${fields}`),
      EXITED
    ]);
    assert.deepEqual(await ran(["stat", "missing"]), [
      lines(...["stat", "lstat", "fstat"].map((call) => `${call} error -${ERRNO.ENOENT}`)),
      EXITED
    ]);
    check("stat, lstat and fstat fill x86-64's struct stat with the kernel's values");
  }

  assert.deepEqual(await ran(["files"]), [
    lines(
      "mkdir 0",
      "create 0",
      "writev 12",
      "pwrite 1",
      "close 0",
      "rename 0",
      "symlink 0",
      "readlink 1",
      "seek 6",
      "read world",
      "pread 5",
      "Jello",
      `O_DIRECTORY on a file -${ERRNO.ENOTDIR}`,
      `O_NOFOLLOW on a link -${ERRNO.ELOOP}`,
      "O_DIRECTORY on a directory 0",
      `entry ${DT.DT_DIR} .`,
      `entry ${DT.DT_DIR} ..`,
      `entry ${DT.DT_REG} b`,
      `entry ${DT.DT_LNK} l`,
      `access missing -${ERRNO.ENOENT}`,
      "unlink 0",
      "rmdir 0"
    ),
    EXITED
  ]);
  check("files and directories, with x86-64's open flags turned into the kernel's");

  {
    const [output, status] = await ran(["more"]);
    assert.equal(
      output.replace(/ ino \d+ /u, " ino N "),
      lines(
        "mkdirat 0",
        "openat 0",
        "write 10",
        "ftruncate 0",
        "seek 0",
        "readv 4",
        "0123",
        "fchmodat 0",
        "utimensat 0",
        "linkat 0",
        "newfstatat 0",
        `linked mode 100640 size 4 nlink 2 uid ${await shell.getuid()} gid ${await shell.getgid()} ino N mtime 2000000000.123456789`,
        "atime 10005",
        "symlinkat 0",
        "newfstatat nofollow is a link 1",
        "readlinkat 1",
        "renameat 0",
        "faccessat 0",
        `faccessat missing -${ERRNO.ENOENT}`,
        "fchdir 0",
        "unlink in the new directory 0",
        "fchdir back 0",
        "unlinkat directory 0",
        "F_SETFL 0",
        "F_GETFL has O_NONBLOCK 1",
        `read would block -${ERRNO.EAGAIN}`,
        "F_DUPFD_CLOEXEC 20",
        "FIONREAD 0",
        "readable 3",
        `TIOCGWINSZ on a pipe -${ERRNO.ENOTTY}`,
        `ioctl unknown -${ERRNO.ENOTTY}`,
        "ppoll times out 0",
        "getrlimit 0",
        "prlimit64 0",
        "limits agree 1",
        "getrandom 32",
        "random is not zeros 1",
        `wait4 without children -${ERRNO.ECHILD}`,
        "futex wake 0",
        `futex wait on another value -${ERRNO.EAGAIN}`,
        `futex wait times out -${ERRNO.ETIMEDOUT}`,
        "clock_getres 0",
        "resolution is under a second 1",
        "gettimeofday 0",
        "microseconds in range 1",
        `umask ${0o022}`,
        `umask again ${0o027}`,
        "sigaltstack 0",
        "no alternate stack 2"
      )
    );
    assert.deepEqual(status, EXITED);
    assert.deepEqual(await listing(HOME), ["notes.txt"]);
    check("the *at calls, readv, fcntl, ioctl, limits, futex on one thread, and the rest of the small calls");
  }

  assert.deepEqual(await ran(["pipe"]), [
    lines("pipe2 0", "poll empty 0", "dup2 1", "write 4", "poll ready 1", "revents 1", "ping"),
    EXITED
  ]);
  check("pipe2, dup2 and poll");

  assert.deepEqual(await ran(["mem", "notes.txt"]), [
    lines(
      "mapped 1",
      "fresh pages are zero 1",
      "munmap 0",
      "reused pages are zero 1",
      `mremap in place refused -${ERRNO.ENOMEM}`,
      "mremap moved 1",
      "mremap kept the data 1",
      "mremap shrink 1",
      `munmap unaligned -${ERRNO.EINVAL}`,
      "munmap 0",
      "brk does not move 1"
    ) +
      `file mapping ${NOTES}` +
      lines(`shared writable file mapping -${ERRNO.ENODEV}`, `mapping a closed descriptor -${ERRNO.EBADF}`),
    EXITED
  ]);
  check("mmap, munmap and mremap inside the wasm memory; a private file mapping is a copy");

  assert.deepEqual(await ran(["signal"]), [
    lines(
      "sigaction 0",
      "old handler is default 1",
      `handler ${SIG.SIGUSR1}`,
      "kill 0",
      `taken ${SIG.SIGUSR1}`,
      "sigaction again 0",
      "old handler is ours 1",
      "block 0",
      "sigaction 0",
      "kill 0",
      "taken while blocked 0",
      "pending 1",
      `info handler ${SIG.SIGUSR2}`,
      `si_signo ${SIG.SIGUSR2}`,
      "context 1",
      "unblock 0",
      `taken ${SIG.SIGUSR2}`,
      "ignore 0",
      "kill ignored 0",
      "default 0",
      `bad signal -${ERRNO.EINVAL}`,
      "dying"
    ),
    { kind: "signaled", signal: SIG.SIGTERM, core: false }
  ]);
  check("a handler is called through the function table; masks, SIG_IGN and SIG_DFL are the kernel's");

  {
    const [output, status] = await ran(["time"]);
    const [monotonic, nanosleep, slept, realtime] = output.trimEnd().split("\n");
    assert.deepEqual(
      [monotonic, nanosleep, slept, status],
      ["monotonic 0", "nanosleep 0", "slept at least 20 ms 1", EXITED]
    );
    const now = (await shell.clock_gettime(SYSCALL_FLAGS.clock.CLOCK_REALTIME)).tv_sec;
    const seen = Number(realtime?.replace("realtime ", ""));
    assert.ok(seen <= now && seen >= now - 60, `realtime ${seen} against ${now}`);
    check("clock_gettime and nanosleep");
  }

  {
    const child = await probe(["ids"]);
    const names = await shell.uname();
    assert.equal(
      await drain(machine, child.stdoutFd),
      lines(
        `pid ${child.pid}`,
        `ppid ${await shell.getpid()}`,
        `uid ${await shell.getuid()}`,
        `cwd ${HOME} ${HOME.length + 1}`,
        `getcwd too small -${ERRNO.ERANGE}`,
        "chdir 0",
        "cwd /",
        "uname 0",
        `sysname ${names.sysname}`,
        `machine ${names.machine}`
      )
    );
    assert.deepEqual(await wait(machine, child.pid), EXITED);
    check("ids, the working directory and uname");
  }

  assert.deepEqual(await ran(["exit", "7"]), ["", { kind: "exited", code: 7 }]);
  assert.deepEqual(await ran(["bogus"]), [lines("usage: probe <command>"), { kind: "exited", code: 2 }]);
  check("exit_group and __proc_exit carry the exit code");

  assert.deepEqual(await ran(["enosys"]), [lines(`fork -${ERRNO.ENOSYS}`), EXITED]);
  check("a syscall the host does not have answers ENOSYS");

  assert.deepEqual(await ran(["fault"]), [
    lines(`write from outside the memory -${ERRNO.EFAULT}`, `stat into outside the memory -${ERRNO.EFAULT}`),
    EXITED
  ]);
  check("a pointer outside the memory is EFAULT");

  {
    const child = await probe(["spin"]);
    assert.equal(await child.stdout.next(), "spinning");
    await shell.kill(child.pid, SIG.SIGINT);
    assert.deepEqual(await wait(machine, child.pid), { kind: "signaled", signal: SIG.SIGINT, core: false });
    check("SIGINT ends a program that makes no syscall");
  }
} finally {
  await shutdown(machine);
}
console.log(`wali host ok (${checks} checks)`);
