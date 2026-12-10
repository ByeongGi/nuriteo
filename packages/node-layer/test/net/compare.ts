// Runs the same scripts as concurrent processes on host Node and on the layer, so a case can compare
// what each process printed. Processes of one case share a directory; they meet through files in it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { GuestRun, Session } from "../harness.ts";

export type Proc = { readonly main: string; readonly args?: readonly string[] };

export type Case = {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
  readonly procs: readonly Proc[];
  readonly timeoutMs?: number;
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
          const child = spawn(process.execPath, [proc.main, ...(proc.args ?? [])], { cwd: dir, env: { PATH: process.env["PATH"] ?? "", HOME: "/home/user" } });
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

export async function onLayer(session: Session, c: Case): Promise<GuestRun[]> {
  const dir = `/workspace/${c.name}`;
  await session.plumber.writeFiles(Object.fromEntries(Object.entries(c.files).map(([file, text]) => [`${dir}/${file}`, text])));
  return Promise.all(c.procs.map((proc) => session.run({ argv: [`${dir}/${proc.main}`, ...(proc.args ?? [])], cwd: dir, timeoutMs: c.timeoutMs ?? 30_000 })));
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
