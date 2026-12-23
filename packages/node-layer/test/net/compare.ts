// Runs the same scripts as concurrent processes on host Node and on the layer, so a case can compare
// what each process printed. Processes of one case share a directory; they meet through files in it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openSession } from "../harness.ts";
import type { GuestRun, Session } from "../harness.ts";

export type Proc = { readonly main: string; readonly args?: readonly string[] };

export type Case = {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
  readonly procs: readonly Proc[];
  readonly timeoutMs?: number;
  /** `linux`: compare against Linux Node in a container with no network, for behavior macOS does not share. */
  readonly reference?: "linux";
};

export type ProcOutput = { readonly code: number; readonly stdout: string; readonly stderr: string };

const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), "node-layer-net-"));

export function hostDir(name: string): string {
  return path.join(hostRoot, name);
}

export async function onHost(c: Case): Promise<ProcOutput[]> {
  const dir = hostDir(c.name);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [file, text] of Object.entries(c.files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return Promise.all(
    c.procs.map(
      (proc) =>
        new Promise<ProcOutput>((resolve, reject) => {
          const child = spawn(process.execPath, [proc.main, ...(proc.args ?? [])], {
            cwd: dir,
            env: { PATH: process.env["PATH"] ?? "", HOME: "/home/user" }
          });
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
          const timer = setTimeout(() => child.kill("SIGKILL"), c.timeoutMs ?? 30_000);
          child.on("error", reject);
          child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code: code ?? -1, stdout, stderr });
          });
        })
    )
  );
}

/** The Linux Node the layer reproduces; `--network none` leaves the container only `lo`, as the kernel has. */
const LINUX_IMAGE = "docker.io/library/node:26.15.1";

/** Spawns each process of a case at once and prints their outputs as JSON, inside the container. */
const LINUX_DRIVER = `
import { spawn } from 'node:child_process';
const { procs, timeoutMs } = JSON.parse(process.argv[2]);
const run = (proc) => new Promise((resolve) => {
  const child = spawn(process.execPath, [proc.main, ...(proc.args ?? [])], { env: { PATH: process.env.PATH, HOME: '/home/user' } });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
});
console.log(JSON.stringify(await Promise.all(procs.map(run))));
`;

/**
 * Runs a case on Linux Node with the guest's /etc/hosts and /etc/resolv.conf. The kernel has no
 * /etc/services, so the container gets an empty one.
 */
export async function onLinux(session: Session, c: Case): Promise<ProcOutput[]> {
  const dir = `${hostDir(c.name)}-linux`;
  fs.rmSync(dir, { recursive: true, force: true });
  const files: Record<string, string | Uint8Array> = {
    ...c.files,
    ".driver.mjs": LINUX_DRIVER,
    ".etc/hosts": await session.plumber.readFile("/etc/hosts"),
    ".etc/resolv.conf": await session.plumber.readFile("/etc/resolv.conf"),
    ".etc/services": ""
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  const mounts = ["hosts", "resolv.conf", "services"].flatMap((file) => ["-v", `${dir}/.etc/${file}:/etc/${file}:ro`]);
  const spec = JSON.stringify({ procs: c.procs, timeoutMs: c.timeoutMs ?? 30_000 });
  const child = spawn("podman", [
    "run",
    "--rm",
    "--network",
    "none",
    ...mounts,
    "-v",
    `${dir}:/work`,
    "-w",
    "/work",
    LINUX_IMAGE,
    "node",
    ".driver.mjs",
    spec
  ]);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
  if (code !== 0) throw new Error(`podman exited ${code}: ${stderr}`);
  return JSON.parse(stdout) as ProcOutput[];
}

let layerRuns = 0;

/** Each run gets a fresh directory, so files processes meet through never carry over from an earlier run. */
export async function onLayer(session: Session, c: Case): Promise<GuestRun[]> {
  layerRuns += 1;
  const dir = `/workspace/${c.name}-${layerRuns}`;
  await session.plumber.writeFiles(
    Object.fromEntries(Object.entries(c.files).map(([file, text]) => [`${dir}/${file}`, text]))
  );
  return Promise.all(
    c.procs.map((proc) =>
      session.run({ argv: [`${dir}/${proc.main}`, ...(proc.args ?? [])], cwd: dir, timeoutMs: c.timeoutMs ?? 30_000 })
    )
  );
}

/** A script prelude: `waitFor(file)` resolves with the file's text once another process wrote it. */
export const MEET = `
const fs = require('node:fs');
function publish(file, text) { fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file); }
function waitFor(file) {
  return new Promise((resolve) => {
    const poll = () => (fs.existsSync(file) ? resolve(fs.readFileSync(file, 'utf8')) : setTimeout(poll, 5));
    poll();
  });
}
`;

/**
 * Runs each case on host Node, or Linux Node for a `linux` case, and on the layer, and requires every
 * process's exit code, stdout, and stderr to match. `--only <name>` runs one case; `--emit <dir>` only
 * writes the cases' files there. Sets the exit code on failure.
 */
export async function runCases(
  label: string,
  cases: readonly Case[],
  normalize: (name: string, stdout: string) => string = (_name, stdout) => stdout
): Promise<void> {
  const flag = (name: string): string | undefined =>
    process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
  const only = flag("--only");
  const emit = flag("--emit");
  if (emit !== undefined) {
    for (const c of cases.filter((c) => only === undefined || c.name === only)) {
      for (const [file, text] of Object.entries(c.files)) {
        fs.mkdirSync(path.dirname(path.join(emit, c.name, file)), { recursive: true });
        fs.writeFileSync(path.join(emit, c.name, file), text);
      }
      console.log(
        `${path.join(emit, c.name)}: ${c.procs.map((proc) => [proc.main, ...(proc.args ?? [])].join(" ")).join(" & ")}`
      );
    }
    return;
  }
  const session = await openSession();
  let passed = 0;
  const failures: string[] = [];
  try {
    for (const c of cases) {
      if (only !== undefined && c.name !== only) continue;
      const [host, layer] = await Promise.all([
        c.reference === "linux" ? onLinux(session, c) : onHost(c),
        onLayer(session, c)
      ]);
      const view = (outputs: readonly ProcOutput[]) =>
        outputs.map(({ code, stdout, stderr }) => ({ code, stdout: normalize(c.name, stdout), stderr }));
      try {
        assert.deepEqual(view(layer), view(host));
        passed += 1;
        console.log(`  ok ${c.name}`);
      } catch (error) {
        failures.push(c.name);
        console.log(`  FAIL ${c.name}\n${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await session.close();
  }
  console.log(
    `${label}: ${passed} passed, ${failures.length} failed${failures.length > 0 ? ` (${failures.join(", ")})` : ""}`
  );
  if (failures.length > 0) process.exitCode = 1;
}
