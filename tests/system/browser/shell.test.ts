// The shell and core utilities in Chrome: each process a module worker, syscall replies decoded
// from SharedArrayBuffer slots (where Chrome's TextDecoder refuses shared views), and the startup
// cost of `sh -c true` with the unbundled runner.
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);
const RUNS = Number(process.env["RUNS"] ?? "5");

const SCRIPT = `
mkdir -p /tmp/w/sub && cd /tmp/w
printf 'pear\\napple\\nfig\\n' > fruit.txt
printf 'needle here\\n' > sub/a.js
first=$(sort fruit.txt | head -n 1)
echo "subst:$first"
for f in *.txt; do echo "glob:$f"; done
cat <<EOF
heredoc:$(basename /a/b/name.js .js) $((6 * 7))
EOF
echo hello | tr a-z A-Z
echo "count:$(grep -r -l needle . | wc -l)"
echo "sed:$(echo a-b-c | sed 's/-/+/g')"
printf '\\001\\377\\000x' > bin.dat
echo "bytes:$(cat bin.dat | wc -c)"
big=$(i=0; while [ $i -lt 2000 ]; do echo 0123456789; i=$((i+1)); done)
echo "big:\${#big}"
{ echo one; echo two; } | while read l; do echo "piped:$l"; done
(cd sub && pwd)
false || echo "status:$?"
`;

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
  await page.goto(baseUrl, { waitUntil: "load" });
  const result = await page.evaluate(
    async ({ script, runs }) => {
      const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
      const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
      const { asyncSys, waitStatus } = await import("/packages/protocol/src/sys/index.ts");
      const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
      const { PROGRAMS } = await import("/packages/process-runtime/test/programs.ts");
      const { open: O, at: AT } = SYSCALL_FLAGS;
      const decoder = new TextDecoder();
      const kernelWorker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
      const client = new KernelWorkerClient({
        postMessage: (command) => kernelWorker.postMessage(command),
        onMessage: (listener) => kernelWorker.addEventListener("message", (event) => listener(event.data))
      });
      await client.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")), {
        runner: {
          entry: new URL("/packages/process-runtime/test/process-worker.ts", location.href).href,
          programs: [...PROGRAMS.keys()]
        }
      });
      const opened = await client.spawn();
      const shell = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
      const reader = asyncSys(new AsyncClient(attachChannel((await client.thread(opened.task)).endpoint)));
      for (let fd = 0; fd < 3; fd += 1) await shell.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0);
      const run = async (source) => {
        const [read, write] = await shell.pipe2(O.O_CLOEXEC);
        const started = performance.now();
        const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, "/bin/sh", {
          argv: ["sh", "-c", source],
          envp: ["PATH=/usr/bin:/bin", "HOME=/tmp"],
          actions: [
            { kind: "dup2", from: write, to: 1 },
            { kind: "dup2", from: write, to: 2 }
          ]
        });
        await shell.close(write);
        let out = "";
        for (let chunk = await reader.read(read, 65536); chunk.byteLength > 0; chunk = await reader.read(read, 65536))
          out += decoder.decode(chunk.slice());
        const status = waitStatus((await reader.wait4(pid, 0)).wstatus);
        await shell.close(read);
        return { out, status, ms: performance.now() - started };
      };
      const smoke = await run(script);
      await run("true");
      const startup = [];
      for (let index = 0; index < runs; index += 1) startup.push((await run("true")).ms);
      const loop = [];
      for (let index = 0; index < runs; index += 1)
        loop.push((await run("i=0; while [ $i -lt 1000 ]; do i=$((i+1)); done")).ms);
      const snapshot = await client.processes();
      kernelWorker.terminate();
      return { smoke, startup, loop, snapshot };
    },
    { script: SCRIPT, runs: RUNS }
  );

  assert.deepEqual(result.smoke.status, { kind: "exited", code: 0 }, result.smoke.out);
  assert.equal(
    result.smoke.out,
    [
      "subst:apple",
      "glob:fruit.txt",
      "heredoc:name 42",
      "HELLO",
      "count:1",
      "sed:a+b+c",
      "bytes:4",
      "big:21999",
      "piped:one",
      "piped:two",
      "/tmp/w/sub",
      "status:1",
      ""
    ].join("\n")
  );
  assert.deepEqual(
    result.snapshot.processes.map((process) => process.runner),
    [false],
    "only the driving process is left"
  );
  assert.equal(result.snapshot.runners, 0, "every worker was terminated");
  const summary = (times) => {
    const sorted = [...times].sort((a, b) => a - b);
    return `median ${sorted[Math.floor(sorted.length / 2)].toFixed(1)} ms (${sorted[0].toFixed(1)}-${sorted.at(-1).toFixed(1)}, ${times.length} runs)`;
  };
  console.log(
    "shell browser smoke ok: substitution, globbing, here-document, in-process and spawned utilities, binary data, pipeline loop, no worker left"
  );
  console.log(`chrome sh -c true: ${summary(result.startup)}`);
  console.log(`chrome 1000-iteration loop: ${summary(result.loop)}`);
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
