/**
 * A Rust program built for `wasm32-wali-linux-musl`, run in the kernel and compared with the
 * same source built for this machine: output and how it ended. Needs `pnpm build:wali-rust`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireRustProbe } from "../../../tests/fixtures/wali-rust/build.ts";
import { bootMachine, drain, shutdown, spawn, wait } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const { wasm, native } = requireRustProbe();
const PROBE = "/home/user/rust-probe.wasm";
const ENV = { GREETING: "hi there", HOME: "/home/user" };
/** `SELF` among the arguments stands for the program's own path, the kernel's or the host's. */
const SELF = "SELF";

type Case = { readonly args: readonly string[]; readonly input?: string; readonly label: string };
const CASES: readonly Case[] = [
  { args: ["args", "one", "two words", "한글"], label: "std::env::args" },
  { args: ["env", "GREETING", "MISSING"], label: "std::env::var" },
  { args: ["upper"], input: "piped in\nto stdin\n", label: "stdin to end of file" },
  { args: ["files"], label: "std::fs: directories, write, rename, metadata, read_dir, an error kind" },
  { args: ["collections"], label: "BTreeMap, a sort of 200000 numbers, float formatting" },
  { args: ["threads"], label: "std::thread with a Mutex and a channel" },
  { args: ["spawn", SELF], label: "std::process::Command: output, piped stdin and stdout, status, env" },
  { args: ["exit", "9"], label: "exit code" },
  { args: ["panic"], label: "a panic aborts" },
  { args: ["nonsense"], label: "usage, exit 2" }
];

const machine = await bootMachine();
const { shell } = machine;
const hostHome = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-wali-rust-"));
try {
  const fd = await shell.openat(AT.AT_FDCWD, PROBE, O.O_WRONLY | O.O_CREAT | O.O_CLOEXEC, 0o755);
  for (let rest: Uint8Array = fs.readFileSync(wasm); rest.byteLength > 0;) {
    rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
  }
  await shell.close(fd);
  await shell.chdir("/workspace");

  for (const { args, input, label } of CASES) {
    const child = await spawn(machine, ["rust-probe", ...args.map((arg) => (arg === SELF ? PROBE : arg))], {
      path: PROBE,
      env: Object.entries(ENV).map(([name, value]) => `${name}=${value}`),
      stdin: input !== undefined
    });
    if (child.stdin !== undefined) {
      await shell.write(child.stdin, encoder.encode(input ?? ""));
      await shell.close(child.stdin);
    }
    const output = await drain(machine, child.stdoutFd);
    const status = await wait(machine, child.pid);
    const host = spawnSync(
      native,
      args.map((arg) => (arg === SELF ? native : arg)),
      { cwd: hostHome, env: ENV, input: input ?? "", encoding: "utf8" }
    );
    // A panic's message names the thread by an id that is the process's own.
    const plain = (text: string): string => text.replace(/thread 'main' \(\d+\)/u, "thread 'main'");
    assert.equal(plain(output), plain(host.stdout + host.stderr), `rust-probe ${args.join(" ")}`);
    const expected =
      host.signal === null
        ? { kind: "exited", code: host.status }
        : { kind: "signaled", signal: os.constants.signals[host.signal], core: false };
    assert.deepEqual(status, expected, `rust-probe ${args.join(" ")}: how it ended`);
    console.log(`  ok ${label} (${host.signal ?? `exit ${host.status}`})`);
  }
} finally {
  fs.rmSync(hostHome, { recursive: true });
  await shutdown(machine);
}
console.log(`Rust program for WALI matches the host build (${CASES.length} cases)`);
