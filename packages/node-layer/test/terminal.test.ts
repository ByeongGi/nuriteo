// Node on a kernel PTY: isTTY and window size, raw mode through an inherited terminal, SIGWINCH
// resize events, readline, and ^C to a foreground Node job with and without a handler. Host Node
// cannot be driven through a terminal from here, so expectations come from Node's documented behavior.
import assert from "node:assert/strict";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { Termios, Winsize } from "../../protocol/src/sys/index.ts";
import type { AsyncSys, SpawnAction } from "../../protocol/src/sys/index.ts";
import { NODE_PATH } from "../../process-runtime/src/index.ts";
import { bootMachine, hostProcess, Lines, procPids, shutdown, wait } from "../../process-runtime/test/harness.ts";
import { DEFAULT_ENV, nativeModule, RUNNER_ENTRY } from "./harness.ts";
import { PROGRAM_PATHS } from "./programs.ts";

const { at: AT, open: O, signal: SIG, termios: T } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const DIR = "/workspace/terminal";
const ALL_SIGNALS = (1n << 64n) - 1n;

const SCRIPTS: Readonly<Record<string, string>> = {
  "parent.js": `
const { spawn } = require('child_process');
spawn(process.execPath, ['child.js'], { stdio: 'inherit' }).on('exit', (code, signal) => console.log('child exit ' + code + ' ' + signal));
`,
  "child.js": `
const tty = require('tty');
console.log('isTTY ' + process.stdin.isTTY + ' ' + process.stdout.isTTY + ' ' + tty.isatty(2) + ' ' + process.stdout.columns + 'x' + process.stdout.rows);
process.stdout.on('resize', () => console.log('resize ' + process.stdout.columns + 'x' + process.stdout.rows));
process.stdin.setRawMode(true);
process.stdin.on('data', (d) => {
  console.log('bytes ' + [...d].join(',') + ' raw ' + process.stdin.isRaw);
  if (d[0] === 113) { process.stdin.setRawMode(false); process.stdin.pause(); }
});
console.log('raw ready');
`,
  "readline.js": `
const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
rl.question('name? ', (answer) => { console.log('hello ' + answer); rl.close(); });
`,
  "handler.js":
    "process.on('SIGINT', () => { console.log('caught SIGINT'); process.exit(0); }); console.log('waiting'); setInterval(() => {}, 1000);",
  "default.js": "console.log('waiting'); setInterval(() => {}, 1000);",
  "tree.js": `
const { spawn } = require('child_process');
process.on('SIGINT', () => console.log('parent caught SIGINT'));
spawn(process.execPath, ['-e', 'console.log("child waiting"); setInterval(() => {}, 1000)'], { stdio: 'inherit' })
  .on('exit', (code, signal) => { console.log('child ended by ' + signal); process.exit(0); });
`
};

async function writeFile(sys: AsyncSys, file: string, text: string): Promise<void> {
  const fd = await sys.openat(AT.AT_FDCWD, file, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
  await sys.write(fd, encoder.encode(text));
  await sys.close(fd);
}

const machine = await bootMachine(RUNNER_ENTRY, PROGRAM_PATHS, { native: nativeModule });
let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};

try {
  await machine.shell.mkdirat(AT.AT_FDCWD, DIR, 0o755);
  for (const [name, text] of Object.entries(SCRIPTS)) await writeFile(machine.shell, `${DIR}/${name}`, text);
  const pidsBefore = await procPids(machine);

  // A terminal session as a login shell would hold it: the session leader owns the controlling terminal.
  const terminal = await hostProcess(machine.client);
  const { sys } = terminal;
  await sys.setsid();
  // As a job-control shell does: tcsetpgrp from a background group would otherwise raise SIGTTOU (EIO in an orphaned group).
  await sys.rt_sigaction(SIG.SIGTTOU, { sa_handler: 1n, sa_flags: 0n, sa_restorer: 0n, sa_mask: 0n }, 8);
  const master = await sys.openat(AT.AT_FDCWD, "/dev/ptmx", O.O_RDWR | O.O_NOCTTY | O.O_CLOEXEC, 0);
  await sys.ioctl(master, "TIOCSPTLCK", new Uint8Array(4));
  const slave = `/dev/pts/${new DataView((await sys.ioctl(master, "TIOCGPTN")).buffer).getInt32(0, true)}`;
  const ctty = await sys.openat(AT.AT_FDCWD, slave, O.O_RDWR | O.O_CLOEXEC, 0);
  await sys.ioctl(ctty, "TIOCSCTTY", 0);
  await sys.ioctl(master, "TIOCSWINSZ", Winsize.encode({ ws_row: 24, ws_col: 80, ws_xpixel: 0, ws_ypixel: 0 }));
  const screen = new Lines(terminal.reader, master);
  const type = (text: string): Promise<number> => sys.write(master, encoder.encode(text));
  const onTerminal: SpawnAction[] = [
    { kind: "open", fd: 0, path: slave, flags: O.O_RDWR, mode: 0 },
    { kind: "dup2", from: 0, to: 1 },
    { kind: "dup2", from: 0, to: 2 },
    { kind: "chdir", path: DIR }
  ];
  const envp = Object.entries(DEFAULT_ENV).map(([key, value]) => `${key}=${value}`);
  /** Runs `node <args>` as a foreground job: its own process group, made the terminal's foreground group. */
  const job = async (args: readonly string[]): Promise<number> => {
    const pid = await sys.nuriteo_spawn(AT.AT_FDCWD, NODE_PATH, {
      argv: ["node", ...args],
      envp,
      pgroup: 0,
      sigdefault: ALL_SIGNALS,
      actions: onTerminal
    });
    const group = new Uint8Array(4);
    new DataView(group.buffer).setInt32(0, pid, true);
    await sys.ioctl(ctty, "TIOCSPGRP", group);
    return pid;
  };
  const lflag = async (): Promise<number> => Termios.decode(await sys.ioctl(ctty, "TCGETS")).c_lflag;

  {
    const pid = await job(["parent.js"]);
    assert.equal(
      await screen.next(10_000),
      "isTTY true true true 80x24",
      "the child sees the inherited terminal and its size"
    );
    assert.equal(await screen.next(), "raw ready");
    await type("a");
    assert.equal(await screen.next(), "bytes 97 raw true", "raw mode: a byte arrives at once and is not echoed");
    check("a Node child inherits the PTY as stdio: isTTY, columns and rows from TIOCGWINSZ, setRawMode");
    await sys.ioctl(master, "TIOCSWINSZ", Winsize.encode({ ws_row: 40, ws_col: 100, ws_xpixel: 0, ws_ypixel: 0 }));
    assert.equal(await screen.next(), "resize 100x40", "SIGWINCH refreshed the size and emitted resize");
    check("a resize on the master reaches process.stdout as a resize event");
    await type("q");
    assert.equal(await screen.next(), "bytes 113 raw true");
    assert.equal(await screen.next(), "child exit 0 null");
    assert.deepEqual(await wait(terminal, pid), { kind: "exited", code: 0 });
    const restored = await lflag();
    assert.ok(
      (restored & T.ICANON) !== 0 && (restored & T.ECHO) !== 0,
      "setRawMode(false) restored canonical mode and echo"
    );
    check("leaving raw mode restores the terminal, and both processes exit 0");
  }

  {
    const pid = await job([
      "-e",
      "process.stdin.setRawMode(true); console.log('raw then exit'); setTimeout(() => process.exit(0), 50)"
    ]);
    assert.equal(await screen.next(10_000), "raw then exit");
    assert.deepEqual(await wait(terminal, pid), { kind: "exited", code: 0 });
    const restored = await lflag();
    assert.ok((restored & T.ICANON) !== 0 && (restored & T.ECHO) !== 0, "exit restored the mode Node changed");
    check("a Node process that exits in raw mode gives the terminal back in its original mode");
  }

  {
    const pid = await job(["readline.js"]);
    await screen.until("name? ", 10_000);
    await type("bob\r");
    const answer = await screen.until("hello bob");
    assert.ok(answer.includes("bob"), `readline echoed the line: ${JSON.stringify(answer)}`);
    assert.deepEqual(await wait(terminal, pid), { kind: "exited", code: 0 });
    check("readline.question on a PTY echoes the typed line and reads it on Enter");
  }

  {
    const pid = await job(["handler.js"]);
    await screen.until("waiting\r\n", 10_000);
    await type("\x03");
    await screen.until("caught SIGINT");
    assert.deepEqual(await wait(terminal, pid), { kind: "exited", code: 0 });
    check("^C reaches a foreground Node job's SIGINT handler through the PTY");
  }

  {
    const pid = await job(["default.js"]);
    await screen.until("waiting\r\n", 10_000);
    await type("\x03");
    assert.deepEqual(await wait(terminal, pid), { kind: "signaled", signal: SIG.SIGINT, core: false });
    check("^C kills a foreground Node job without a handler by SIGINT");
  }

  {
    const pid = await job(["tree.js"]);
    await screen.until("child waiting", 10_000);
    await type("\x03");
    await screen.until("parent caught SIGINT");
    await screen.until("child ended by SIGINT");
    assert.deepEqual(await wait(terminal, pid), { kind: "exited", code: 0 });
    check(
      "^C reaches the whole foreground group: the child dies by SIGINT, the parent's handler runs and it reaps the child"
    );
  }

  {
    // Once read its program from the terminal, showing nothing.
    const pid = await job(["-v"]);
    await screen.until(`${process.version}\r\n`, 10_000);
    assert.deepEqual(await wait(terminal, pid), { kind: "exited", code: 0 });
    check("node -v on a terminal prints the version and exits");
  }

  {
    const pid = await job([]);
    await screen.until("Welcome to Node.js", 10_000);
    await screen.until("> ");
    await type("const six = 6\r");
    await screen.until("undefined");
    await type("six * 7\r");
    await screen.until("42");
    await type(".exit\r");
    assert.deepEqual(await wait(terminal, pid), { kind: "exited", code: 0 });
    check(
      "node with no arguments on a terminal is the REPL: it evaluates lines, keeps their bindings, and .exit ends it"
    );
  }

  await machine.client.release(terminal.pid);
  assert.deepEqual(await procPids(machine), pidsBefore, "no Node process or zombie is left in /proc");
  check("no process or zombie is left behind");
} finally {
  await shutdown(machine);
}
console.log(`node terminal test ok (${checks} checks)`);
