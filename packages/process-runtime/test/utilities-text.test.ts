/**
 * Text utilities whose behavior unfolds over time, which the differential harness cannot show:
 * tail following a file, tee passing each chunk on as it arrives, yes ending on SIGPIPE.
 */
import assert from "node:assert/strict";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { bootMachine, shutdown, sleep, spawn, wait } from "./harness.ts";
import type { Machine } from "./harness.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;
const DIR = "/tmp/utilities-text";
const encoder = new TextEncoder();

let checks = 0;
function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

async function write(machine: Machine, path: string, text: string, flags: number): Promise<void> {
  const fd = await machine.shell.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_CLOEXEC | flags, 0o644);
  await machine.shell.write(fd, encoder.encode(text));
  await machine.shell.close(fd);
}

const machine = await bootMachine();
try {
  await machine.shell.mkdirat(AT.AT_FDCWD, DIR, 0o755);
  const log = `${DIR}/log`;

  {
    await write(machine, log, "a\nb\n", O.O_TRUNC);
    const tail = await spawn(machine, ["tail", "-f", "-s", "0.05", "-n", "1", log], { path: "/usr/bin/tail" });
    assert.equal(await tail.stdout.next(), "b");
    await write(machine, log, "c\nd\n", O.O_APPEND);
    assert.equal(await tail.stdout.next(), "c");
    assert.equal(await tail.stdout.next(), "d");
    await write(machine, log, "new\n", O.O_TRUNC);
    assert.equal(await tail.stdout.next(), `tail: ${log}: file truncated`);
    assert.equal(await tail.stdout.next(), "new");
    await machine.shell.kill(tail.pid, SIG.SIGTERM);
    assert.deepEqual(await wait(machine, tail.pid), { kind: "signaled", signal: SIG.SIGTERM, core: false });
    check("tail -f prints what is appended, and starts over after the file is truncated");
  }

  {
    const other = `${DIR}/other`;
    await write(machine, log, "1\n", O.O_TRUNC);
    await write(machine, other, "x\n", O.O_TRUNC);
    const tail = await spawn(machine, ["tail", "-f", "-s", "0.05", log, other], { path: "/usr/bin/tail" });
    assert.equal(await tail.stdout.until("==> " + other + " <==\nx\n"), `==> ${log} <==\n1\n\n==> ${other} <==\nx\n`);
    await write(machine, log, "2\n", O.O_APPEND);
    assert.equal(await tail.stdout.until("2\n"), `\n==> ${log} <==\n2\n`);
    await machine.shell.kill(tail.pid, SIG.SIGTERM);
    await wait(machine, tail.pid);
    check("tail -f on two files prints a header whenever output switches between them");
  }

  {
    await write(machine, log, "old\n", O.O_TRUNC);
    const tail = await spawn(machine, ["tail", "-F", "-s", "0.05", "-n", "1", log], { path: "/usr/bin/tail" });
    assert.equal(await tail.stdout.next(), "old");
    await machine.shell.unlinkat(AT.AT_FDCWD, log, 0);
    assert.equal(await tail.stdout.next(), `tail: '${log}' has become inaccessible: No such file or directory`);
    await write(machine, log, "reborn\n", O.O_TRUNC);
    assert.equal(await tail.stdout.next(), `tail: '${log}' has appeared;  following new file`);
    assert.equal(await tail.stdout.next(), "reborn");
    await write(machine, `${DIR}/replacement`, "replaced\n", O.O_TRUNC);
    await machine.shell.renameat2(AT.AT_FDCWD, `${DIR}/replacement`, AT.AT_FDCWD, log, 0);
    assert.equal(await tail.stdout.next(), `tail: '${log}' has been replaced;  following new file`);
    assert.equal(await tail.stdout.next(), "replaced");
    await machine.shell.kill(tail.pid, SIG.SIGTERM);
    await wait(machine, tail.pid);
    check("tail -F follows the name across the file going away, coming back and being replaced");
  }

  {
    const watched = await spawn(machine, ["tail", "-f", "-s", "0.05", log], { path: "/usr/bin/tail" });
    await watched.stdout.next();
    const tail = await spawn(machine, ["tail", "-f", "-s", "0.05", `--pid=${watched.pid}`, "-n", "1", log], {
      path: "/usr/bin/tail"
    });
    assert.equal(await tail.stdout.next(), "replaced");
    await machine.shell.kill(watched.pid, SIG.SIGTERM);
    await wait(machine, watched.pid);
    assert.deepEqual(await wait(machine, tail.pid), { kind: "exited", code: 0 });
    check("tail -f --pid=PID exits once PID is gone");
  }

  {
    const tee = await spawn(machine, ["tee", `${DIR}/copy`], { path: "/usr/bin/tee", stdin: true });
    await machine.shell.write(tee.stdin as number, encoder.encode("first\n"));
    assert.equal(await tee.stdout.next(), "first");
    await machine.shell.write(tee.stdin as number, encoder.encode("second\n"));
    assert.equal(await tee.stdout.next(), "second");
    await machine.shell.close(tee.stdin as number);
    assert.deepEqual(await wait(machine, tee.pid), { kind: "exited", code: 0 });
    check("tee passes each chunk on while its input is still open");
  }

  {
    const yes = await spawn(machine, ["yes"], { path: "/usr/bin/yes" });
    assert.equal(await yes.stdout.next(), "y");
    await machine.shell.close(yes.stdoutFd);
    await sleep(10);
    assert.deepEqual(await wait(machine, yes.pid), { kind: "signaled", signal: SIG.SIGPIPE, core: false });
    check("yes ends by SIGPIPE when its reader goes away");
  }
} finally {
  await shutdown(machine);
}
console.log(`text utilities over time: ${checks} checks ok`);
