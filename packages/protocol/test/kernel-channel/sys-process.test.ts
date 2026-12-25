import assert from "node:assert/strict";

import { SYSCALL_FLAGS } from "../../src/syscall-abi.ts";
import {
  childStatus,
  NuriteoSpawnAction,
  NuriteoSpawnAttr,
  spawnBlock,
  Termios,
  waitStatus,
  WEXITSTATUS,
  WIFCONTINUED,
  WIFEXITED,
  WIFSIGNALED,
  WIFSTOPPED,
  WTERMSIG
} from "../../src/sys/index.ts";
import type { Siginfo } from "../../src/sys/index.ts";

const SIG = SYSCALL_FLAGS.signal;
const SPAWN = SYSCALL_FLAGS.spawn;

{
  const exited = 3 << 8;
  const killed = SIG.SIGKILL;
  const stopped = (SIG.SIGTSTP << 8) | 0x7f;
  const continued = 0xffff;
  assert.deepEqual(
    [exited, killed, stopped, continued].map((status) => [
      WIFEXITED(status),
      WIFSIGNALED(status),
      WIFSTOPPED(status),
      WIFCONTINUED(status)
    ]),
    [
      [true, false, false, false],
      [false, true, false, false],
      [false, false, true, false],
      [false, false, false, true]
    ],
    "exactly one W* test holds for each kind of status"
  );
  assert.equal(WEXITSTATUS(exited), 3);
  assert.equal(WTERMSIG(killed | 0x80), SIG.SIGKILL, "the core bit is not part of the signal");
  assert.deepEqual(waitStatus(killed | 0x80), { kind: "signaled", signal: SIG.SIGKILL, core: true });
  assert.deepEqual(waitStatus(stopped), { kind: "stopped", signal: SIG.SIGTSTP });

  const info = (si_code: number, si_status: number, si_pid = 7): Siginfo => ({
    si_signo: SIG.SIGCHLD,
    si_errno: 0,
    si_code,
    si_pid,
    si_uid: 1000,
    si_status,
    si_value_high: 0,
    si_utime: 0,
    si_stime: 0
  });
  assert.deepEqual(childStatus(info(SIG.CLD_EXITED, 0)), { kind: "exited", code: 0 });
  assert.deepEqual(childStatus(info(SIG.CLD_KILLED, SIG.SIGTERM)), {
    kind: "signaled",
    signal: SIG.SIGTERM,
    core: false
  });
  assert.deepEqual(childStatus(info(SIG.CLD_CONTINUED, SIG.SIGCONT)), { kind: "continued" });
  assert.equal(childStatus(info(0, 0, 0)), undefined, "WNOHANG with no child leaves si_pid at 0");
}

{
  const block = spawnBlock({
    argv: ["cat", "-"],
    envp: ["A=1"],
    pgroup: 0,
    actions: [
      { kind: "dup2", from: 4, to: 0 },
      { kind: "open", fd: 1, path: "/tmp/out", flags: 0o1101, mode: 0o644 },
      { kind: "close", fd: 4 }
    ]
  });
  const head = NuriteoSpawnAttr.decode(block);
  assert.deepEqual(
    { flags: head.flags, pgroup: head.pgroup, argc: head.argc, envc: head.envc, nactions: head.nactions },
    { flags: SPAWN.POSIX_SPAWN_SETPGROUP, pgroup: 0, argc: 2, envc: 1, nactions: 3 },
    "only the attributes given set their flags"
  );
  const strings = new TextDecoder().decode(block.subarray(NuriteoSpawnAttr.size, NuriteoSpawnAttr.size + 10));
  assert.equal(strings, "cat\0-\0A=1\0", "argv then envp, each NUL-terminated");
  const actions = block.subarray(NuriteoSpawnAttr.size + 10);
  assert.deepEqual(NuriteoSpawnAction.decode(actions), { kind: SPAWN.SPAWN_DUP2, fd: 0, src: 4, flags: 0, mode: 0 });
  const open = actions.subarray(NuriteoSpawnAction.size);
  assert.deepEqual(NuriteoSpawnAction.decode(open), {
    kind: SPAWN.SPAWN_OPEN,
    fd: 1,
    src: 0,
    flags: 0o1101,
    mode: 0o644
  });
  const path = open.subarray(NuriteoSpawnAction.size, NuriteoSpawnAction.size + 9);
  assert.equal(new TextDecoder().decode(path), "/tmp/out\0", "an open action carries its path after it");
  assert.equal(
    block.byteLength,
    NuriteoSpawnAttr.size + 10 + 3 * NuriteoSpawnAction.size + 9,
    "nothing trails the last action"
  );
}

{
  const cc = new Uint8Array(19).map((_value, index) => index + 1);
  const termios = { c_iflag: 1, c_oflag: 2, c_cflag: 3, c_lflag: 4, c_line: 0, c_cc: cc };
  assert.deepEqual(Termios.decode(Termios.encode(termios)), termios, "termios control characters stay raw bytes");
}

console.log("kernel-channel sys process test ok");
