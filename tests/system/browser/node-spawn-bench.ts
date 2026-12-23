// Spawn cost of `node -e 0` from a Node parent in Chrome, alternating with host Node runs of the
// same driver. Usage: node tests/system/browser/node-spawn-bench.ts [runs=5] [spawns=30]
// RUNNER_ENTRY (a site path) picks the process worker module, such as a bundle in packages/node-layer/dist.
import { chromium } from "@playwright/test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DRIVER, describeRuns, quantile } from "../../../packages/node-layer/test/spawn-bench.ts";
import type { BatchResult } from "../../../packages/node-layer/test/spawn-bench.ts";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
const nativePath = new URL("../../../packages/node-layer/native/node-native.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);
execFileSync(
  process.execPath,
  [new URL("../../../packages/node-layer/scripts/build-lib.ts", import.meta.url).pathname],
  { stdio: "inherit" }
);
const runs = Number(process.argv[2] ?? "5");
const spawns = Number(process.argv[3] ?? "30");
const entry = process.env["RUNNER_ENTRY"] ?? "/packages/node-layer/test/process-worker.ts";

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-bench-"));
fs.writeFileSync(path.join(hostDir, "driver.js"), DRIVER);
const host = (mode: string): BatchResult => {
  const result = spawnSync(process.execPath, ["driver.js", String(spawns), mode], {
    cwd: hostDir,
    encoding: "utf8",
    env: { PATH: `${path.dirname(process.execPath)}:${process.env["PATH"] ?? ""}`, HOME: hostDir }
  });
  if (result.status !== 0) throw new Error(`host driver failed: ${result.stderr}`);
  return JSON.parse(result.stdout.trim()) as BatchResult;
};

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
  await page.route("**/kernel_wasm.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(wasmPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.route("**/node-native.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(nativePath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.goto(baseUrl, { waitUntil: "load" });
  await page.evaluate(
    async ({ entry, driver }) => {
      const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
      const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
      const { asyncSys, waitStatus } = await import("/packages/protocol/src/sys/index.ts");
      const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
      const { NODE_PATH } = await import("/packages/process-runtime/src/exec.ts");
      const { PROGRAM_PATHS } = await import("/packages/node-layer/test/programs.ts");
      const { open: O, at: AT } = SYSCALL_FLAGS;
      const kernelWorker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
      const kernel = new KernelWorkerClient({
        postMessage: (command) => kernelWorker.postMessage(command),
        onMessage: (listener) => kernelWorker.addEventListener("message", (event) => listener(event.data))
      });
      const native = await WebAssembly.compileStreaming(fetch("/packages/node-layer/native/node-native.wasm"));
      await kernel.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")), {
        runner: { entry: new URL(entry, location.href).href, programs: [...PROGRAM_PATHS], shared: { native } }
      });
      const opened = await kernel.spawn();
      const main = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
      const reader = asyncSys(new AsyncClient(attachChannel((await kernel.thread(opened.task)).endpoint)));
      for (let fd = 0; fd < 3; fd += 1) await main.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0);
      await main.mkdirat(AT.AT_FDCWD, "/workspace/bench", 0o755);
      const fd = await main.openat(
        AT.AT_FDCWD,
        "/workspace/bench/driver.js",
        O.O_CREAT | O.O_WRONLY | O.O_TRUNC,
        0o644
      );
      await main.write(fd, new TextEncoder().encode(driver));
      await main.close(fd);
      const decoder = new TextDecoder();
      Reflect.set(globalThis, "runDriver", async (args: string[]) => {
        const [outRead, outWrite] = await main.pipe2(O.O_CLOEXEC);
        const [errRead, errWrite] = await main.pipe2(O.O_CLOEXEC);
        const pid = await main.nuriteo_spawn(AT.AT_FDCWD, NODE_PATH, {
          argv: ["node", "driver.js", ...args],
          envp: ["HOME=/home/user", "PATH=/usr/local/bin:/usr/bin:/bin"],
          actions: [
            { kind: "dup2", from: outWrite, to: 1 },
            { kind: "dup2", from: errWrite, to: 2 },
            { kind: "chdir", path: "/workspace/bench" }
          ]
        });
        await main.close(outWrite);
        await main.close(errWrite);
        const drain = async (from: number): Promise<string> => {
          let text = "";
          for (let part = await reader.read(from, 65536); part.byteLength > 0; part = await reader.read(from, 65536))
            text += decoder.decode(part.slice(), { stream: true });
          await main.close(from);
          return text;
        };
        const stdout = await drain(outRead);
        const stderr = await drain(errRead);
        const status = waitStatus((await reader.wait4(pid, 0)).wstatus);
        if (status.kind !== "exited" || status.code !== 0)
          throw new Error(`driver ended ${JSON.stringify(status)}: ${stderr}`);
        return stdout;
      });
    },
    { entry, driver: DRIVER }
  );
  const chrome = async (mode: string, report = false): Promise<BatchResult> => {
    const stdout = await page.evaluate(
      (args) => (Reflect.get(globalThis, "runDriver") as (args: string[]) => Promise<string>)(args),
      [String(spawns), mode, ...(report ? ["report"] : [])]
    );
    return JSON.parse(stdout.trim()) as BatchResult;
  };

  const sides = {
    "chrome spawn": [] as BatchResult[],
    "host spawn": [] as BatchResult[],
    "chrome spawnSync": [] as BatchResult[],
    "host spawnSync": [] as BatchResult[]
  };
  await chrome("async");
  host("async");
  for (let run = 0; run < runs; run += 1) {
    sides["chrome spawn"].push(await chrome("async"));
    sides["host spawn"].push(host("async"));
    sides["chrome spawnSync"].push(await chrome("sync"));
    sides["host spawnSync"].push(host("sync"));
    console.log(
      `run ${run + 1}/${runs}: ${Object.entries(sides)
        .map(([label, batches]) => `${label} ${quantile(batches.at(-1)?.times ?? [], 0.5).toFixed(1)}`)
        .join(", ")} ms (median of ${spawns})`
    );
  }
  const attribution = await chrome("async", true);
  console.log(`runner entry ${entry}`);
  for (const [label, batches] of Object.entries(sides)) {
    console.log(
      describeRuns(
        label,
        batches.map((batch) => quantile(batch.times, 0.5)),
        batches.flatMap((batch) => batch.times)
      )
    );
  }
  const program = attribution.programs;
  const outside = attribution.times.map((total, i) => total - (program[i]?.totalMs ?? Number.NaN));
  console.log(
    `attribution (one more Chrome run of ${spawns}, children writing reports): spawn to exit p50 ${quantile(attribution.times, 0.5).toFixed(1)} ms = ` +
      `lib load ${quantile(
        program.map((p) => p.libLoadMs),
        0.5
      ).toFixed(1)} + bootstrap ${quantile(
        program.map((p) => p.bootMs),
        0.5
      ).toFixed(1)} + ` +
      `main and exit ${quantile(
        program.map((p) => p.totalMs - p.libLoadMs - p.bootMs),
        0.5
      ).toFixed(1)} + ` +
      `before the program and after exit_group ${quantile(outside, 0.5).toFixed(1)} ms (p50 of each part)`
  );
} finally {
  await browser.close();
  server.kill("SIGTERM");
  fs.rmSync(hostDir, { recursive: true, force: true });
}
