// SIGINT, SIGQUIT and SIGTERM sent to a non-interactive shell's process group, as Ctrl-C on a
// terminal sends them, while a child that catches the signal finishes its work. Each expectation
// is what dash 0.5.12 (`sh`) and bash 5.2 (`bash`) printed in Debian bookworm for the same script,
// in order, with "<<...>>" marking when and how the shell itself ended.
import assert from "node:assert/strict";

import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { waitStatus } from "../../protocol/src/sys/index.ts";
import { BIN, bootMachine, procPids, shutdown, sleep } from "./harness.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Catches the signal ($3, default INT), writes LATE-<tag> 0.3 s later and exits with $2. It waits
 * in one `sleep`, so a signal sent once that sleep runs reaches a child at its default action
 * (whose death the shell may report, as "Quit"), whatever the load.
 */
const CHILD = `trap 'sleep 0.3; echo "LATE-$1"; exit \${2:-0}' \${3:-INT}
echo "ready-$1"
sleep 3
echo "TIMEOUT-$1"
`;

type Case = {
  readonly name: string;
  readonly signal: number;
  readonly script: string;
  readonly sh: string;
  readonly bash: string;
};

const CASES: readonly Case[] = [
  {
    name: "a ( ) subshell waits for its child, then dash dies of SIGINT; bash goes on since the child caught it",
    signal: SIG.SIGINT,
    script: "( c A; echo sub-after $? ); echo after $?",
    sh: "ready-A | LATE-A | <<killed by 2>>",
    bash: "ready-A | LATE-A | sub-after 0 | after 0 | <<exit 0>>"
  },
  {
    name: "a pipeline stage run as a child shell holds SIGINT as its parent does",
    signal: SIG.SIGINT,
    script: "{ c A; echo s1 $? >&2; } | { cat; echo s2; }; echo after $?",
    sh: "ready-A | <<killed by 2>>",
    bash: "ready-A | s1 141 | after 130 | <<exit 0>>"
  },
  {
    name: "with an INT trap, dash's subshells take SIGINT at its default action and the trap runs once",
    signal: SIG.SIGINT,
    script: "trap 'echo TRAP' INT; { c A; echo s1 $? >&2; } | { cat; echo s2; }; echo after $?",
    sh: "ready-A | TRAP | after 130 | <<exit 0>>",
    bash: "ready-A | s1 141 | TRAP | after 130 | <<exit 0>>"
  },
  {
    name: "a command substitution under an INT trap: dash's ends at once, bash's waits",
    signal: SIG.SIGINT,
    script: `trap 'echo TRAP' INT; x=$(c A >&2; echo cs-after $? >&2); echo "after $?"`,
    sh: "ready-A | TRAP | after 130 | <<exit 0>> | LATE-A",
    bash: "ready-A | LATE-A | cs-after 0 | TRAP | after 0 | <<exit 0>>"
  },
  {
    name: "wait gives way to a trapped SIGINT with 130; an async list ignores SIGINT in dash",
    signal: SIG.SIGINT,
    script: "trap 'echo TRAP' INT; { c A; echo bg-after $?; } & wait; echo after $?",
    sh: "ready-A | TRAP | after 130 | <<exit 0>>",
    bash: "ready-A | TRAP | after 130 | <<exit 0>> | LATE-A | bg-after 0"
  },
  {
    name: "a loop of builtins with no child ends on SIGINT, or runs the trap",
    signal: SIG.SIGINT,
    script: "trap 'echo TRAP; exit 7' INT; echo ready; while :; do :; done; echo after $?",
    sh: "ready | TRAP | <<exit 7>>",
    bash: "ready | TRAP | <<exit 7>>"
  },
  {
    name: "a signal ignored on entry stays ignored: the child's trap is listed but never runs",
    signal: SIG.SIGINT,
    script: `trap '' INT; sh -c 'trap "echo CHILDTRAP" INT; trap; sleep 0.6; echo woke'; echo after $?`,
    sh: "trap -- 'echo CHILDTRAP' INT | woke | after 0 | <<exit 0>>",
    bash: "trap -- 'echo CHILDTRAP' INT | woke | after 0 | <<exit 0>>"
  },
  {
    name: "SIGQUIT kills dash at once; bash ignores it for itself",
    signal: SIG.SIGQUIT,
    script: "c A 0 QUIT; echo after $?",
    sh: "ready-A | Quit | <<killed by 3>> | LATE-A",
    bash: "ready-A | Quit | LATE-A | after 0 | <<exit 0>>"
  }
];

const machine = await bootMachine();
const { shell, reader } = machine;
let checks = 0;
try {
  const fd = await shell.openat(AT.AT_FDCWD, "/tmp/c", O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o755);
  await shell.write(fd, encoder.encode(`#!/bin/sh\n${CHILD}`));
  await shell.close(fd);

  /** Whether a `sleep` runs in process group `pgid`, from each process's stat line. */
  const sleeping = async (pgid: number): Promise<boolean> => {
    for (const pid of await procPids(machine)) {
      try {
        const stat = decoder.decode((await shell.nuriteo_readfile(AT.AT_FDCWD, `/proc/${pid}/stat`, 0, 4096)).buf);
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (stat.includes("(sleep)") && Number(fields[2]) === pgid && fields[0] !== "Z") return true;
      } catch (error) {
        if (!(error instanceof SyscallError)) throw error;
      }
    }
    return false;
  };

  /**
   * Runs `script` in its own process group and sends `signal` to the group once the script is
   * where the case is about: its first line printed and, when it has a child, that child's
   * `sleep` running. A fixed delay raced the child under load (the signal could land between
   * the child's steps). Records the screen and the end.
   */
  const run = async (sh: string, script: string, signal: number): Promise<string> => {
    const [read, write] = await shell.pipe2(O.O_CLOEXEC);
    const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/${sh}`, {
      argv: [sh, "-c", script],
      envp: [`PATH=${BIN}`],
      pgroup: 0,
      actions: [
        { kind: "open", fd: 0, path: "/dev/null", flags: O.O_RDONLY, mode: 0 },
        { kind: "dup2", from: write, to: 1 },
        { kind: "dup2", from: write, to: 2 }
      ]
    });
    await shell.close(write);
    let text = "";
    const pump = (async () => {
      for (let chunk = await reader.read(read, 4096); chunk.byteLength > 0; chunk = await reader.read(read, 4096))
        text += decoder.decode(chunk);
    })();
    for (let waited = 0; text === "" || (script.includes("/tmp/c") && !(await sleeping(pid))); waited += 10) {
      assert.ok(waited < 10_000, `${sh} -c ${JSON.stringify(script)} got ready: ${JSON.stringify(text)}`);
      await sleep(10);
    }
    await shell.kill(-pid, signal);
    for (let waited = 0; ; waited += 10) {
      assert.ok(waited < 5_000, `${sh} -c ${JSON.stringify(script)} ended`);
      const reaped = await shell.wait4(pid, 1);
      if (reaped.pid === pid && reaped.wstatus !== null) {
        const status = waitStatus(reaped.wstatus);
        await sleep(20);
        text += `<<${status.kind === "signaled" ? `killed by ${status.signal}` : status.kind === "exited" ? `exit ${status.code}` : status.kind}>>\n`;
        break;
      }
      await sleep(10);
    }
    await sleep(800);
    try {
      await shell.kill(-pid, SIG.SIGKILL);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
    await pump;
    await shell.close(read);
    return text.trimEnd().split("\n").join(" | ");
  };

  for (const entry of CASES) {
    for (const sh of ["sh", "bash"] as const) {
      const script = entry.script.replaceAll(/\bc A/g, "/tmp/c A");
      assert.equal(await run(sh, script, entry.signal), entry[sh], `${sh}: ${entry.name}`);
    }
    checks += 1;
    console.log(`  ok ${entry.name}`);
  }
} finally {
  await shutdown(machine);
}
console.log(`signal test ok (${checks} checks)`);
