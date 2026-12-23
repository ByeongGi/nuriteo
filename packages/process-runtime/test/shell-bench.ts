/**
 * Shell and utility timings on three sides, run alternately: the kernel (this repo's sh and
 * utilities, one Node worker per process), dash with GNU tools in a Debian container (timed
 * inside the container), and the host's /bin/sh with its own tools. Reports median and range.
 *
 *   node packages/process-runtime/test/shell-bench.ts TREE_DIR [--runs 5] [--only NAME]
 *
 * TREE_DIR holds a `node_modules` tree; it is copied into the kernel and mounted read-only in the container.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { AsyncSys } from "../../protocol/src/sys/index.ts";
import { bootMachine, shutdown, wait } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const IMAGE = "docker.io/library/debian:bookworm-slim";
const args = process.argv.slice(2);
const treeDir = args[0];
if (treeDir === undefined) throw new Error("usage: shell-bench.ts TREE_DIR [--runs N] [--only NAME]");
const runs = Number(args[args.indexOf("--runs") + 1] ?? "5") || 5;
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;

const SCENARIOS: Readonly<Record<string, string>> = {
  "sh -c true": "true",
  "1000-iteration loop with arithmetic": "i=0; s=0; while [ $i -lt 1000 ]; do s=$((s+i*2)); i=$((i+1)); done; echo $s",
  "seq 100000 | grep 7 | wc -l": "seq 100000 | grep 7 | wc -l",
  "find over node_modules": "find node_modules -name '*.js' | wc -l",
  "grep -r over node_modules": "grep -r -l useState node_modules | wc -l",
  "ls -lR over node_modules": "ls -lR node_modules | wc -l"
};

/** Copies the tree into the kernel under `root`, returning the number of files. */
async function load(sys: AsyncSys, from: string, root: string): Promise<number> {
  let files = 0;
  const walk = async (dir: string, into: string): Promise<void> => {
    await sys.mkdirat(AT.AT_FDCWD, into, 0o755);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const source = path.join(dir, entry.name);
      const target = `${into}/${entry.name}`;
      if (entry.isSymbolicLink()) await sys.symlinkat(fs.readlinkSync(source), AT.AT_FDCWD, target);
      else if (entry.isDirectory()) await walk(source, target);
      else if (entry.isFile()) {
        const fd = await sys.openat(AT.AT_FDCWD, target, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
        let rest = new Uint8Array(fs.readFileSync(source));
        while (rest.byteLength > 0) rest = rest.subarray(await sys.write(fd, rest));
        await sys.close(fd);
        files += 1;
      }
    }
  };
  await walk(from, root);
  return files;
}

const machine = await bootMachine();
const container = spawnSync(
  "podman",
  [
    "run",
    "-d",
    "--rm",
    "--user",
    "1000:1000",
    "-v",
    `${path.resolve(treeDir)}:/work:ro`,
    "--tmpfs",
    "/tmp:rw,exec,mode=1777",
    IMAGE,
    "sleep",
    "3600"
  ],
  { encoding: "utf8" }
);
if (container.status !== 0) throw new Error(`podman run: ${container.stderr}`);
const containerId = container.stdout.trim();
// Read from tmpfs, not the virtiofs share of the host directory, as the kernel reads from memory.
const copied = spawnSync(
  "podman",
  ["exec", containerId, "sh", "-c", "mkdir -p /tmp/bench && cp -a /work/node_modules /tmp/bench/"],
  { encoding: "utf8" }
);
if (copied.status !== 0) throw new Error(`copy into the container: ${copied.stderr}`);
try {
  const started = performance.now();
  await machine.shell.mkdirat(AT.AT_FDCWD, "/tmp/bench", 0o755);
  const files = await load(machine.shell, path.join(treeDir, "node_modules"), "/tmp/bench/node_modules");
  console.log(`loaded ${files} files into the kernel in ${((performance.now() - started) / 1000).toFixed(1)} s`);

  const kernel = async (script: string): Promise<{ ms: number; out: string }> => {
    const [read, write] = await machine.shell.pipe2(O.O_CLOEXEC);
    const begin = performance.now();
    const pid = await machine.shell.nuriteo_spawn(AT.AT_FDCWD, "/bin/sh", {
      argv: ["sh", "-c", script],
      envp: ["PATH=/usr/bin:/bin", "LC_ALL=C"],
      actions: [
        { kind: "dup2", from: write, to: 1 },
        { kind: "chdir", path: "/tmp/bench" }
      ]
    });
    await machine.shell.close(write);
    let out = "";
    for (
      let chunk = await machine.reader.read(read, 65_536);
      chunk.byteLength > 0;
      chunk = await machine.reader.read(read, 65_536)
    )
      out += new TextDecoder().decode(chunk.slice());
    const status = await wait(machine, pid);
    const ms = performance.now() - begin;
    await machine.shell.close(read);
    if (status.kind !== "exited" || status.code !== 0) throw new Error(`kernel ${script}: ${JSON.stringify(status)}`);
    return { ms, out };
  };
  const inContainer = (script: string): { ms: number; out: string } => {
    const wrapped = `cd /tmp/bench && s=$(date +%s%N) && out=$(LC_ALL=C sh -c "$1") && e=$(date +%s%N) && echo $(( (e - s) / 1000 )) && printf '%s\\n' "$out"`;
    const result = spawnSync("podman", ["exec", containerId, "sh", "-c", wrapped, "sh", script], {
      encoding: "utf8",
      maxBuffer: 1 << 28
    });
    if (result.status !== 0) throw new Error(`container ${script}: ${result.stderr}`);
    const [micros = "0", ...rest] = result.stdout.split("\n");
    return { ms: Number(micros) / 1000, out: rest.join("\n") };
  };
  const host = (script: string): { ms: number; out: string } => {
    const begin = performance.now();
    const result = spawnSync("/bin/sh", ["-c", script], {
      cwd: treeDir,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      maxBuffer: 1 << 28
    });
    const ms = performance.now() - begin;
    if (result.status !== 0) throw new Error(`host ${script}: ${result.stderr}`);
    return { ms, out: result.stdout };
  };

  const stats = (times: readonly number[]): string => {
    const sorted = [...times].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] as number;
    return `${median.toFixed(1)} ms (${(sorted[0] as number).toFixed(1)}-${(sorted.at(-1) as number).toFixed(1)})`;
  };
  console.log(`${runs} alternating runs per side; median (min-max)`);
  for (const [name, script] of Object.entries(SCENARIOS)) {
    if (only !== undefined && !name.includes(only)) continue;
    const times: Record<"kernel" | "dash+GNU" | "host", number[]> = { kernel: [], "dash+GNU": [], host: [] };
    const outputs = new Set<string>();
    for (let run = 0; run < runs; run += 1) {
      const k = await kernel(script);
      const c = inContainer(script);
      const h = host(script);
      times.kernel.push(k.ms);
      times["dash+GNU"].push(c.ms);
      times.host.push(h.ms);
      outputs.add(`kernel ${k.out.trim()} | dash ${c.out.trim()} | host ${h.out.trim()}`);
    }
    console.log(
      `${name}\n  kernel ${stats(times.kernel)}\n  dash+GNU ${stats(times["dash+GNU"])}\n  host ${stats(times.host)}\n  outputs ${[...outputs].join(" ; ")}`
    );
  }
} finally {
  spawnSync("podman", ["stop", "-t", "0", containerId]);
  await shutdown(machine);
}
