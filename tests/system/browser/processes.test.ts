import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";

import { buildProbe } from "../../fixtures/wasi-probe/build.ts";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);
const probePath = buildProbe().wasm;
const RUNS = Number(process.env["RUNS"] ?? "5");
const SPAWNS = Number(process.env["SPAWNS"] ?? "60");
/** A site path for the process runner; defaults to the unbundled test entry. */
const RUNNER_ENTRY = process.env["RUNNER_ENTRY"] ?? "/packages/process-runtime/test/process-worker.ts";

const server = spawn(process.execPath, [new URL("../../fixtures/runtime-lab/server.ts", import.meta.url).pathname], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"]
});
const [line] = await once(server.stdout, "data");
const baseUrl = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
if (!baseUrl) throw new Error(`could not parse runtime-lab URL from ${line}`);
const browser = await chromium.launch({ headless: true, executablePath: chromePath });

try {
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.error("page error:", error));
  if (process.env["TRACE"] === "1") page.on("console", (message) => console.log("page:", message.text()));
  await page.route("**/kernel_wasm.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(wasmPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.route("**/probe.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(probePath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.goto(baseUrl, { waitUntil: "load" });
  const result = await page.evaluate(
    async ({ runs, spawns, entry }) => {
      const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
      const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
      const { asyncSys, waitStatus } = await import("/packages/protocol/src/sys/index.ts");
      const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
      const { BIN, PROGRAMS } = await import("/packages/process-runtime/test/programs.ts");
      const { sampleSpawns, summarize } = await import("/packages/process-runtime/test/spawn-bench.ts");
      const { open: O, at: AT, signal: SIG } = SYSCALL_FLAGS;
      const decoder = new TextDecoder();

      const boot = async () => {
        const kernelWorker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
        const client = new KernelWorkerClient({
          postMessage: (command) => kernelWorker.postMessage(command),
          onMessage: (listener) => kernelWorker.addEventListener("message", (event) => listener(event.data))
        });
        await client.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")), {
          runner: { entry: new URL(entry, location.href).href, programs: [...PROGRAMS.keys()] }
        });
        const opened = await client.spawn();
        const shell = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
        const reader = asyncSys(new AsyncClient(attachChannel((await client.thread(opened.task)).endpoint)));
        for (let fd = 0; fd < 3; fd += 1) await shell.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0);
        return { kernelWorker, client, shell, reader };
      };
      const drain = async (reader, fd) => {
        let text = "";
        for (let chunk = await reader.read(fd, 4096); chunk.byteLength > 0; chunk = await reader.read(fd, 4096))
          text += decoder.decode(chunk.slice());
        return text;
      };

      const { kernelWorker, client, shell, reader } = await boot();
      const [pipeRead, pipeWrite] = await shell.pipe2(O.O_CLOEXEC);
      const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
      const echo = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/echo`, {
        argv: ["echo", "in", "chrome"],
        actions: [{ kind: "dup2", from: pipeWrite, to: 1 }]
      });
      const cat = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/cat`, {
        argv: ["cat"],
        actions: [
          { kind: "dup2", from: pipeRead, to: 0 },
          { kind: "dup2", from: outWrite, to: 1 }
        ]
      });
      for (const fd of [pipeRead, pipeWrite, outWrite]) await shell.close(fd);
      const piped = await drain(reader, outRead);
      const statuses = [
        waitStatus((await reader.wait4(echo, 0)).wstatus),
        waitStatus((await reader.wait4(cat, 0)).wstatus)
      ];

      const [sigRead, sigWrite] = await shell.pipe2(O.O_CLOEXEC);
      const [inRead, inWrite] = await shell.pipe2(O.O_CLOEXEC);
      const survivor = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/survive`, {
        argv: ["survive"],
        actions: [
          { kind: "dup2", from: sigWrite, to: 1 },
          { kind: "dup2", from: inRead, to: 0 }
        ]
      });
      await shell.close(sigWrite);
      await shell.close(inRead);
      let seen = "";
      while (!seen.includes("ready\n")) seen += decoder.decode((await reader.read(sigRead, 4096)).slice());
      await shell.kill(survivor, SIG.SIGTERM);
      while (!seen.includes("caught")) seen += decoder.decode((await reader.read(sigRead, 4096)).slice());
      await shell.write(inWrite, new TextEncoder().encode("bye\n"));
      await shell.close(inWrite);
      seen += await drain(reader, sigRead);
      const survived = waitStatus((await reader.wait4(survivor, 0)).wstatus);

      const [treeRead, treeWrite] = await shell.pipe2(O.O_CLOEXEC);
      const tree = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/tree`, {
        argv: ["tree", "2", "4"],
        actions: [{ kind: "dup2", from: treeWrite, to: 1 }]
      });
      await shell.close(treeWrite);
      const treeCount = (await drain(reader, treeRead)).trim();
      await reader.wait4(tree, 0);
      const residue = async () => {
        const [read, write] = await shell.pipe2(O.O_CLOEXEC);
        const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/residue`, {
          argv: ["residue"],
          actions: [{ kind: "dup2", from: write, to: 1 }]
        });
        await shell.close(write);
        const text = await drain(reader, read);
        await shell.close(read);
        return { text, status: waitStatus((await reader.wait4(pid, 0)).wstatus) };
      };
      const residues = [];
      for (let round = 0; round < 3; round += 1) residues.push(await residue());
      residues.push(...(await Promise.all(Array.from({ length: 50 }, residue))));

      // A WASI command: `echo | probe upper` through a pipe, then one that spins until SIGINT.
      const probeBytes = new Uint8Array(await (await fetch("/probe.wasm")).arrayBuffer());
      const probeFd = await shell.openat(AT.AT_FDCWD, "/workspace/probe.wasm", O.O_WRONLY | O.O_CREAT, 0o755);
      for (let rest = probeBytes; rest.byteLength > 0;)
        rest = rest.subarray(await shell.write(probeFd, rest.subarray(0, 1 << 19)));
      await shell.close(probeFd);
      const [wasmInRead, wasmInWrite] = await shell.pipe2(O.O_CLOEXEC);
      const [wasmOutRead, wasmOutWrite] = await shell.pipe2(O.O_CLOEXEC);
      const feeder = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/echo`, {
        argv: ["echo", "wasm", "in", "chrome"],
        actions: [{ kind: "dup2", from: wasmInWrite, to: 1 }]
      });
      const upper = await shell.nuriteo_spawn(AT.AT_FDCWD, "/workspace/probe.wasm", {
        argv: ["probe", "upper"],
        actions: [
          { kind: "dup2", from: wasmInRead, to: 0 },
          { kind: "dup2", from: wasmOutWrite, to: 1 },
          { kind: "dup2", from: wasmOutWrite, to: 2 }
        ]
      });
      for (const fd of [wasmInRead, wasmInWrite, wasmOutWrite]) await shell.close(fd);
      const wasmPiped = await drain(reader, wasmOutRead);
      await reader.wait4(feeder, 0);
      const wasmStatus = waitStatus((await reader.wait4(upper, 0)).wstatus);
      const [spinRead, spinWrite] = await shell.pipe2(O.O_CLOEXEC);
      const spinner = await shell.nuriteo_spawn(AT.AT_FDCWD, "/workspace/probe.wasm", {
        argv: ["probe", "spin"],
        actions: [{ kind: "dup2", from: spinWrite, to: 1 }]
      });
      await shell.close(spinWrite);
      let spinning = "";
      while (!spinning.includes("spinning\n")) spinning += decoder.decode((await reader.read(spinRead, 4096)).slice());
      await shell.kill(spinner, SIG.SIGINT);
      const spinStatus = waitStatus((await reader.wait4(spinner, 0)).wstatus);
      const snapshot = await client.processes();
      kernelWorker.terminate();

      const bench = [];
      for (let run = 0; run < runs; run += 1) {
        const machine = await boot();
        await sampleSpawns(machine.shell, machine.reader, 5);
        bench.push(summarize(await sampleSpawns(machine.shell, machine.reader, spawns)));
        machine.kernelWorker.terminate();
      }
      return {
        isolated: globalThis.crossOriginIsolated,
        piped,
        statuses,
        seen,
        survived,
        treeCount,
        residues,
        wasmPiped,
        wasmStatus,
        spinStatus,
        snapshot,
        bench
      };
    },
    { runs: RUNS, spawns: SPAWNS, entry: RUNNER_ENTRY }
  );

  assert.equal(result.isolated, true);
  assert.equal(result.piped, "in chrome\n", "echo | cat across two process workers nested in the kernel worker");
  assert.deepEqual(result.statuses, [
    { kind: "exited", code: 0 },
    { kind: "exited", code: 0 }
  ]);
  assert.ok(
    result.seen.includes("caught 15\n") && result.seen.includes("read bye\n"),
    `the SIGTERM handler ran and the process went on: ${JSON.stringify(result.seen)}`
  );
  assert.deepEqual(result.survived, { kind: "exited", code: 0 });
  assert.equal(result.treeCount, "21", "a tree of 21 processes");
  assert.equal(result.residues.length, 53);
  for (const { text, status } of result.residues) {
    assert.equal(text, "undefined\n", "a pooled worker runs one process: none sees a global another left");
    assert.deepEqual(status, { kind: "exited", code: 0 });
  }
  assert.equal(
    result.wasmPiped,
    "WASM IN CHROME\n",
    "echo | probe.wasm upper: a WASI command reads a pipe and writes one"
  );
  assert.deepEqual(result.wasmStatus, { kind: "exited", code: 0 });
  assert.deepEqual(
    result.spinStatus,
    { kind: "signaled", signal: 2, core: false },
    "SIGINT ends a wasm program that makes no system call"
  );
  assert.deepEqual(
    result.snapshot.processes.map((process) => process.runner),
    [false],
    "only the shell is left"
  );
  assert.equal(result.snapshot.runners, 0, "every worker was terminated");
  console.log(
    "processes browser smoke ok: pipeline, SIGTERM handler, 21-process tree, a WASI command on a pipe and under SIGINT, no global left between pooled workers alone or in a burst of 50, no worker left"
  );
  result.bench.forEach((summary, index) => {
    const fields = Object.entries(summary).map(
      ([key, { median, p99 }]) => `${key} ${median.toFixed(2)}/${p99.toFixed(2)}`
    );
    console.log(`chrome run ${index + 1} (${SPAWNS} spawns, median/p99 ms): ${fields.join(", ")}`);
  });
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
