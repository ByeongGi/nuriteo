// The interactive shell on a kernel PTY, driven through the master as a terminal emulator would:
// line editing, history, completion, ^C, ^Z with fg and bg, a three-process job, a member stopped
// from outside, stty tostop and background reads, a resize, and the hangup when the terminal
// closes, at the prompt and while a command runs.
import assert from "node:assert/strict";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { Winsize } from "../../protocol/src/sys/index.ts";
import type { AsyncSys } from "../../protocol/src/sys/index.ts";
import { SH_PATH } from "../src/index.ts";
import { bootMachine, hostProcess, Lines, procPids, shutdown, sleep, wait } from "./harness.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const DIR = "/tmp/interactive";

let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};

async function readText(sys: AsyncSys, file: string): Promise<string> {
  try {
    return new TextDecoder().decode((await sys.nuriteo_readfile(AT.AT_FDCWD, file, 0, 65_536)).buf);
  } catch {
    return "";
  }
}

async function writeFile(sys: AsyncSys, file: string, text: string): Promise<void> {
  const fd = await sys.openat(AT.AT_FDCWD, file, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
  await sys.write(fd, encoder.encode(text));
  await sys.close(fd);
}

/** Children of `parent`, from each process's stat line. */
async function childrenOf(sys: AsyncSys, machinePids: () => Promise<number[]>, parent: number): Promise<number[]> {
  const children: number[] = [];
  for (const pid of await machinePids()) {
    try {
      const stat = new TextDecoder().decode(
        (await sys.nuriteo_readfile(AT.AT_FDCWD, `/proc/${pid}/stat`, 0, 4096)).buf
      );
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === parent) children.push(pid);
    } catch {
      // Gone between listing and reading.
    }
  }
  return children;
}

const machine = await bootMachine();
try {
  await machine.shell.mkdirat(AT.AT_FDCWD, DIR, 0o755);
  await writeFile(machine.shell, `${DIR}/uniquely-named.txt`, "completed file\n");
  const pidsBefore = await procPids(machine);

  const terminal = await hostProcess(machine.client);
  const { sys } = terminal;
  const master = await sys.openat(AT.AT_FDCWD, "/dev/ptmx", O.O_RDWR | O.O_NOCTTY | O.O_CLOEXEC, 0);
  await sys.ioctl(master, "TIOCSPTLCK", new Uint8Array(4));
  const slave = `/dev/pts/${new DataView((await sys.ioctl(master, "TIOCGPTN")).buffer).getInt32(0, true)}`;
  await sys.ioctl(master, "TIOCSWINSZ", Winsize.encode({ ws_row: 24, ws_col: 80, ws_xpixel: 0, ws_ypixel: 0 }));
  const screen = new Lines(terminal.reader, master);
  const type = (text: string): Promise<number> => sys.write(master, encoder.encode(text));
  const prompt = "READY> ";
  /** Reads screen output, prompt by prompt, until `expected` appears and a prompt follows it. */
  const expectOutput = async (expected: RegExp, ms = 10_000): Promise<string> => {
    let seen = "";
    const deadline = Date.now() + ms;
    for (;;) {
      try {
        seen += await screen.until(prompt, Math.max(100, deadline - Date.now()));
      } catch (error) {
        throw new Error(`${expected} never appeared; the screen showed ${JSON.stringify(seen)}`, { cause: error });
      }
      if (expected.test(seen)) return seen;
      assert.ok(Date.now() < deadline, `${expected} in ${JSON.stringify(seen)}`);
    }
  };

  const shellPid = await sys.nuriteo_spawn(AT.AT_FDCWD, SH_PATH, {
    argv: ["sh", "-i"],
    envp: [`PATH=/usr/bin:/bin`, `HOME=${DIR}`, `PS1=${prompt}`, "HISTFILE=/dev/null"],
    setsid: true,
    actions: [
      { kind: "open", fd: 0, path: slave, flags: O.O_RDWR, mode: 0 },
      { kind: "dup2", from: 0, to: 1 },
      { kind: "dup2", from: 0, to: 2 },
      { kind: "chdir", path: DIR }
    ]
  });
  await screen.until(prompt, 15_000);

  await type("echo hello\r");
  await expectOutput(/hello\r\n/);
  check("a prompt from PS1, a command typed and run on the terminal");

  await type("echo abc\x1b[D\x1b[DX\x05Z\x01\x1b[C\x1b[C\x1b[C\x1b[C\x1b[CQ\r");
  await expectOutput(/\r\nQaXbcZ\r\n/);
  check("cursor keys, ^A and ^E edit the line before Enter");

  await type("echo one two three\x17\x17four\r");
  await expectOutput(/\r\none four\r\n/);
  check("^W deletes the word before the cursor");

  await type("\x1b[A\r");
  await expectOutput(/\r\none four\r\n/);
  await type("\x10\x10\r");
  await expectOutput(/\r\nQaXbcZ\r\n/);
  check("up arrow and ^P recall earlier lines from history");

  await type("cat unique\t\r");
  await expectOutput(/completed file/);
  await type("ech\t'via completion'\r");
  await expectOutput(/\r\nvia completion\r\n/);
  check("Tab completes a file name and a command name");

  await writeFile(
    machine.shell,
    `${DIR}/package.json`,
    JSON.stringify({ scripts: { dev: "vite", "build:web": "vite build", "build:server": "tsc" } })
  );
  await type("npm run d\t\x01echo \r");
  await expectOutput(/\r\nnpm run dev\r\n/);
  await type("pnpm bu\t\t");
  await screen.until("build:server  build:web");
  await type("\x15echo listed\r");
  await expectOutput(/\r\nlisted\r\n/);
  await type("mkdir -p sub/inner; echo made\r");
  await expectOutput(/\r\nmade\r\n/);
  await type("cd su\t\r");
  await type("pwd\r");
  await expectOutput(/\/sub\r\n/);
  await type("cd ..; echo back\r");
  await expectOutput(/\r\nback\r\n/);
  check(
    "Tab completes package scripts after npm run and pnpm, lists them on a second Tab, and ends directories with /"
  );

  await type("\x12listed\r");
  await expectOutput(/\r\nlisted\r\n/);
  await type("history 2\r");
  await expectOutput(/\s\d+  echo listed\r\n\s+\d+  history 2\r\n/);
  // Typed, recalled with ^R, and this line itself: a pipeline's subshell sees the history too.
  await type("history | grep -c 'echo listed'\r");
  await expectOutput(/\r\n3\r\n/);
  await type("history -c\r");
  await screen.until(prompt);
  await type("history\r");
  await expectOutput(/\r\n    1  history\r\n/);
  check("^R finds an earlier line and Enter runs it; history lists numbered lines and -c forgets them");

  await type("cat <<-EOF | tr a-z A-Z\r\x16\tfirst $(echo sub) `echo tick`\rEOF\r");
  await expectOutput(/\r\nFIRST SUB TICK\r\n/);
  await type("cat <<'EOF'\rkept $HOME\rEOF\r");
  await expectOutput(/\r\nkept \$HOME\r\n/);
  await type("echo one > out.txt; echo two >> out.txt; wc -l < out.txt; ls missing-file > err.txt 2>&1; cat err.txt\r");
  await expectOutput(/\r\n2\r\n.*missing-file/);
  check("heredocs (tab-stripped, quoted delimiter), command substitution, >>, < and 2>&1 on the terminal");

  await type("partial line\x03");
  await screen.until(prompt);
  await type("echo $?\r");
  await expectOutput(/\r\n130\r\n/);
  check("^C at the prompt abandons the line and sets $? to 130");

  await type("sleep 30\r");
  await sleep(300);
  await type("\x03");
  await screen.until(prompt, 5_000);
  await type("echo status $?\r");
  await expectOutput(/status 130/);
  check("^C ends a foreground job: SIGINT reaches its process group, the shell survives");

  // As `npm run dev` runs `sh -c "next dev"`: the program in the inner shell catches SIGINT and
  // writes once it has cleaned up. dash, Linux's sh, waits for its child and only then dies of the
  // SIGINT, so bash prints "LATE" before the prompt and `outer went on` never runs.
  await type(
    `sh -c "sh -c 'trap \\"sleep 0.3; echo LATE; exit 0\\" INT; echo child ready; while :; do sleep 1; done'; echo outer went on"\r`
  );
  await screen.until("child ready\r\n", 10_000);
  await type("\x03");
  const afterInterrupt = await screen.until(prompt, 5_000);
  assert.match(
    afterInterrupt,
    /LATE\r\n/,
    `the job's last output comes before the prompt: ${JSON.stringify(afterInterrupt)}`
  );
  assert.doesNotMatch(afterInterrupt, /outer went on/);
  await type("echo status $?\r");
  await expectOutput(/status 130/);
  check("^C to sh -c waits for its child to finish before the shell dies of SIGINT and prompts, as dash does");

  // bash ends the ^C line only when SIGINT killed the job: a job that caught it and exited 130
  // leaves the prompt right after the terminal's ^C echo, and a plain `exit 130` prints nothing.
  await type(`sh -c 'trap "exit 130" INT; echo caught ready; while :; do sleep 1; done'\r`);
  await screen.until("caught ready\r\n", 10_000);
  await type("\x03");
  assert.equal(await screen.until(prompt, 5_000), `^C${prompt}`);
  await type(`sh -c "exit 130"; echo "status $?"\r`);
  assert.match(await expectOutput(/status 130/), /\r\nstatus 130\r\n/);
  check("a job that caught ^C and exited 130 gets no extra newline, as in bash");

  // What bash prints when a signal kills the foreground job (no "(core dumped)": this kernel writes no core).
  await type(
    `sh -c 'kill -KILL $$'; sh -c 'kill -SEGV $$'; sh -c 'kill -TERM $$' | cat; sh -c 'exit 143'; echo "status $?"\r`
  );
  const deaths = await expectOutput(/status 143/);
  assert.match(deaths, /\r\nKilled\r\nSegmentation fault\r\nstatus 143\r\n/);
  await type("sleep 30 &\r");
  await screen.until(prompt);
  await type("kill -9 %1; sleep 0.2\r");
  await expectOutput(/\[1\]\+\s+Killed\s+sleep 30/);
  await type(`sh -c "exit 3" &\r`);
  await screen.until(prompt);
  await type("sleep 0.2\r");
  await expectOutput(/\[1\]\+\s+Exit 3\s+sh -c/);
  check("a job killed by a signal is reported with the signal's name, a failed one with Exit N");

  await type("cat\r");
  await sleep(300);
  await type("\x1a");
  await expectOutput(/\[1\]\+\s+Stopped\s+cat/);
  await type("jobs\r");
  await expectOutput(/\[1\]\+\s+Stopped\s+cat/);
  await type("fg\r");
  await screen.until("\r\ncat\r\n");
  await type("resumed input\r");
  await screen.until("resumed input\r\nresumed input");
  await type("\x04");
  await screen.until(prompt);
  check("^Z stops a foreground job, jobs lists it, fg gives it the terminal again and it reads input");

  await type("cat | cat | cat\r");
  await sleep(500);
  await type("\x1a");
  await expectOutput(/Stopped\s+cat \| cat \| cat/);
  await type("bg\r");
  await screen.until(prompt);
  await type("fg %1\r");
  await screen.until("\r\ncat | cat | cat\r\n");
  await type("through three\r");
  await screen.until("through three\r\nthrough three");
  await type("\x04");
  await screen.until(prompt);
  check("a three-process pipeline stops as one job on ^Z, continues with bg and fg, and passes input through");

  await type("sleep 1 | sleep 60 | sleep 1\r");
  let middle: number | undefined;
  for (let waited = 0; middle === undefined; waited += 50) {
    assert.ok(waited < 5_000, "the pipeline's processes appear");
    const kids = await childrenOf(sys, () => procPids(machine), shellPid);
    if (kids.length === 3) middle = kids.sort((a, b) => a - b)[1];
    else await sleep(50);
  }
  await sys.kill(middle, SIG.SIGSTOP);
  await expectOutput(/Stopped\s+sleep 1 \| sleep 60 \| sleep 1/);
  await type("kill -9 %1; jobs\r");
  await screen.until(prompt);
  check("a pipeline with one member stopped from outside reports Stopped once the others ended");

  /** Runs `command` at the prompt until its output matches `expected`: for a state another process reaches on its own. */
  const poll = async (command: string, expected: RegExp, ms = 10_000): Promise<string> => {
    const deadline = Date.now() + ms;
    for (;;) {
      await type(`${command}\r`);
      // The editor redraws the prompt after "\r" as it echoes; the next prompt comes after "\r\n".
      const seen = await screen.until(`\r\n${prompt}`, 5_000);
      if (expected.test(seen)) return seen;
      assert.ok(Date.now() < deadline, `${expected} in ${JSON.stringify(seen)}`);
      await sleep(100);
    }
  };
  // Compared with bash 5.2 in a pty (script(1) in Debian bookworm): with tostop a background
  // write stops the job with SIGTTOU, a background read stops it with SIGTTIN, and without
  // tostop the write goes through.
  await type("stty tostop\r");
  await screen.until(prompt);
  await type("sh -c 'echo bg-out; echo bg-done >/dev/null' &\r");
  await screen.until(prompt);
  assert.doesNotMatch(await poll("jobs", /Stopped/), /bg-out/);
  await type("cat &\r");
  await screen.until(prompt);
  await poll("jobs", /Stopped\s+cat/);
  await type("kill -9 %1 %2; stty -tostop; sleep 0.2\r");
  await expectOutput(/Killed\s+cat/);
  await type("sh -c 'echo bg-free' &\r");
  await expectOutput(/bg-free/);
  await type("sleep 0.2\r");
  await expectOutput(/Done\s+sh -c/);
  check(
    "stty tostop stops a background writer with SIGTTOU, a background reader stops with SIGTTIN, -tostop lets the write through"
  );

  await sys.ioctl(master, "TIOCSWINSZ", Winsize.encode({ ws_row: 30, ws_col: 100, ws_xpixel: 0, ws_ypixel: 0 }));
  await sleep(200);
  await type("echo $COLUMNS x $LINES\r");
  await expectOutput(/100 x 30/);
  check("SIGWINCH updates COLUMNS and LINES");

  await type("trap 'echo shell-exit >/tmp/interactive/exit-trap' EXIT\r");
  await screen.until(prompt);
  await type("sleep 60 &\r");
  let background: number | undefined;
  for (let waited = 0; background === undefined; waited += 50) {
    assert.ok(waited < 5_000, "the background job runs");
    background = (await childrenOf(sys, () => procPids(machine), shellPid))[0];
    if (background === undefined) await sleep(50);
  }
  // The job is there before the shell has read the next prompt. Until then it still runs a command,
  // and a hangup leaves the job alone: bash 5.2 does too, for 40 of 100 terminals closed at once.
  await expectOutput(/\[\d+\] \d+/);
  await sys.close(master);
  assert.deepEqual(
    await wait(terminal, shellPid),
    { kind: "signaled", signal: SIG.SIGHUP, core: false },
    "the shell dies of SIGHUP, as bash does"
  );
  for (let waited = 0; (await procPids(machine)).includes(background); waited += 50) {
    assert.ok(waited < 5_000, "the background job got SIGHUP and ended");
    await sleep(50);
  }
  assert.equal(await readText(machine.shell, `${DIR}/exit-trap`), "shell-exit\n");
  check("closing the terminal at the prompt hangs up the shell, which hangs up its jobs and runs its EXIT trap");

  // A hangup while a command runs, as bash 5.2 takes it: the running background job is left
  // alone, a stopped job gets SIGTERM, the EXIT trap runs, and once the shell is gone the kernel
  // hangs up the group that was in the foreground.
  {
    const second = await sys.openat(AT.AT_FDCWD, "/dev/ptmx", O.O_RDWR | O.O_NOCTTY | O.O_CLOEXEC, 0);
    await sys.ioctl(second, "TIOCSPTLCK", new Uint8Array(4));
    const secondSlave = `/dev/pts/${new DataView((await sys.ioctl(second, "TIOCGPTN")).buffer).getInt32(0, true)}`;
    const secondScreen = new Lines(terminal.reader, second);
    const run = async (line: string, marker = `\r\n${prompt}`): Promise<void> => {
      await sys.write(second, encoder.encode(`${line}\r`));
      await secondScreen.until(marker, 10_000);
    };
    const log = `${DIR}/hangup-log`;
    const pid = await sys.nuriteo_spawn(AT.AT_FDCWD, SH_PATH, {
      argv: ["sh", "-i"],
      envp: [`PATH=/usr/bin:/bin`, `HOME=${DIR}`, `PS1=${prompt}`, "HISTFILE=/dev/null"],
      setsid: true,
      actions: [
        { kind: "open", fd: 0, path: secondSlave, flags: O.O_RDWR, mode: 0 },
        { kind: "dup2", from: 0, to: 1 },
        { kind: "dup2", from: 0, to: 2 },
        { kind: "chdir", path: DIR }
      ]
    });
    await secondScreen.until(prompt, 15_000);
    await run(`trap 'echo shell-exit >>${log}' EXIT`);
    await run(`sh -c 'trap "echo stopped-hup >>${log}" HUP; read x </dev/tty; echo stopped-read >>${log}' &`);
    await run(`sh -c 'trap "echo bg-hup >>${log}; exit 1" HUP; echo $$ >${DIR}/bg-pid; while :; do sleep 0.1; done' &`);
    for (
      let waited = 0;
      !/Stopped/.test(
        await (async () => {
          await sys.write(second, encoder.encode("jobs\r"));
          return secondScreen.until(`\r\n${prompt}`, 5_000);
        })()
      );
      waited += 100
    ) {
      assert.ok(waited < 10_000, "the reader stops on SIGTTIN");
      await sleep(100);
    }
    await run(
      `sh -c 'trap "echo fg-hup >>${log}; exit 1" HUP; echo fg-started; while :; do sleep 0.1; done'`,
      "fg-started\r\n"
    );
    await sys.close(second);
    assert.deepEqual(await wait(terminal, pid), { kind: "signaled", signal: SIG.SIGHUP, core: false });
    let text = "";
    for (let waited = 0; !text.includes("fg-hup"); waited += 50) {
      assert.ok(waited < 5_000, `the foreground job got SIGHUP once the shell left: ${JSON.stringify(text)}`);
      await sleep(50);
      text = await readText(machine.shell, log);
    }
    await sleep(300);
    text = await readText(machine.shell, log);
    assert.deepEqual(
      text.split("\n").filter(Boolean).sort(),
      ["fg-hup", "shell-exit"],
      "neither the running nor the stopped background job saw SIGHUP"
    );
    const backgroundPid = Number((await readText(machine.shell, `${DIR}/bg-pid`)).trim());
    assert.ok((await procPids(machine)).includes(backgroundPid), "the running background job keeps running");
    await machine.shell.kill(-backgroundPid, SIG.SIGKILL);
    check(
      "a hangup while a command runs: EXIT trap, SIGHUP to the foreground job after the shell, background jobs not hung up"
    );
  }

  await machine.client.release(terminal.pid);
  for (let waited = 0; (await procPids(machine)).join() !== pidsBefore.join(); waited += 50) {
    assert.ok(waited < 5_000, `no process is left: ${(await procPids(machine)).join(" ")}`);
    await sleep(50);
  }
  check("no process or zombie is left behind");
} finally {
  await shutdown(machine);
}
console.log(`interactive shell test ok (${checks} checks)`);
