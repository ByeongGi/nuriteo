/**
 * git, built for the kernel, against the git of this machine: the same commands in a fresh
 * repository on each side, and every output and exit status compared. Dates and identities are
 * fixed, so the object ids must be the same ones. Needs `pnpm build:wali-git` and a host `git`.
 *
 * The steps that send a pack between two processes (`push`, `pull`, `fetch`, a `file://` clone)
 * run git's helpers in threads.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireGit } from "../../../tests/fixtures/wali-git/build.ts";
import { bootMachine, drain, shutdown, spawn, wait } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const BIN = "/home/user/bin";
const WORK = "/workspace/git-test";

/** A line for the shell (`sh: true`) or git's arguments; both run in the repository. */
type Step = { readonly sh: string } | { readonly git: readonly string[] };
const sh = (text: string): Step => ({ sh: text });
const git = (...args: string[]): Step => ({ git: args });

const STEPS: readonly Step[] = [
  git("init", "-q", "-b", "main"),
  sh("printf 'one\\ntwo\\nthree\\n' > a.txt; mkdir d; echo nested > d/b.txt"),
  git("add", "."),
  git("status", "--short"),
  git("commit", "-q", "-m", "first"),
  git("log", "--format=%H %s"),
  git("cat-file", "-p", "HEAD^{tree}"),
  sh("printf 'one\\ntwo\\nthree\\nfour\\n' > a.txt"),
  git("diff", "--stat"),
  git("diff"),
  git("commit", "-q", "-am", "second"),
  git("checkout", "-q", "-b", "feature", "HEAD~1"),
  sh("echo feature > f.txt"),
  git("add", "f.txt"),
  git("commit", "-q", "-m", "feature"),
  git("checkout", "-q", "main"),
  git("merge", "-q", "--no-edit", "feature"),
  git("log", "--graph", "--format=%H %s"),
  git("tag", "-a", "v1", "-m", "tagged"),
  git("show-ref"),
  git("ls-files", "-s"),
  git("blame", "-s", "a.txt"),
  git("grep", "-n", "t"),
  git("rev-parse", "HEAD", "HEAD^1", "HEAD^2", "v1"),
  // A change in one file on each side of a rebase.
  git("checkout", "-q", "-b", "topic", "HEAD~1"),
  sh("echo topic > t.txt"),
  git("add", "t.txt"),
  git("commit", "-q", "-m", "topic"),
  git("rebase", "-q", "main"),
  git("log", "--format=%H %s", "-3"),
  // A conflict, reported and resolved.
  git("checkout", "-q", "-b", "clash", "main"),
  sh("printf 'ONE\\ntwo\\nthree\\nfour\\n' > a.txt"),
  git("commit", "-q", "-am", "upper"),
  git("checkout", "-q", "main"),
  sh("printf 'uno\\ntwo\\nthree\\nfour\\n' > a.txt"),
  git("commit", "-q", "-am", "spanish"),
  git("merge", "-q", "clash"),
  git("status", "--short"),
  sh("cat a.txt"),
  git("checkout", "-q", "--ours", "a.txt"),
  git("commit", "-q", "-am", "resolved"),
  git("log", "--format=%H %s", "-1"),
  // A local clone asks upload-pack for the refs and copies the object files; no pack is sent.
  git("clone", "-q", ".", "../copy"),
  git("-C", "../copy", "log", "--format=%H %s", "-2"),
  git("-C", "../copy", "branch", "-a"),
  // The pack protocol: upload-pack and receive-pack on the other end of a pipe, with a
  // sideband thread on this end.
  sh('git clone -q "file://$PWD" ../wire'),
  git("-C", "../wire", "log", "--format=%H %s", "-2"),
  git("clone", "-q", "--bare", ".", "../bare.git"),
  sh("echo pushed > p.txt"),
  git("add", "p.txt"),
  git("commit", "-q", "-m", "pushed"),
  git("push", "-q", "../bare.git", "main"),
  git("-C", "../bare.git", "log", "--format=%H %s", "-1", "main"),
  git("-C", "../wire", "pull", "-q"),
  git("-C", "../wire", "log", "--format=%H %s", "-1"),
  git("-C", "../copy", "fetch", "-q"),
  git("-C", "../copy", "rev-parse", "origin/main"),
  git("gc", "-q"),
  git("fsck"),
  git("log", "--all", "--format=%H", "--topo-order")
];

const ENV = {
  GIT_AUTHOR_NAME: "Probe",
  GIT_AUTHOR_EMAIL: "probe@example.com",
  GIT_COMMITTER_NAME: "Probe",
  GIT_COMMITTER_EMAIL: "probe@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_PAGER: "cat",
  TZ: "UTC"
};

const built = requireGit();
const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-wali-git-"));
const hostEnv = {
  ...ENV,
  HOME: hostRoot,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TEMPLATE_DIR: path.join(hostRoot, "templates"),
  PATH: process.env["PATH"] ?? ""
};
const kernelEnv = Object.entries({
  ...ENV,
  HOME: "/home/user",
  GIT_TEMPLATE_DIR: "/home/user/templates",
  PATH: `${BIN}:/usr/bin:/bin`
}).map(([name, value]) => `${name}=${value}`);

const machine = await bootMachine();
const { shell } = machine;
try {
  await shell.mkdirat(AT.AT_FDCWD, BIN, 0o755);
  await shell.mkdirat(AT.AT_FDCWD, "/home/user/templates", 0o755);
  const fd = await shell.openat(AT.AT_FDCWD, `${BIN}/git`, O.O_WRONLY | O.O_CREAT | O.O_CLOEXEC, 0o755);
  for (let rest: Uint8Array = fs.readFileSync(built); rest.byteLength > 0;) {
    rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
  }
  await shell.close(fd);
  // The names git runs for the other end of a transport; an installed git has them as links too.
  for (const name of ["git-upload-pack", "git-receive-pack", "git-upload-archive"]) {
    await shell.symlinkat("git", AT.AT_FDCWD, `${BIN}/${name}`);
  }
  await shell.mkdirat(AT.AT_FDCWD, WORK, 0o755);
  await shell.mkdirat(AT.AT_FDCWD, `${WORK}/repo`, 0o755);
  await shell.chdir(`${WORK}/repo`);
  fs.mkdirSync(path.join(hostRoot, "templates"));
  fs.mkdirSync(path.join(hostRoot, "repo"));

  for (const step of STEPS) {
    const label = "sh" in step ? `sh -c ${JSON.stringify(step.sh)}` : `git ${step.git.join(" ")}`;
    const child =
      "sh" in step
        ? await spawn(machine, ["sh", "-c", step.sh], { path: "/bin/sh", env: kernelEnv })
        : await spawn(machine, ["git", ...step.git], { path: `${BIN}/git`, env: kernelEnv });
    const output = await drain(machine, child.stdoutFd);
    const status = await wait(machine, child.pid);
    const host =
      "sh" in step
        ? spawnSync("sh", ["-c", step.sh], { cwd: path.join(hostRoot, "repo"), env: hostEnv, encoding: "utf8" })
        : spawnSync("git", [...step.git], { cwd: path.join(hostRoot, "repo"), env: hostEnv, encoding: "utf8" });
    assert.equal(output, host.stdout + host.stderr, label);
    assert.deepEqual(status, { kind: "exited", code: host.status }, `${label}: exit status`);
    console.log(`  ok ${label}`);
  }
} finally {
  fs.rmSync(hostRoot, { recursive: true });
  await shutdown(machine);
}
console.log(`git in the kernel matches the host's git (${STEPS.length} steps)`);
