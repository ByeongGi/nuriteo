import assert from "node:assert/strict";

import { ChannelClosedError, KernelDiedError, SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { Winsize } from "../../protocol/src/sys/index.ts";
import type { AsyncSys, SpawnAction } from "../../protocol/src/sys/index.ts";
import {
  BIN,
  BROKEN_WORKER,
  bootMachine,
  drain,
  hostProcess,
  Lines,
  procPids,
  shellFds,
  shutdown,
  sleep,
  spawn,
  wait
} from "./harness.ts";

const { at: AT, open: O, signal: SIG, wait: W } = SYSCALL_FLAGS;
const ERRNO = { ENOENT: 2, ESRCH: 3, EINTR: 4, ENOEXEC: 8, EACCES: 13, EINVAL: 22 } as const;
const encoder = new TextEncoder();

let checks = 0;
function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

const machine = await bootMachine();
const { shell } = machine;

/** Resolves once `/proc/<pid>/stat` reports the process sleeping in a syscall, as Linux shows `S`. */
async function sleeping(pid: number): Promise<void> {
  for (let waited = 0; ; waited += 1) {
    const stat = new TextDecoder().decode(
      (await shell.nuriteo_readfile(AT.AT_FDCWD, `/proc/${pid}/stat`, 0, 4096)).buf
    );
    if (stat.slice(stat.lastIndexOf(") ") + 2).startsWith("S")) return;
    assert.ok(waited < 5_000, `pid ${pid} never blocked: ${stat}`);
    await sleep(1);
  }
}

{
  const child = await spawn(machine, ["args", "one", "two words"], { env: ["GREETING=hi", "EXIT_CODE=7"] });
  const report = JSON.parse(await drain(machine, child.stdoutFd));
  assert.deepEqual(report.argv, ["args", "one", "two words"]);
  assert.deepEqual(report.env, { GREETING: "hi", EXIT_CODE: "7" });
  assert.equal(report.pid, child.pid);
  assert.equal(report.ppid, machine.shellPid, "the shell is the parent");
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 7 });
  check("spawn passes argv and env, stdout arrives through a pipe, wait4 gets the exit code");
}

{
  const [pipeRead, pipeWrite] = await shell.pipe2(O.O_CLOEXEC);
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const writer = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/echo`, {
    argv: ["echo", "through", "a", "pipe"],
    actions: [{ kind: "dup2", from: pipeWrite, to: 1 }]
  });
  const reader = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/cat`, {
    argv: ["cat"],
    actions: [
      { kind: "dup2", from: pipeRead, to: 0 },
      { kind: "dup2", from: outWrite, to: 1 }
    ]
  });
  const fds = await spawn(machine, ["args"]);
  await Promise.all([pipeRead, pipeWrite, outWrite].map((fd) => shell.close(fd)));
  assert.equal(
    await drain(machine, outRead),
    "through a pipe\n",
    "cat saw EOF once echo exited, so no child held the O_CLOEXEC write end"
  );
  assert.deepEqual(await wait(machine, writer), { kind: "exited", code: 0 });
  assert.deepEqual(await wait(machine, reader), { kind: "exited", code: 0 });
  const listed = JSON.parse(await drain(machine, fds.stdoutFd));
  assert.deepEqual(
    listed.fds,
    [0, 1, 2],
    "a child inherits the shell's fd 0 and what spawn placed, never the O_CLOEXEC pipe ends"
  );
  await wait(machine, fds.pid);
  await shell.close(outRead);
  check(
    "echo | cat: two processes on a kernel pipe set up by file actions, EOF when the writer exits, O_CLOEXEC not inherited"
  );
}

{
  const script = "/tmp/hello";
  const middle = "/tmp/middle";
  for (const [path, text] of [
    [middle, `#!${BIN}/args\n`],
    [script, `#!${middle} flag\necho hi\n`]
  ] as const) {
    const fd = await shell.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_CLOEXEC, 0o755);
    await shell.write(fd, new TextEncoder().encode(text));
    await shell.close(fd);
  }
  const child = await spawn(machine, ["hello", "x"], { path: script });
  const report = JSON.parse(await drain(machine, child.stdoutFd));
  assert.deepEqual(
    report.argv,
    [`${BIN}/args`, middle, "flag", script, "x"],
    "each #! line put its interpreter and argument in front"
  );
  await wait(machine, child.pid);
  check("a #! script resolves through two interpreters to a built-in");
}

{
  const before = (await machine.client.processes()).processes.length;
  const victim = await spawn(machine, ["block"], { stdin: true });
  assert.equal(await victim.stdout.next(), "ready");
  assert.equal((await machine.client.processes()).processes.length, before + 1, "the host runs a worker for it");
  await shell.kill(victim.pid, SIG.SIGTERM);
  assert.deepEqual(await wait(machine, victim.pid), { kind: "signaled", signal: SIG.SIGTERM, core: false });
  assert.equal((await machine.client.processes()).processes.length, before, "its worker and channel are gone");
  await shell.close(victim.stdin ?? -1);
  await shell.close(victim.stdoutFd);
  check("SIGTERM with no handler ends the process: the parent sees the signal and the host dropped its worker");
}

{
  const survivor = await spawn(machine, ["survive"], { stdin: true });
  assert.equal(await survivor.stdout.next(), `sigkill ${ERRNO.EINVAL}`, "a handler for SIGKILL is refused");
  assert.equal(await survivor.stdout.next(), "ready");
  await shell.kill(survivor.pid, SIG.SIGTERM);
  assert.equal(await survivor.stdout.next(), `caught ${SIG.SIGTERM}`);
  await shell.write(survivor.stdin ?? -1, encoder.encode("still here\n"));
  await shell.close(survivor.stdin ?? -1);
  assert.equal(await survivor.stdout.next(), "read still here", "the SA_RESTART read resumed after the handler");
  assert.deepEqual(await wait(machine, survivor.pid), { kind: "exited", code: 0 });
  await shell.close(survivor.stdoutFd);
  check("a JS SIGTERM handler runs and the process carries on");
}

{
  const child = await spawn(machine, ["interrupted"], { stdin: true });
  assert.equal(await child.stdout.next(), "ready");
  await sleeping(child.pid);
  await shell.kill(child.pid, SIG.SIGUSR1);
  assert.equal(await child.stdout.next(), "handler");
  assert.equal(
    await child.stdout.next(),
    `first read errno ${ERRNO.EINTR}`,
    "without SA_RESTART the blocked read fails with EINTR"
  );
  assert.equal(await child.stdout.next(), "ready");
  await sleeping(child.pid);
  await shell.kill(child.pid, SIG.SIGUSR1);
  assert.equal(await child.stdout.next(), "handler");
  await shell.write(child.stdin ?? -1, encoder.encode("late\n"));
  assert.equal(
    await child.stdout.next(),
    "second read late",
    "with SA_RESTART the read was resubmitted and got the data"
  );
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 0 });
  await shell.close(child.stdin ?? -1);
  await shell.close(child.stdoutFd);
  check("a handler interrupts a blocked read: EINTR without SA_RESTART, transparent restart with it");
}

{
  const survivor = await spawn(machine, ["survive"], { stdin: true });
  await survivor.stdout.until("ready\n");
  await shell.kill(survivor.pid, SIG.SIGKILL);
  assert.deepEqual(await wait(machine, survivor.pid), { kind: "signaled", signal: SIG.SIGKILL, core: false });
  await shell.close(survivor.stdin ?? -1);
  await shell.close(survivor.stdoutFd);
  check("SIGKILL ends a process that handles SIGTERM");
}

{
  const child = await spawn(machine, ["block"], { stdin: true });
  await child.stdout.next();
  await shell.kill(child.pid, SIG.SIGSTOP);
  assert.deepEqual(await wait(machine, child.pid, W.WUNTRACED), { kind: "stopped", signal: SIG.SIGSTOP });
  await shell.kill(child.pid, SIG.SIGCONT);
  assert.deepEqual(await wait(machine, child.pid, W.WCONTINUED), { kind: "continued" });
  await shell.kill(child.pid, SIG.SIGTERM);
  assert.deepEqual(await wait(machine, child.pid), { kind: "signaled", signal: SIG.SIGTERM, core: false });
  await shell.close(child.stdin ?? -1);
  await shell.close(child.stdoutFd);
  check("SIGSTOP then SIGCONT, seen by the parent with WUNTRACED and WCONTINUED");
}

{
  const child = await spawn(machine, ["fail"]);
  assert.equal(await drain(machine, child.stdoutFd), "fail: boom\n", "the uncaught error's message went to fd 2");
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 1 });
  await shell.close(child.stdoutFd);
  check("a program that throws exits with status 1 and its message on stderr");
}

{
  const child = await spawn(machine, ["vanish"]);
  assert.deepEqual(await wait(machine, child.pid), { kind: "signaled", signal: SIG.SIGKILL, core: false });
  assert.equal(await drain(machine, child.stdoutFd), "", "the vanished process's descriptors closed");
  await shell.close(child.stdoutFd);
  assert.ok(!(await procPids(machine)).includes(child.pid), "reaped");
  check("a worker that ends without exit_group becomes a zombie killed by SIGKILL, and its parent reaps it");
}

{
  const parent = await spawn(machine, ["orphan"]);
  const orphan = Number(await parent.stdout.next());
  assert.deepEqual(await wait(machine, parent.pid), { kind: "exited", code: 0 });
  assert.ok((await procPids(machine)).includes(orphan), "the orphan outlives its parent");
  const stat = new TextDecoder().decode(
    (await shell.nuriteo_readfile(AT.AT_FDCWD, `/proc/${orphan}/stat`, 0, 4096)).buf
  );
  assert.equal(stat.split(" ")[3], "1", "init adopted it");
  for (let waited = 0; (await procPids(machine)).includes(orphan); waited += 20) {
    assert.ok(waited < 5_000, "the orphan exits and init reaps it");
    await sleep(20);
  }
  await shell.close(parent.stdoutFd);
  check("an orphan is adopted by init and reaped when it exits: no zombie left in /proc");
}

{
  const spawnErrno = async (path: string): Promise<number> => {
    try {
      await shell.nuriteo_spawn(AT.AT_FDCWD, path, { argv: [path] });
      return 0;
    } catch (error) {
      if (error instanceof SyscallError) return error.errno;
      throw error;
    }
  };
  for (const [path, mode, text] of [
    ["/tmp/plain", 0o644, "data\n"],
    ["/tmp/empty", 0o755, ""],
    ["/tmp/unknown", 0o755, "not a program this host has\n"]
  ] as const) {
    const fd = await shell.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_CLOEXEC, mode);
    await shell.write(fd, encoder.encode(text));
    await shell.close(fd);
  }
  assert.equal(await spawnErrno("/tmp/missing"), ERRNO.ENOENT, "missing file");
  assert.equal(await spawnErrno("/tmp/plain"), ERRNO.EACCES, "no execute permission");
  assert.equal(await spawnErrno("/tmp/empty"), ERRNO.ENOEXEC, "a format the kernel cannot read");
  assert.equal(await spawnErrno("/tmp/unknown"), ERRNO.ENOEXEC, "an executable the host has no program for");
  check("spawn failures: ENOENT, EACCES, ENOEXEC from the kernel, ENOEXEC from the host's factory");
}

{
  const configured = await bootMachine(undefined, undefined, { native: "compiled once", sizes: [1, 2] });
  const child = await spawn(configured, ["shared"]);
  assert.equal(await drain(configured, child.stdoutFd), '{"native":"compiled once","sizes":[1,2]}\n');
  assert.deepEqual(await wait(configured, child.pid), { kind: "exited", code: 0 });
  await shutdown(configured);
  check("every process receives the runner configuration's shared value");
}

{
  const pooled = await bootMachine(undefined, undefined, undefined, 2);
  for (let round = 0; round < 3; round += 1) {
    const child = await spawn(pooled, ["residue"]);
    assert.equal(await drain(pooled, child.stdoutFd), "undefined\n", "no program ran in this worker before");
    assert.deepEqual(await wait(pooled, child.pid), { kind: "exited", code: 0 });
  }
  const burst = await Promise.all(Array.from({ length: 50 }, () => spawn(pooled, ["residue"])));
  for (const child of burst) {
    assert.equal(await drain(pooled, child.stdoutFd), "undefined\n");
    assert.deepEqual(await wait(pooled, child.pid), { kind: "exited", code: 0 });
  }
  await shutdown(pooled);
  check("pooled workers each run one process: none sees a global another left, alone or in a burst of 50");
}

{
  const pooledBroken = await bootMachine(BROKEN_WORKER, undefined, undefined, 2);
  const child = await spawn(pooledBroken, ["echo", "never"]);
  assert.deepEqual(
    await wait(pooledBroken, child.pid),
    { kind: "exited", code: 127 },
    "a pooled runner that failed to load counts as a failed start"
  );
  await shutdown(pooledBroken);
  check("a pool whose runner cannot load still makes the child exit with status 127");
}

{
  const broken = await bootMachine(BROKEN_WORKER);
  const child = await spawn(broken, ["echo", "never"]);
  assert.deepEqual(
    await wait(broken, child.pid),
    { kind: "exited", code: 127 },
    "a runner that failed to load counts as a failed start"
  );
  assert.deepEqual(
    (await broken.client.processes()).processes.map((process) => process.pid),
    [broken.shellPid],
    "the failed runner left no process behind"
  );
  await shutdown(broken);
  check("a runner that cannot load makes the child exit with status 127");
}

{
  const fdsBefore = await shellFds(machine);
  const snapshotBefore = await machine.client.processes();
  const root = await spawn(machine, ["tree", "2", "7"]);
  assert.equal(await root.stdout.next(15_000), "57", "1 + 7 + 49 processes ran, each piped to its parent");
  assert.deepEqual(await wait(machine, root.pid), { kind: "exited", code: 0 });
  await shell.close(root.stdoutFd);
  assert.deepEqual(await procPids(machine), [1, machine.shellPid], "no zombie or live process is left in /proc");
  assert.deepEqual(await shellFds(machine), fdsBefore, "the shell holds the descriptors it held before");
  for (let waited = 0; (await machine.client.processes()).runners > snapshotBefore.runners; waited += 20) {
    assert.ok(waited < 5_000, "every worker's exit event arrives");
    await sleep(20);
  }
  assert.deepEqual(
    await machine.client.processes(),
    snapshotBefore,
    "the host has no process, channel, or live worker left over"
  );
  check("a tree of 57 short-lived processes with pipes leaves no worker, channel, zombie, or descriptor behind");
}

type Terminal = { readonly master: number; readonly slave: string };

async function openPty(owner: AsyncSys): Promise<Terminal> {
  const master = await owner.openat(AT.AT_FDCWD, "/dev/ptmx", O.O_RDWR | O.O_NOCTTY | O.O_CLOEXEC, 0);
  await owner.ioctl(master, "TIOCSPTLCK", new Uint8Array(4));
  const number = new DataView((await owner.ioctl(master, "TIOCGPTN")).buffer).getInt32(0, true);
  return { master, slave: `/dev/pts/${number}` };
}

function onTerminal(slave: string): SpawnAction[] {
  return [
    { kind: "open", fd: 0, path: slave, flags: O.O_RDWR, mode: 0 },
    { kind: "dup2", from: 0, to: 1 },
    { kind: "dup2", from: 0, to: 2 }
  ];
}

{
  const terminalShell = await hostProcess(machine.client);
  const { sys } = terminalShell;
  await sys.setsid();
  const { master, slave } = await openPty(sys);
  const ctty = await sys.openat(AT.AT_FDCWD, slave, O.O_RDWR | O.O_CLOEXEC, 0);
  await sys.ioctl(ctty, "TIOCSCTTY", 0);
  const screen = new Lines(terminalShell.reader, master);
  const type = (text: string): Promise<number> => sys.write(master, encoder.encode(text));
  const pid = await sys.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/tty`, {
    argv: ["tty", "fg"],
    pgroup: 0,
    actions: onTerminal(slave)
  });
  const background = await sys.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/sleep`, {
    argv: ["sleep", "30"],
    pgroup: 0,
    actions: [0, 1, 2].map((fd): SpawnAction => ({ kind: "open", fd, path: "/dev/null", flags: O.O_RDWR, mode: 0 }))
  });
  assert.equal(
    await screen.next(),
    `tty ready ${pid}`,
    "the program's output reaches the master with \\n turned into \\r\\n"
  );

  await type("helo\x7flo\n");
  const echoed = await screen.until('line "hello\\n"');
  assert.ok(echoed.startsWith("helo\b \blo\r\n"), `canonical mode echoed the erase: ${JSON.stringify(echoed)}`);
  check("PTY canonical mode: keystrokes echo, backspace edits the line, the program reads the finished line");

  await type("raw\n");
  await screen.until("raw on\r\n");
  await type("a");
  assert.equal(await screen.next(), "bytes 97", "in raw mode a byte arrives at once and is not echoed");
  check("PTY raw mode after the program clears ICANON and ECHO with TCSETS");

  await sys.ioctl(master, "TIOCSWINSZ", Winsize.encode({ ws_row: 40, ws_col: 100, ws_xpixel: 0, ws_ypixel: 0 }));
  assert.equal(await screen.next(), "winch 40x100", "SIGWINCH ran the handler, which read the new size");
  check("a window resize on the master delivers SIGWINCH to the foreground program");

  await type("\x1a");
  assert.deepEqual(await wait(terminalShell, pid, W.WUNTRACED), { kind: "stopped", signal: SIG.SIGTSTP });
  await sys.kill(pid, SIG.SIGCONT);
  assert.deepEqual(await wait(terminalShell, pid, W.WCONTINUED), { kind: "continued" });
  check("^Z on the master stops the foreground job, and its parent sees it with WUNTRACED; SIGCONT resumes it");

  await type("\x03");
  assert.deepEqual(await wait(terminalShell, pid), { kind: "signaled", signal: SIG.SIGINT, core: false });
  assert.ok((await procPids(machine)).includes(background), "the background process group did not get SIGINT");
  await sys.kill(background, SIG.SIGKILL);
  assert.deepEqual(await wait(terminalShell, background), { kind: "signaled", signal: SIG.SIGKILL, core: false });
  check("^C kills the foreground job and not a background job in the same session");

  await machine.client.release(terminalShell.pid);
}

{
  const { master, slave } = await openPty(shell);
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/tty`, {
    argv: ["tty", "leader"],
    setsid: true,
    actions: onTerminal(slave)
  });
  assert.equal(await new Lines(machine.reader, master).next(), `tty ready ${pid}`);
  await shell.close(master);
  assert.deepEqual(await wait(machine, pid), { kind: "signaled", signal: SIG.SIGHUP, core: false });
  check("closing the master hangs up the session leader with SIGHUP");
}

{
  const victim = await hostProcess(machine.client);
  const [readEnd] = await victim.sys.pipe2(O.O_CLOEXEC);
  const blocked = victim.sys.read(readEnd, 1).then(
    () => undefined,
    (error: unknown) => error
  );
  await sleeping(victim.pid);
  await shell.kill(victim.pid, SIG.SIGKILL);
  const closed = (error: unknown): boolean =>
    error instanceof ChannelClosedError && !(error instanceof KernelDiedError) && error.errno === ERRNO.ESRCH;
  assert.ok(closed(await blocked), "the blocked call of a killed process fails with ChannelClosedError");
  await assert.rejects(victim.sys.getpid(), closed, "and so does every later call");
  await assert.rejects(victim.reader.getpid(), closed, "on every channel of the process");
  assert.equal(await shell.getpid(), machine.shellPid, "the kernel lives on");
  check("a main-thread client whose process was killed sees ChannelClosedError, not kernel death");
}

console.log(`process end-to-end test ok (${checks} scenarios), /proc: ${(await procPids(machine)).join(" ")}`);
await shutdown(machine);
