import assert from "node:assert/strict";

import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { WaitStatus } from "../../protocol/src/sys/index.ts";
import { ENV_PATH } from "../src/index.ts";
import { BIN, bootMachine, drain, Lines, procPids, shutdown, sleep, wait } from "./harness.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;
const KERNEL_DIR = "/tmp/sh-test";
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
async function runKernel(
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {}
): Promise<Run & { readonly pid: number }> {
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
      const stat = new TextDecoder().decode(
        (await shell.nuriteo_readfile(AT.AT_FDCWD, `/proc/${pid}/stat`, 0, 4096)).buf
      );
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

{
  assert.deepEqual(await kernelSh(`echo -n a; echo -n "b c"; echo`), {
    stdout: "ab c\n",
    stderr: "",
    status: { kind: "exited", code: 0 }
  });
  check("echo -n");
}

{
  const run = await runKernel(["sh", "-c", "echo $$"]);
  assert.equal(run.stdout, `${run.pid}\n`);
  check("$$ is the shell's pid");
}

{
  const missing = await kernelSh("nosuchcommand arg");
  assert.deepEqual(missing, {
    stdout: "",
    stderr: "sh: 1: nosuchcommand: not found\n",
    status: { kind: "exited", code: 127 }
  });
  await writeFile(`${KERNEL_DIR}/plain`, "data\n", 0o644);
  const denied = await kernelSh("$D/plain; echo $?");
  assert.equal(denied.stdout, "126\n");
  assert.equal(denied.stderr, `sh: 1: ${KERNEL_DIR}/plain: Permission denied\n`);
  const cd = await kernelSh("cd $D/none; echo $?");
  assert.equal(cd.stdout, "2\n");
  assert.equal(cd.stderr, `sh: 1: cd: can't cd to ${KERNEL_DIR}/none\n`);
  check("not found is 127 with `sh: 1: name: not found`, no execute permission 126, a failed cd 2");
}

{
  const [stdinRead, stdinWrite] = await shell.pipe2(O.O_CLOEXEC);
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const actions = [
    { kind: "dup2", from: stdinRead, to: 0 },
    { kind: "dup2", from: outWrite, to: 1 }
  ] as const;
  const envp = [`PATH=${BIN}`];
  const outer = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/sh`, {
    argv: ["sh", "-c", "block; echo status $?"],
    envp,
    actions: [...actions]
  });
  const last = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/sh`, {
    argv: ["sh", "-c", "block"],
    envp,
    actions: [...actions]
  });
  await shell.close(stdinRead);
  await shell.close(outWrite);
  const lines = new Lines(machine.reader, outRead);
  assert.equal(await lines.next(), "ready");
  assert.equal(await lines.next(), "ready");
  await shell.kill(await childOf(outer), SIG.SIGTERM);
  assert.equal(await lines.next(), `status ${128 + SIG.SIGTERM}`, "$? of a command killed by SIGTERM");
  assert.deepEqual(await wait(machine, outer), { kind: "exited", code: 0 });
  await shell.kill(await childOf(last), SIG.SIGTERM);
  assert.deepEqual(
    await wait(machine, last),
    { kind: "exited", code: 128 + SIG.SIGTERM },
    "the shell exits 128+15 when its last command was killed, as dash does"
  );
  await shell.close(stdinWrite);
  await shell.close(outRead);
  check("a command killed by SIGTERM reports 128+15 in $? and as the shell's exit status");
}

{
  await writeFile(`${KERNEL_DIR}/direct`, `#!${BIN}/sh\necho direct "$0" "$1" $#\n`, 0o755);
  await writeFile(`${KERNEL_DIR}/viaenv`, '#!/usr/bin/env sh\n# a comment line\necho viaenv "$0" "$1" $#\n', 0o755);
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
  assert.equal(
    (await runKernel(["env", "-i", "X=1", "Y=2"])).stdout,
    "X=1\nY=2\n",
    "no command prints the environment"
  );
  assert.deepEqual(await runKernel(["env", "nosuch"]).then(({ stderr, status }) => ({ stderr, status })), {
    stderr: "env: 'nosuch': No such file or directory\n",
    status: { kind: "exited", code: 127 }
  });
  check(
    "env execs a registered program in its own process, with -i and NAME=VALUE; prints the environment; 127 when not found"
  );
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
  assert.deepEqual(
    await wait(machine, pid),
    { kind: "signaled", signal: SIG.SIGTERM, core: false },
    "env ends by the signal that ended its child"
  );
  await shell.close(stdinWrite);
  await shell.close(outRead);
  check("env spawns a command the registry lacks and re-raises the signal that killed it");
}

{
  // 200 commands of every kind the shell runs differently: externals, builtins, in-process
  // utilities, pipelines, subshells, substitutions, here-documents, background jobs.
  const body = Array.from({ length: 20 }, (_, round) =>
    [
      `echo round ${round} > $D/leak`,
      "cat $D/leak | cat | cat > /dev/null",
      "x=$(echo sub; cat $D/leak)",
      "( cd / && pwd > /dev/null )",
      "{ echo grouped; } 2>&1 > /dev/null",
      "basename /a/b/c > /dev/null",
      "cat <<EOF > /dev/null\nhere $x\nEOF",
      "sleep 0 & wait $!",
      "f() { echo fn | cat; }; f > /dev/null",
      "for i in 1 2; do : $((i+1)); done"
    ].join("\n")
  ).join("\n");
  const script = `before=$(ls /proc/$$/fd)\n${body}\nafter=$(ls /proc/$$/fd)\n[ "$before" = "$after" ] && echo fds-same || echo "fds before: $before after: $after"`;
  assert.equal(
    script.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("here") && line !== "EOF").length >= 200,
    true,
    "at least 200 commands"
  );
  const run = await kernelSh(script);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, "fds-same\n", "the shell's descriptors after the script are the ones it had before");
  check("a 200-command script leaves the shell's descriptor set as it found it");
}

{
  assert.deepEqual(
    await procPids(machine),
    [1, machine.shellPid],
    "no process besides the harness shell is left in /proc"
  );
  for (let waited = 0; (await machine.client.processes()).runners > before.runners; waited += 20) {
    assert.ok(waited < 5_000, "every worker's exit event arrives");
    await sleep(20);
  }
  const after = await machine.client.processes();
  assert.equal(after.runners, before.runners, "no runner left");
  assert.deepEqual(after, before, "no process or channel left on the host");
  check("no process, runner, or channel left behind");
}

console.log(`sh end-to-end test ok (${checks} scenarios)`);
await shutdown(machine);
