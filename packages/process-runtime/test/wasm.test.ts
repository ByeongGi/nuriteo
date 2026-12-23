import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { bootMachine, drain, shutdown, spawn, wait } from "./harness.ts";
import type { Spawned, SpawnOptions } from "./harness.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SOURCE = fileURLToPath(new URL("../../../tests/fixtures/wasi-probe/probe.rs", import.meta.url));
const OUT = fileURLToPath(new URL("../../../target/wasi-fixtures/", import.meta.url));
const WASM = `${OUT}probe.wasm`;
const NATIVE = `${OUT}probe`;
/** Where the tests put the probe in the kernel, and the directory they run it in. */
const HOME = "/workspace";
const PROBE = `${HOME}/probe.wasm`;

/** Builds the probe for WASI and for this machine, unless both are newer than the source. */
function buildProbe(): void {
  fs.mkdirSync(OUT, { recursive: true });
  const changed = fs.statSync(SOURCE).mtimeMs;
  for (const [out, target] of [
    [WASM, ["--target", "wasm32-wasip1"]],
    [NATIVE, []]
  ] as const) {
    if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= changed) continue;
    const built = spawnSync("rustc", ["--edition", "2024", "-O", ...target, SOURCE, "-o", out], { encoding: "utf8" });
    if (built.status !== 0) {
      throw new Error(
        `rustc could not build ${out}; the WASI build needs \`rustup target add wasm32-wasip1\`\n${built.stderr}`
      );
    }
  }
}

let checks = 0;
function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

buildProbe();
const machine = await bootMachine();
const { shell } = machine;

async function install(path: string, bytes: Uint8Array): Promise<void> {
  const fd = await shell.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o755);
  for (let rest = bytes; rest.byteLength > 0;) rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
  await shell.close(fd);
}

async function readText(path: string): Promise<string> {
  return decoder.decode((await shell.nuriteo_readfile(AT.AT_FDCWD, path, 0, 65_536)).buf);
}

/** Runs the probe in the kernel with stdout and stderr on one pipe. */
function probe(args: readonly string[], options: SpawnOptions = {}): Promise<Spawned> {
  return spawn(machine, ["probe", ...args], { ...options, path: PROBE });
}

/** The same run on this machine: stdout then stderr, and the exit code. */
function native(args: readonly string[], env: Record<string, string> = {}, input = ""): [string, number | null] {
  const ran = spawnSync(NATIVE, [...args], { encoding: "utf8", env, input, cwd: OUT });
  return [ran.stdout + ran.stderr, ran.status];
}

await install(PROBE, new Uint8Array(fs.readFileSync(WASM)));
await shell.chdir(HOME);

{
  const args = ["args", "one", "two words", "한글"];
  const child = await probe(args);
  const [expected, code] = native(args);
  assert.equal(await drain(machine, child.stdoutFd), expected);
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code });
  check("a wasm image starts, gets its argv, and exits 0");
}

{
  const args = ["env", "GREETING", "MISSING"];
  const child = await probe(args, { env: ["GREETING=hi"] });
  assert.equal(await drain(machine, child.stdoutFd), native(args, { GREETING: "hi" })[0]);
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 0 });
  check("it reads its environment");
}

{
  const child = await probe(["upper"], { stdin: true });
  assert.ok(child.stdin !== undefined);
  await shell.write(child.stdin, encoder.encode("piped in\n"));
  await shell.close(child.stdin);
  assert.equal(await drain(machine, child.stdoutFd), native(["upper"], {}, "piped in\n")[0]);
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 0 });
  check("it reads stdin from a pipe to EOF");
}

{
  const writer = await probe(["write", "note.txt", "relative"]);
  assert.equal(await drain(machine, writer.stdoutFd), "");
  assert.deepEqual(await wait(machine, writer.pid), { kind: "exited", code: 0 });
  assert.equal(await readText(`${HOME}/note.txt`), "relative", "a relative path opens in the working directory");

  const absolute = await probe(["write", "/tmp/note.txt", "absolute"]);
  assert.deepEqual(await wait(machine, absolute.pid), { kind: "exited", code: 0 });
  assert.equal(await readText("/tmp/note.txt"), "absolute", "an absolute path opens from /");

  const reader = await probe(["cat", "note.txt", "/tmp/note.txt", `${HOME}/note.txt`]);
  assert.equal(await drain(machine, reader.stdoutFd), "relativeabsoluterelative");
  assert.deepEqual(await wait(machine, reader.pid), { kind: "exited", code: 0 });
  check("relative paths resolve in the working directory and absolute paths from /");
}

{
  const child = await probe(["ls", "."]);
  assert.equal(await drain(machine, child.stdoutFd), "note.txt\nprobe.wasm\n");
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 0 });
  check("it lists a directory");
}

{
  const args = ["cat", "missing.txt"];
  const child = await probe(args);
  const [expected, code] = native(args);
  assert.equal(await drain(machine, child.stdoutFd), expected);
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code });
  check("a missing file is ENOENT, as on this machine");
}

{
  const child = await probe(["exit", "42"]);
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 42 });
  check("proc_exit sets the exit code");
}

{
  const child = await probe(["panic"]);
  assert.match(await drain(machine, child.stdoutFd), /probe panicked[^]*unreachable/);
  assert.deepEqual(await wait(machine, child.pid), { kind: "signaled", signal: SIG.SIGABRT, core: false });
  check("a trap ends the process as abort does, with the trap on stderr");
}

{
  const child = await probe(["spin"]);
  assert.equal(await child.stdout.next(), "spinning");
  await shell.kill(child.pid, SIG.SIGINT);
  assert.deepEqual(await wait(machine, child.pid), { kind: "signaled", signal: SIG.SIGINT, core: false });
  check("SIGINT ends a wasm program that makes no system call");
}

{
  // The empty module: valid, but no memory and no _start.
  await install(`${HOME}/empty.wasm`, Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0));
  const empty = await spawn(machine, ["empty"], { path: `${HOME}/empty.wasm` });
  assert.match(await drain(machine, empty.stdoutFd), /^empty: exports no memory\n$/);
  assert.deepEqual(await wait(machine, empty.pid), { kind: "exited", code: 126 });

  await install(`${HOME}/broken.wasm`, Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0xff, 0xff));
  const broken = await spawn(machine, ["broken"], { path: `${HOME}/broken.wasm` });
  assert.match(await drain(machine, broken.stdoutFd), /^broken: not a valid WebAssembly module: /);
  assert.deepEqual(await wait(machine, broken.pid), { kind: "exited", code: 126 });
  check("a module that is not a WASI command exits 126 with the reason");
}

console.log(`wasm runner test ok (${checks} scenarios)`);
await shutdown(machine);
