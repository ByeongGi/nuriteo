/**
 * ripgrep built for WASI preview 1, run in the kernel and compared with the same version built for
 * this machine on the same tree: output and exit code. Needs `pnpm build:wasi-ripgrep`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireRipgrep, RIPGREP_VERSION } from "../../../tests/fixtures/wasi-ripgrep/build.ts";
import { bootMachine, drain, shutdown, spawn, wait } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const { wasm, native } = requireRipgrep();
/** The tree in the kernel, and outside it for the host's ripgrep; the program itself lives elsewhere. */
const TREE = "/workspace";
const PROGRAM = "/home/user/rg.wasm";
const FILES: Readonly<Record<string, string>> = {
  "a.txt": "hello kernel\nnothing here\nKernel again\n",
  "src/b.rs": "fn kernel() {}\n// no match\n",
  "src/deep/c.md": "the kernel is one\nkernel kernel\n",
  "src/한글.txt": "커널 kernel\n",
  ".hidden": "kernel in a hidden file\n"
};
/** Arguments; `TREE` in one stands for the tree's absolute path on either side. */
const CASES: readonly (readonly string[])[] = [
  ["-n", "kernel", "--sort", "path"],
  ["-i", "-c", "kernel", "--sort", "path", "."],
  ["-n", "kernel", `${TREE}/src`, "--sort", "path"],
  ["--files", "--sort", "path"],
  ["--hidden", "-l", "kernel", "--sort", "path"],
  ["-o", "-w", "커널", "src"],
  ["--json", "fn kernel", "src/b.rs"],
  ["-n", "kernel", "missing-directory"],
  ["no-match-anywhere"]
];

const machine = await bootMachine();
const { shell } = machine;
const hostTree = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-rg-tree-"));

async function put(file: string, bytes: Uint8Array, mode = 0o644): Promise<void> {
  const fd = await shell.openat(AT.AT_FDCWD, file, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, mode);
  for (let rest = bytes; rest.byteLength > 0;) rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
  await shell.close(fd);
}

try {
  await shell.chdir(TREE);
  for (const dir of ["src", "src/deep"]) {
    await shell.mkdirat(AT.AT_FDCWD, dir, 0o755);
    fs.mkdirSync(path.join(hostTree, dir));
  }
  for (const [name, text] of Object.entries(FILES)) {
    await put(name, encoder.encode(text));
    fs.writeFileSync(path.join(hostTree, name), text);
  }
  await put(PROGRAM, new Uint8Array(fs.readFileSync(wasm)), 0o755);

  for (const args of CASES) {
    const child = await spawn(machine, ["rg", ...args], { path: PROGRAM });
    const output = await drain(machine, child.stdoutFd);
    const status = await wait(machine, child.pid);
    // stdin is /dev/null on both sides, so ripgrep searches the directory, not stdin.
    const host = spawnSync(
      native,
      args.map((arg) => arg.replace(TREE, hostTree)),
      { cwd: hostTree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: {} }
    );
    const expected = (host.stdout + host.stderr).replaceAll(hostTree, TREE);
    // The two builds word a missing path's OS error differently, and --json reports elapsed times.
    const normalize = (text: string): string =>
      text
        .replace(/(: )(?:No such file or directory|.*os error \d+\)?)[^\n]*/gu, "$1ENOENT")
        .replace(/"(nanos|secs)":\d+/gu, '"$1":0')
        .replace(/"human":"[^"]*"/gu, '"human":""');
    assert.equal(normalize(output), normalize(expected), `rg ${args.join(" ")}`);
    assert.deepEqual(status, { kind: "exited", code: host.status }, `rg ${args.join(" ")} exit code`);
    console.log(`  ok rg ${args.join(" ")} (exit ${host.status})`);
  }
} finally {
  fs.rmSync(hostTree, { recursive: true });
  await shutdown(machine);
}
console.log(`ripgrep ${RIPGREP_VERSION} for WASI matches the host build (${CASES.length} cases)`);
