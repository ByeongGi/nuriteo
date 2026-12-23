/**
 * A C program linked against wali-musl, run in the kernel and compared with the same source
 * built by this machine's compiler: output and how it ended. tests/fixtures/wali-libc/probe.c
 * prints nothing that differs between machines. Needs `pnpm build:wali-probe`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireLibcProbe } from "../../../tests/fixtures/wali-libc/build.ts";
import { bootMachine, drain, shutdown, spawn, wait } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const { wasm, native } = requireLibcProbe();
const HOME = "/workspace";
const PROBE = "/home/user/libc-probe.wasm";
const NOTES = "notes for the probe\nsecond line\n";
const ENV = { GREETING: "hi there", EMPTY: "" };

/** `SELF` among the arguments stands for the program's own path, the kernel's or the host's. */
const SELF = "SELF";
type Case = { readonly args: readonly string[]; readonly input?: string; readonly label: string };
const CASES: readonly Case[] = [
  { args: ["args", "one", "two words", "한글"], label: "argv" },
  { args: ["env", "GREETING", "EMPTY", "MISSING"], label: "getenv" },
  { args: ["upper"], input: "piped in\nto stdin\n", label: "stdin to end of file" },
  { args: ["cat", "notes.txt"], label: "fopen and fread" },
  { args: ["cat", "missing"], label: "strerror of a failed fopen, exit 1" },
  { args: ["files"], label: "mkdir, stat, rename, symlink, truncate, readdir, unlink" },
  { args: ["mem"], label: "malloc, realloc and calloc over 80 MB" },
  { args: ["signal"], label: "sigaction, siginfo, masks, SIG_IGN, death by SIGTERM" },
  { args: ["pipe"], label: "pipe, poll, O_NONBLOCK, fdopen" },
  { args: ["socket"], label: "socketpair, a Unix and a TCP listener with a client, options, shutdown" },
  { args: ["spawn", SELF], label: "posix_spawn: file actions, attributes, PATH, exit and signal statuses" },
  { args: ["shell"], label: "system and popen through /bin/sh" },
  { args: ["jump"], label: "setjmp and longjmp, out of deep calls and out of a signal handler" },
  { args: ["fork", SELF], label: "fork and exec: redirection, a failed exec, _exit, signals, vfork" },
  { args: ["threads"], label: "threads: a mutex, thread-local storage, a condition variable, blocking I/O" },
  { args: ["lock", SELF], label: "fcntl record locks: conflicts, F_GETLK, F_SETLKW, release on exit and on close" },
  { args: ["time"], label: "nanosleep, time, gmtime" },
  { args: ["format"], label: "printf, libm, strtod, getcwd, stderr" },
  { args: ["exit", "9"], label: "exit code" },
  { args: ["atexit"], label: "main returns: stdio is flushed and atexit runs" },
  { args: ["abort"], label: "abort is SIGABRT" },
  { args: ["nonsense"], label: "usage, exit 2" }
];

const machine = await bootMachine();
const { shell } = machine;
/** The host program's working directory, with the same file the kernel side gets. */
const hostHome = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-wali-libc-"));

async function put(file: string, bytes: Uint8Array, mode: number): Promise<void> {
  const fd = await shell.openat(AT.AT_FDCWD, file, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, mode);
  for (let rest = bytes; rest.byteLength > 0;) rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
  await shell.close(fd);
}

try {
  await put(PROBE, new Uint8Array(fs.readFileSync(wasm)), 0o755);
  await shell.chdir(HOME);
  await put("notes.txt", encoder.encode(NOTES), 0o644);
  fs.writeFileSync(path.join(hostHome, "notes.txt"), NOTES);

  for (const { args, input, label } of CASES) {
    const child = await spawn(machine, ["probe", ...args.map((arg) => (arg === SELF ? PROBE : arg))], {
      path: PROBE,
      env: Object.entries(ENV).map(([name, value]) => `${name}=${value}`),
      stdin: input !== undefined
    });
    if (child.stdin !== undefined) {
      await shell.write(child.stdin, encoder.encode(input ?? ""));
      await shell.close(child.stdin);
    }
    const output = await drain(machine, child.stdoutFd);
    const status = await wait(machine, child.pid);
    const host = spawnSync(
      native,
      args.map((arg) => (arg === SELF ? native : arg)),
      { cwd: hostHome, env: ENV, input: input ?? "", encoding: "utf8" }
    );
    assert.equal(output, host.stdout + host.stderr, `probe ${args.join(" ")}`);
    const expected =
      host.signal === null
        ? { kind: "exited", code: host.status }
        : { kind: "signaled", signal: os.constants.signals[host.signal], core: false };
    assert.deepEqual(status, expected, `probe ${args.join(" ")}: how it ended`);
    console.log(`  ok ${label} (${host.signal ?? `exit ${host.status}`})`);
  }
} finally {
  fs.rmSync(hostHome, { recursive: true });
  await shutdown(machine);
}
console.log(`wali-musl program matches the host build (${CASES.length} cases)`);
