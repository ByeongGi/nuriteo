import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { WaitStatus } from "../../protocol/src/sys/index.ts";
import { ENV_PATH } from "../src/index.ts";
import { BIN, bootMachine, drain, Lines, procPids, shutdown, sleep, wait } from "./harness.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;
const ENOENT = 2;
const KERNEL_DIR = "/tmp/sh-test";
const HOST_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-sh-test-")));
const HOME = "/home/user";
const encoder = new TextEncoder();

let checks = 0;
function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

type Run = { readonly stdout: string; readonly stderr: string; readonly status: WaitStatus };

const machine = await bootMachine();
const { shell } = machine;
const before = await machine.client.processes();
await shell.mkdirat(AT.AT_FDCWD, KERNEL_DIR, 0o755);

/** Runs `argv` from BIN with stdout and stderr on two pipes, and waits for it. */
async function runKernel(argv: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Run & { readonly pid: number }> {
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const [errRead, errWrite] = await shell.pipe2(O.O_CLOEXEC);
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, argv[0] === "env" ? ENV_PATH : `${BIN}/${argv[0] ?? ""}`, {
    argv,
    envp: Object.entries({ PATH: BIN, HOME, D: KERNEL_DIR, ...env }).map(([name, value]) => `${name}=${value}`),
    actions: [
      { kind: "dup2", from: outWrite, to: 1 },
      { kind: "dup2", from: errWrite, to: 2 }
    ]
  });
  await shell.close(outWrite);
  await shell.close(errWrite);
  const stdout = await drain(machine, outRead);
  const stderr = await drain(machine, errRead);
  await shell.close(outRead);
  await shell.close(errRead);
  return { pid, stdout, stderr, status: await wait(machine, pid) };
}

async function kernelSh(command: string, args: readonly string[] = []): Promise<Run> {
  const { stdout, stderr, status } = await runKernel(["sh", "-c", command, ...args]);
  return { stdout, stderr, status };
}

function hostSh(command: string, args: readonly string[] = []): Run {
  const result = spawnSync("/bin/sh", ["-c", command, ...args], { argv0: "sh", env: { PATH: "/bin:/usr/bin", HOME, D: HOST_DIR }, encoding: "utf8", cwd: HOST_DIR });
  const local = (text: string): string => text.replaceAll(HOST_DIR, KERNEL_DIR);
  const status: WaitStatus = result.signal === null ? { kind: "exited", code: result.status ?? -1 } : { kind: "signaled", signal: os.constants.signals[result.signal], core: false };
  return { stdout: local(result.stdout), stderr: local(result.stderr), status };
}

async function exists(file: string): Promise<boolean> {
  try {
    await shell.newfstatat(AT.AT_FDCWD, file, 0);
    return true;
  } catch (error) {
    if (error instanceof SyscallError && error.errno === ENOENT) return false;
    throw error;
  }
}

async function writeFile(file: string, text: string, mode: number): Promise<void> {
  const fd = await shell.openat(AT.AT_FDCWD, file, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, mode);
  await shell.write(fd, encoder.encode(text));
  await shell.close(fd);
}

/** Children of `parent` in /proc, read from each process's stat. */
async function childrenOf(parent: number): Promise<number[]> {
  const children: number[] = [];
  for (const pid of await procPids(machine)) {
    try {
      const stat = new TextDecoder().decode((await shell.nuriteo_readfile(AT.AT_FDCWD, `/proc/${pid}/stat`, 0, 4096)).buf);
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === parent) children.push(pid);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
  }
  return children;
}

async function childOf(parent: number): Promise<number> {
  for (let waited = 0; ; waited += 20) {
    const [child] = await childrenOf(parent);
    if (child !== undefined) return child;
    assert.ok(waited < 5_000, `a child of ${parent} appears`);
    await sleep(20);
  }
}

/** Same command, same arguments: the kernel's shell must print and exit as the host's /bin/sh does. */
type Case = { readonly command: string; readonly args?: readonly string[]; readonly stderr?: boolean };

const SAME_AS_HOST: Record<string, readonly Case[]> = {
  "simple commands and builtins": [
    { command: "echo a b   c" },
    { command: "" },
    { command: ": ignored; true; echo $?; false; echo $?" },
    { command: "echo a > $D/args b; cat < $D/args" },
    { command: "echo first\necho second" }
  ],
  "&& || ; and their precedence": [
    { command: "true && echo yes" },
    { command: "false && echo no; echo $?" },
    { command: "false || echo fallback" },
    { command: "true || echo no; echo $?" },
    { command: "false && echo a || echo b" },
    { command: "true || echo a && echo b" },
    { command: "false; echo after" },
    { command: "echo a; false || echo c && echo d" },
    { command: "false || false && echo never; echo $?" },
    { command: "true &&\n echo continued" }
  ],
  "pipelines and $?": [
    { command: "echo hi | cat" },
    { command: "echo hi | cat | cat | cat" },
    { command: "false | true; echo $?" },
    { command: "true | false; echo $?" },
    { command: "cat < $D/missing 2>/dev/null | cat; echo $?" },
    { command: "echo x | exit 3; echo $?" },
    { command: "cd $D; cd / | true; pwd" },
    { command: "A=1 | true; echo =$A=" },
    { command: "echo piped | cat > $D/piped; cat < $D/piped" }
  ],
  quoting: [
    { command: `echo 'single $HOME "x"'` },
    { command: `echo "double $HOME 'x'"` },
    { command: `echo "a\\"b" "c\\$d" "e\\\`f"` },
    { command: "echo a\\ b\\;c" },
    { command: `echo "" x ''` },
    { command: `echo "a"'b'c"d"` },
    { command: `echo "#notcomment" a#b # comment` },
    { command: "# only a comment" },
    { command: "echo a\\\nb" },
    { command: `echo "$"x $ "a $ b"` }
  ],
  "expansion and field splitting": [
    { command: `A="a   b"; echo $A; echo "$A"` },
    { command: `A=" lead trail "; echo =$A=; echo ="$A"=` },
    { command: `A="x	y"; echo $A` },
    { command: "echo =$UNSET= =${UNSET}x= =\"$UNSET\"=" },
    { command: "echo ${HOME}x $HOME/x ~ ~/y" },
    { command: "A=~/z; echo $A" },
    { command: `A=""; echo =$A= ="$A"= =$A$A=` },
    { command: "echo $0 $1 $2 $#", args: ["name", "one", "two words"] },
    { command: "echo $0 $#" },
    { command: `sh -c 'echo $#: "$1"' x "$@"`, args: ["name", "a b", "c"] },
    { command: `sh -c 'echo $#' x $@`, args: ["name", "a b", "c"] },
    { command: `sh -c 'echo $#' x "$@"`, args: ["name"] },
    { command: `sh -c 'echo $# "$1" "$2"' x "<$@>"`, args: ["name", "a", "b"] },
    { command: "A=1 B=$A; echo $A$B" },
    { command: `IFS=; A="a   b"; echo $A` }
  ],
  redirections: [
    { command: "echo one > $D/f; echo two >> $D/f; cat < $D/f" },
    { command: "echo trunc > $D/f; cat 0< $D/f" },
    { command: "cat 4< $D/f 0<&4" },
    { command: "echo three 3> $D/h >&3; cat < $D/h" },
    { command: "echo err 1>&2", stderr: true },
    { command: "echo err >&2; echo out", stderr: true },
    { command: "sh -c 'echo e >&2' 2>&1 > $D/o | cat; echo '['; cat < $D/o; echo ']'" },
    { command: "sh -c 'echo e >&2' > $D/o 2>&1 | cat; echo '['; cat < $D/o; echo ']'" },
    { command: "> $D/empty; cat < $D/empty; echo $?" },
    { command: "cat < $D/missing; echo $?" }
  ],
  "assignments and export": [
    { command: "A=1 sh -c 'echo $A'; echo =$A=" },
    { command: "A=1; sh -c 'echo =$A='; export A; sh -c 'echo $A'" },
    { command: "export B=2; sh -c 'echo $B'" },
    { command: "A=1 true; echo =$A=" },
    { command: "HOME=/elsewhere; echo ~" },
    { command: "unset HOME; echo =$HOME=" },
    { command: "export C='x y'; sh -c 'echo \"$C\"'" },
    { command: "V='a b'; export W=$V; sh -c 'echo \"$W\"'" }
  ],
  "cd, pwd, exit": [
    { command: "cd $D && pwd" },
    { command: "cd $D; cd /; pwd" },
    { command: "exit 3" },
    { command: "echo a; exit 4; echo b" },
    { command: "false; exit" },
    { command: "true && exit 5 || echo no" },
    { command: "exit 300" }
  ],
  "command not found": [{ command: "nosuchcommand; echo $?" }]
};

for (const [group, cases] of Object.entries(SAME_AS_HOST)) {
  for (const { command, args, stderr } of cases) {
    const kernel = await kernelSh(command, args);
    const host = hostSh(command, args);
    const label = JSON.stringify({ command, args });
    assert.equal(kernel.stdout, host.stdout, `stdout of ${label}`);
    assert.deepEqual(kernel.status, host.status, `status of ${label}`);
    if (stderr === true) assert.equal(kernel.stderr, host.stderr, `stderr of ${label}`);
  }
  check(`same as host /bin/sh: ${group} (${cases.length} commands)`);
}

{
  assert.deepEqual(await kernelSh(`echo -n a; echo -n "b c"; echo`), { stdout: "ab c\n", stderr: "", status: { kind: "exited", code: 0 } });
  assert.equal((await kernelSh(`echo "a\\\\b" 'c\\d' e\\\\f "g\\h"`)).stdout, "a\\b c\\d e\\f g\\h\n", "echo prints backslashes as they are");
  check("echo -n, and echo prints backslashes literally (host /bin/sh is bash with xpg_echo, so this is kernel-only)");
}

{
  const run = await runKernel(["sh", "-c", "echo $$"]);
  assert.equal(run.stdout, `${run.pid}\n`);
  check("$$ is the shell's pid");
}

{
  const missing = await kernelSh("nosuchcommand arg");
  assert.deepEqual(missing, { stdout: "", stderr: "sh: nosuchcommand: not found\n", status: { kind: "exited", code: 127 } });
  await writeFile(`${KERNEL_DIR}/plain`, "data\n", 0o644);
  const denied = await kernelSh("$D/plain; echo $?");
  assert.equal(denied.stdout, "126\n");
  assert.equal(denied.stderr, `sh: ${KERNEL_DIR}/plain: Permission denied\n`);
  const cd = await kernelSh("cd $D/none; echo $?");
  assert.equal(cd.stdout, "2\n");
  assert.equal(cd.stderr, `sh: cd: can't cd to ${KERNEL_DIR}/none: No such file or directory\n`);
  check("not found is 127 with `sh: name: not found`, no execute permission 126, a failed cd 2");
}

{
  const [stdinRead, stdinWrite] = await shell.pipe2(O.O_CLOEXEC);
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const actions = [
    { kind: "dup2", from: stdinRead, to: 0 },
    { kind: "dup2", from: outWrite, to: 1 }
  ] as const;
  const envp = [`PATH=${BIN}`];
  const outer = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/sh`, { argv: ["sh", "-c", "block; echo status $?"], envp, actions: [...actions] });
  const last = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/sh`, { argv: ["sh", "-c", "block"], envp, actions: [...actions] });
  await shell.close(stdinRead);
  await shell.close(outWrite);
  const lines = new Lines(machine.reader, outRead);
  assert.equal(await lines.next(), "ready");
  assert.equal(await lines.next(), "ready");
  await shell.kill(await childOf(outer), SIG.SIGTERM);
  assert.equal(await lines.next(), `status ${128 + SIG.SIGTERM}`, "$? of a command killed by SIGTERM");
  assert.deepEqual(await wait(machine, outer), { kind: "exited", code: 0 });
  await shell.kill(await childOf(last), SIG.SIGTERM);
  assert.deepEqual(await wait(machine, last), { kind: "exited", code: 128 + SIG.SIGTERM }, "the shell exits 128+15 when its last command was killed, as dash does");
  await shell.close(stdinWrite);
  await shell.close(outRead);
  check("a command killed by SIGTERM reports 128+15 in $? and as the shell's exit status");
}

{
  await writeFile(`${KERNEL_DIR}/direct`, `#!${BIN}/sh\necho direct "$0" "$1" $#\n`, 0o755);
  await writeFile(`${KERNEL_DIR}/viaenv`, "#!/usr/bin/env sh\n# a comment line\necho viaenv \"$0\" \"$1\" $#\n", 0o755);
  const run = await kernelSh("$D/direct one && $D/viaenv two");
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, `direct ${KERNEL_DIR}/direct one 1\nviaenv ${KERNEL_DIR}/viaenv two 1\n`);
  check("a #!/bin/sh script, and a #!/usr/bin/env sh script");
}

{
  const exec = await runKernel(["env", "A=1", "args", "x"]);
  const report = JSON.parse(exec.stdout);
  assert.equal(report.pid, exec.pid, "env ran args in its own process");
  assert.deepEqual(report.argv, ["args", "x"]);
  assert.equal(report.env.A, "1");
  assert.deepEqual(exec.status, { kind: "exited", code: 0 });
  const clean = JSON.parse((await runKernel(["env", "-i", "B=2", `PATH=${BIN}`, "args"])).stdout);
  assert.deepEqual(clean.env, { B: "2", PATH: BIN }, "-i clears the environment and the new PATH finds the command");
  assert.equal((await runKernel(["env", "-i", "X=1", "Y=2"])).stdout, "X=1\nY=2\n", "no command prints the environment");
  assert.deepEqual(await runKernel(["env", "nosuch"]).then(({ stderr, status }) => ({ stderr, status })), {
    stderr: "env: 'nosuch': No such file or directory\n",
    status: { kind: "exited", code: 127 }
  });
  check("env execs a registered program in its own process, with -i and NAME=VALUE; prints the environment; 127 when not found");
}

{
  await writeFile(`${KERNEL_DIR}/blocker`, `#!${BIN}/block\n`, 0o755);
  const [stdinRead, stdinWrite] = await shell.pipe2(O.O_CLOEXEC);
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, ENV_PATH, {
    argv: ["env", `${KERNEL_DIR}/blocker`],
    envp: [`PATH=${BIN}`],
    actions: [
      { kind: "dup2", from: stdinRead, to: 0 },
      { kind: "dup2", from: outWrite, to: 1 }
    ]
  });
  await shell.close(stdinRead);
  await shell.close(outWrite);
  assert.equal(await new Lines(machine.reader, outRead).next(), "ready");
  const child = await childOf(pid);
  assert.notEqual(child, pid, "a script the registry does not have runs in a child");
  await shell.kill(child, SIG.SIGTERM);
  assert.deepEqual(await wait(machine, pid), { kind: "signaled", signal: SIG.SIGTERM, core: false }, "env ends by the signal that ended its child");
  await shell.close(stdinWrite);
  await shell.close(outRead);
  check("env spawns a command the registry lacks and re-raises the signal that killed it");
}

const UNSUPPORTED: readonly (readonly [string, string])[] = [
  ["echo $(true)", "command substitution $("],
  ["echo `true`", "command substitution `"],
  ['echo "`true`"', "command substitution `"],
  ["echo $((1+1))", "arithmetic expansion $(("],
  ["echo ${A:-x}", "parameter expansion ${A:-x}"],
  ["echo ${#A}", "parameter expansion ${#A}"],
  ["echo $*", "special parameter $*"],
  ["echo $!", "special parameter $!"],
  ["echo *", "pattern *"],
  ["echo a?", "pattern ?"],
  ["echo [ab]", "pattern ["],
  ["true &", "background &"],
  ["(true)", "grouping ("],
  ["{ true; }", "reserved word {"],
  ["if true; then echo; fi", "reserved word if"],
  ["for a in b; do echo; done", "reserved word for"],
  ["while false; do :; done", "reserved word while"],
  ["until true; do :; done", "reserved word until"],
  ["case a in a) echo;; esac", "grouping )"],
  ["f() { :; }", "grouping ("],
  ["cat <<EOF\nx\nEOF", "here-document <<"],
  ["! true", "reserved word !"],
  ["echo hi &> $D/x", "redirection &>"],
  ["echo hi >| $D/x", "redirection >|"],
  ["cat <> $D/x", "redirection <>"],
  ["echo hi >&$D/x", ">&<word> (only >& to a descriptor number)"],
  ["echo hi 2>&-", ">&- (only >& to a descriptor number)"],
  ["echo ~root", "tilde prefix ~root"]
];

{
  for (const [construct, what] of UNSUPPORTED) {
    const side = `${KERNEL_DIR}/side`;
    const command = `echo ran > $D/side; ${construct}`;
    const run = await kernelSh(command);
    assert.deepEqual(run, { stdout: "", stderr: `sh: unsupported syntax: ${what} in ${command}\n`, status: { kind: "exited", code: 2 } }, construct);
    assert.equal(await exists(side), false, `nothing ran for ${JSON.stringify(construct)}`);
  }
  check(`${UNSUPPORTED.length} unsupported constructs fail with status 2 and the typed message, and run nothing`);
}

{
  for (const [command, what] of [
    ["echo 'open", "unterminated '"],
    ['echo "open', 'unterminated "'],
    ["&& echo", "unexpected &&"],
    ["echo |", "unexpected end of command"],
    ["echo a ;; echo b", "case terminator ;;"],
    ["; echo", "unexpected ;"],
    ["echo >", "> without a target"]
  ] as const) {
    const run = await kernelSh(command);
    assert.equal(run.status.kind === "exited" && run.status.code, 2, command);
    assert.match(run.stderr, new RegExp(`^sh: (syntax error|unsupported syntax): ${what.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} in `), command);
  }
  check("malformed commands fail with status 2 before running");
}

{
  assert.deepEqual(await procPids(machine), [1, machine.shellPid], "no process besides the harness shell is left in /proc");
  for (let waited = 0; (await machine.client.processes()).runners > before.runners; waited += 20) {
    assert.ok(waited < 5_000, "every worker's exit event arrives");
    await sleep(20);
  }
  const after = await machine.client.processes();
  assert.equal(after.runners, before.runners, "no runner left");
  assert.deepEqual(after, before, "no process or channel left on the host");
  check("no process, runner, or channel left behind");
}

fs.rmSync(HOST_DIR, { recursive: true, force: true });
console.log(`sh end-to-end test ok (${checks} scenarios)`);
await shutdown(machine);
