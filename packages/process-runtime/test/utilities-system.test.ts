import assert from "node:assert/strict";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { WaitStatus } from "../../protocol/src/sys/index.ts";
import { SYSTEM_UTILITIES } from "../src/coreutils/system.ts";
import { ENV_PATH } from "../src/index.ts";
import { BIN, bootMachine, drain, procPids, shutdown, sleep, wait } from "./harness.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;
const DIR = "/tmp/utilities-system";
const ENV = { PATH: `/usr/bin:${BIN}`, HOME: "/home/user", TZ: "UTC" };
const encoder = new TextEncoder();

let checks = 0;
function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

type Run = { readonly pid: number; readonly stdout: string; readonly stderr: string; readonly status: WaitStatus };

const machine = await bootMachine();
const { shell } = machine;
const before = await machine.client.processes();
await shell.mkdirat(AT.AT_FDCWD, DIR, 0o755);

/** Runs `argv` with stdout and stderr on two pipes and waits for it. */
async function run(argv: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Run> {
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const [errRead, errWrite] = await shell.pipe2(O.O_CLOEXEC);
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, argv[0] === "env" ? ENV_PATH : `${BIN}/${argv[0] ?? ""}`, {
    argv,
    envp: Object.entries({ ...ENV, ...env }).map(([name, value]) => `${name}=${value}`),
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

const ok: WaitStatus = { kind: "exited", code: 0 };

/** Starts `sleep SECONDS` in the background, in its own process group when `group` is set. */
async function sleeper(seconds: string, group = false): Promise<number> {
  return shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/sleep`, {
    argv: ["sleep", seconds],
    envp: [],
    actions: [],
    ...(group ? { pgroup: 0 } : {})
  });
}

/** Waits until `ps` reports `pid` in state `state`. */
async function waitState(pid: number, state: string): Promise<void> {
  for (let waited = 0; ; waited += 20) {
    const { stdout } = await run(["ps", "-p", String(pid), "-o", "s="]);
    if (stdout.trim() === state) return;
    assert.ok(waited < 5_000, `pid ${pid} reaches state ${state}; last ${JSON.stringify(stdout)}`);
    await sleep(20);
  }
}

{
  for (const name of Object.keys(SYSTEM_UTILITIES).filter((name) => name !== "true" && name !== "false")) {
    const help = await run([name, "--help"]);
    assert.deepEqual(help.status, ok, `${name} --help exits 0`);
    assert.match(help.stdout, new RegExp(`^Usage: ${name} `), `${name} --help starts with its synopsis`);
  }
  const envHelp = await run(["env", "--help"]);
  assert.match(envHelp.stdout, /^Usage: env .*\n[\s\S]*--split-string=S/);
  check("every utility prints --help from its table, env included");
}

{
  const sleeping = await sleeper("30");
  await waitState(sleeping, "S");
  const listed = await run(["ps", "-e", "-o", "pid,ppid,pgid,sid,stat,tty,comm,args,cmd,time"]);
  assert.deepEqual(listed.status, ok);
  const [header, ...rows] = listed.stdout.trimEnd().split("\n");
  assert.match(header ?? "", /^\s+PID\s+PPID\s+PGID\s+SID STAT TT\s+COMMAND COMMAND\s+CMD\s+TIME$/);
  const row = rows.find((line) => line.trim().startsWith(`${sleeping} `));
  assert.ok(row !== undefined, `ps -e lists the sleeping process: ${listed.stdout}`);
  assert.match(
    row,
    new RegExp(
      `^\\s+${sleeping}\\s+${machine.shellPid}\\s+\\d+\\s+\\d+ S\\s+\\?\\s+sleep\\s+sleep 30\\s+sleep 30\\s+00:00:00$`
    )
  );
  assert.ok(
    rows.some((line) => /\sps\s+ps -e -o /.test(line)),
    "ps lists itself"
  );
  const one = await run(["ps", "-p", String(sleeping), "-o", "pid", "-o", "comm=Name of it"]);
  assert.equal(
    one.stdout,
    `    PID Name of it\n${String(sleeping).padStart(7)} sleep\n`,
    "a NAME=HEADER column renames the header"
  );
  const joined = await run(["ps", "-p", String(sleeping), "-o", "pid=,comm="]);
  assert.equal(
    joined.stdout,
    ` ,comm=\n${String(sleeping).padStart(7)}\n`,
    "a header runs to the end of its -o list, as procps reads it"
  );
  const bare = await run(["ps", "-p", String(sleeping), "-o", "pid=", "-o", "comm="]);
  assert.equal(bare.stdout, `${String(sleeping).padStart(7)} sleep\n`, "all-empty headers print no header line");
  const missing = await run(["ps", "-p", "99999"]);
  assert.deepEqual(missing.status, { kind: "exited", code: 1 }, "ps -p of no process exits 1");
  const own = await run(["ps"]);
  assert.match(own.stdout, /^\s+PID TTY\s+TIME CMD\n/);
  assert.match(own.stdout, /\n\s+\d+ \?\s+00:00:00 ps\n/, "the default selection holds ps itself");
  const full = await run(["ps", "-ef"]);
  assert.match(full.stdout, /^UID\s+PID\s+PPID\s+C STIME TTY\s+TIME CMD\n/);
  assert.match(
    full.stdout,
    new RegExp(`\\nuser\\s+${sleeping}\\s+${machine.shellPid}\\s+0 \\d\\d:\\d\\d \\?\\s+00:00:00 sleep 30\\n`)
  );
  const bsd = await run(["ps", "aux"]);
  assert.match(bsd.stdout, /^USER\s+PID %CPU %MEM\s+VSZ\s+RSS TTY\s+STAT START\s+TIME COMMAND\n/);
  assert.match(
    bsd.stdout,
    new RegExp(`\\nuser\\s+${sleeping}\\s+0\\.0\\s+0\\.0\\s+0\\s+0 \\?\\s+S\\s+\\d\\d:\\d\\d\\s+00:00:00 sleep 30\\n`)
  );
  const bad = await run(["ps", "-o", "nosuch"]);
  assert.deepEqual(bad.status, { kind: "exited", code: 1 });
  assert.equal(
    bad.stderr,
    "ps: unknown user-defined format specifier 'nosuch'\nTry 'ps --help' for more information.\n"
  );
  await shell.kill(sleeping, SIG.SIGKILL);
  await wait(machine, sleeping);
  check("ps reads /proc: -e, -p, -o with every field and NAME=HEADER, the default session view, -ef and aux");
}

{
  const target = await sleeper("30");
  assert.deepEqual((await run(["kill", "-0", String(target)])).status, ok, "kill -0 of a live process succeeds");
  const gone = await run(["kill", "-0", "99999"]);
  assert.deepEqual(gone.status, { kind: "exited", code: 1 });
  assert.equal(gone.stderr, "kill: (99999) - No such process\n");
  assert.deepEqual((await run(["kill", String(target)])).status, ok);
  assert.deepEqual(
    await wait(machine, target),
    { kind: "signaled", signal: SIG.SIGTERM, core: false },
    "kill sends TERM by default"
  );
  for (const [args, signal] of [
    [["-s", "INT"], SIG.SIGINT],
    [["-9"], SIG.SIGKILL],
    [["-KILL"], SIG.SIGKILL],
    [["-SIGUSR1"], SIG.SIGUSR1],
    [["-n", "1"], SIG.SIGHUP],
    [["--signal=quit"], SIG.SIGQUIT]
  ] as const) {
    const pid = await sleeper("30");
    await waitState(pid, "S");
    assert.deepEqual((await run(["kill", ...args, String(pid)])).status, ok, `kill ${args.join(" ")}`);
    const status = await wait(machine, pid);
    assert.equal(
      status.kind === "signaled" ? status.signal : -1,
      signal,
      `kill ${args.join(" ")} sends signal ${signal}`
    );
  }
  const leader = await sleeper("30", true);
  assert.deepEqual((await run(["kill", "--", `-${leader}`])).status, ok, "a negative pid names a process group");
  assert.deepEqual(await wait(machine, leader), { kind: "signaled", signal: SIG.SIGTERM, core: false });
  assert.match(
    (await run(["kill", "-l"])).stdout,
    /^HUP INT QUIT ILL TRAP ABRT BUS FPE KILL USR1 SEGV USR2 PIPE ALRM TERM STKFLT CHLD CONT STOP TSTP TTIN TTOU URG XCPU XFSZ VTALRM PROF WINCH POLL PWR SYS RTMIN RTMIN\+1 .* RTMAX-1 RTMAX\n$/
  );
  assert.equal((await run(["kill", "-l", "15"])).stdout, "TERM\n");
  assert.equal((await run(["kill", "-l", "SIGKILL"])).stdout, "9\n");
  assert.match((await run(["kill", "-L"])).stdout, /^ 1 HUP\s+2 INT\s+3 QUIT/);
  const unknown = await run(["kill", "-s", "NOPE", "1"]);
  assert.deepEqual(unknown.status, { kind: "exited", code: 1 });
  assert.equal(unknown.stderr, "kill: unknown signal name NOPE\n");
  const none = await run(["kill"]);
  assert.deepEqual(none.status, { kind: "exited", code: 1 }, "kill with no pid is a usage error");
  check("kill: default TERM, -s, -SIG, -NUM, -n, --signal=, a process group, -0, -l, -L, and errors");
}

{
  const started = performance.now();
  assert.deepEqual((await run(["sleep", "0.2"])).status, ok);
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 200 && elapsed < 2_000, `sleep 0.2 took ${elapsed.toFixed(0)} ms`);
  for (const [seconds, signal] of [
    ["30", SIG.SIGTERM],
    ["1h", SIG.SIGINT],
    ["inf", SIG.SIGTERM]
  ] as const) {
    const pid = await sleeper(seconds);
    await waitState(pid, "S");
    const sent = performance.now();
    await shell.kill(pid, signal);
    assert.deepEqual(
      await wait(machine, pid),
      { kind: "signaled", signal, core: false },
      `sleep ${seconds} ends by signal ${signal}`
    );
    assert.ok(performance.now() - sent < 2_000, "the signal ends the sleep at once");
  }
  check("sleep waits its time, and a signal ends it at once, even sleep inf");
}

{
  const info = await shell.openat(AT.AT_FDCWD, "/proc/cpuinfo", O.O_RDONLY | O.O_CLOEXEC, 0);
  const cpus = (await drain(machine, info)).split("\n").filter((line) => line.startsWith("processor")).length;
  await shell.close(info);
  assert.ok(cpus >= 1);
  assert.equal((await run(["nproc"])).stdout, `${cpus}\n`, "nproc counts the affinity mask, all CPUs here");
  assert.equal((await run(["nproc", "--all"])).stdout, `${cpus}\n`);
  assert.equal((await run(["nproc", "--ignore", String(cpus)])).stdout, "1\n");
  assert.equal((await run(["nproc"], { OMP_NUM_THREADS: "3" })).stdout, "3\n");
  assert.equal((await run(["nproc"], { OMP_NUM_THREADS: "8", OMP_THREAD_LIMIT: "2" })).stdout, "2\n");
  check(`nproc reports the ${cpus} CPUs of the affinity mask, --all, --ignore and the OpenMP variables`);
}

{
  assert.equal((await run(["uname", "-a"])).stdout, "Linux nuriteo 6.12.0-nuriteo #1 SMP NURITEO wasm32 GNU/Linux\n");
  assert.equal((await run(["uname", "-rvm"])).stdout, "6.12.0-nuriteo #1 SMP NURITEO wasm32\n");
  assert.equal((await run(["id"])).stdout, "uid=1000(user) gid=1000(user) groups=1000(user)\n");
  assert.equal((await run(["id", "-un"])).stdout, "user\n");
  assert.equal((await run(["id", "-Gn"])).stdout, "user\n");
  assert.equal((await run(["whoami"])).stdout, "user\n");
  assert.equal((await run(["hostname"])).stdout, "nuriteo\n");
  assert.equal((await run(["hostname", "-f"])).stdout, "nuriteo\n");
  assert.equal((await run(["which", "sleep"], { PATH: "/usr/bin" })).stdout, "/usr/bin/sleep\n");
  const now = Number((await run(["date", "+%s"])).stdout);
  assert.ok(Math.abs(now - Date.now() / 1000) < 5, `date +%s is the host's clock: ${now}`);
  for (const [text, offset] of [
    ["yesterday", -86_400],
    ["tomorrow", 86_400],
    ["2 days ago", -2 * 86_400],
    ["now", 0],
    ["+3 hours", 3 * 3600]
  ] as const) {
    const when = Number((await run(["date", "-d", text, "+%s"])).stdout);
    assert.ok(Math.abs(when - offset - Date.now() / 1000) < 5, `date -d '${text}' is ${offset}s from now: ${when}`);
  }
  check("the machine's facts: uname -a, id, whoami, hostname, which, and date against the host clock");
}

{
  const script = `${DIR}/split`;
  const fd = await shell.openat(AT.AT_FDCWD, script, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o755);
  await shell.write(fd, encoder.encode("#!/usr/bin/env -S args --flag 'two words' ${HOME}\n"));
  await shell.close(fd);
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, script, {
    argv: [script, "tail"],
    envp: [`PATH=${BIN}`, "HOME=/home/user"],
    actions: [{ kind: "dup2", from: outWrite, to: 1 }]
  });
  await shell.close(outWrite);
  const report = JSON.parse(await drain(machine, outRead)) as { pid: number; argv: string[] };
  await shell.close(outRead);
  assert.deepEqual(await wait(machine, pid), ok);
  assert.deepEqual(report.argv, ["args", "--flag", "two words", "/home/user", script, "tail"]);
  assert.equal(report.pid, pid, "env -S runs the registered program in its own process");
  check("a #!/usr/bin/env -S shebang passes several arguments");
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

console.log(`system utilities test ok (${checks} scenarios)`);
await shutdown(machine);
