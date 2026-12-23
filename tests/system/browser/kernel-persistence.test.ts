import { chromium } from "@playwright/test";
import type { Page } from "@playwright/test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);

const server = spawn(process.execPath, [new URL("../../fixtures/runtime-lab/server.ts", import.meta.url).pathname], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"]
});
const [line] = await once(server.stdout, "data");
const baseUrl = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
if (!baseUrl) throw new Error(`could not parse runtime-lab URL from ${line}`);
const browser = await chromium.launch({ headless: true, executablePath: chromePath });
const project = `kernel-e2e-${Date.now()}`;

/** A page with `globalThis.vk`: boot a kernel worker on the project's OPFS store and drive one process from the page. */
async function kernelPage(): Promise<Page> {
  const page = await context.newPage();
  await page.route("**/kernel_wasm.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(wasmPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.goto(baseUrl!, { waitUntil: "load" });
  await installHelpers(page);
  return page;
}

async function installHelpers(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
    const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
    const { asyncSys } = await import("/packages/protocol/src/sys/index.ts");
    const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
    const { open: O, at: AT } = SYSCALL_FLAGS;
    const wasm = await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm"));
    const decode = (bytes) => new TextDecoder().decode(bytes.slice());
    const boot = async (project) => {
      const worker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
      const client = new KernelWorkerClient({
        postMessage: (command) => worker.postMessage(command),
        onMessage: (listener) => worker.addEventListener("message", (event) => listener(event.data))
      });
      try {
        await client.boot(wasm, {
          storage: { kind: "opfs", project },
          runner: { entry: "/packages/browser-host/test/kernel/browser/guest.ts", programs: ["/bin/tool"] }
        });
      } catch (error) {
        worker.terminate();
        return { failure: error.name === "KernelBootError" ? error.failure : `${error.name}: ${error.message}` };
      }
      const sys = asyncSys(new AsyncClient(attachChannel((await client.spawn()).endpoint)));
      return { client, worker, sys };
    };
    const bootRetrying = async (project, retryMs) => {
      const started = performance.now();
      for (let attempts = 1; ; attempts += 1) {
        const booted = await boot(project);
        if (booted.failure !== "held-elsewhere" || performance.now() - started >= retryMs)
          return { ...booted, attempts, waitedMs: performance.now() - started };
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const writeFile = async (sys, file, bytes) => {
      const fd = await sys.openat(AT.AT_FDCWD, file, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, 0o644);
      for (let at = 0; at < bytes.length; at += 1 << 16) await sys.write(fd, bytes.subarray(at, at + (1 << 16)));
      await sys.close(fd);
    };
    const readFile = async (sys, file) => {
      const size = (await sys.newfstatat(AT.AT_FDCWD, file, 0)).st_size;
      const fd = await sys.openat(AT.AT_FDCWD, file, O.O_RDONLY, 0);
      const out = new Uint8Array(size);
      for (let at = 0; at < size;) {
        const chunk = await sys.read(fd, Math.min(1 << 16, size - at));
        if (chunk.length === 0) break;
        out.set(chunk, at);
        at += chunk.length;
      }
      await sys.close(fd);
      return out;
    };
    const exists = async (sys, file) => {
      try {
        await sys.newfstatat(AT.AT_FDCWD, file, 0);
        return true;
      } catch {
        return false;
      }
    };
    const identity = async (sys, file) => {
      const st = await sys.newfstatat(AT.AT_FDCWD, file, AT.AT_SYMLINK_NOFOLLOW);
      return [
        st.st_ino,
        st.st_mode,
        st.st_nlink,
        st.st_size,
        st.st_mtime,
        st.st_mtime_nsec,
        st.st_ctime,
        st.st_ctime_nsec
      ]
        .map(String)
        .join(" ");
    };
    const names = async (sys, dir) => {
      const fd = await sys.openat(AT.AT_FDCWD, dir, O.O_RDONLY | O.O_DIRECTORY, 0);
      const entries = await sys.getdents64(fd, 65_536);
      await sys.close(fd);
      return entries
        .map((entry) => entry.d_name)
        .filter((name) => name !== "." && name !== "..")
        .sort();
    };
    const checksum = (bytes) => bytes.reduce((sum, byte, i) => (sum + byte * (i + 1)) >>> 0, 0);
    globalThis.vk = { AT, O, boot, bootRetrying, writeFile, readFile, exists, identity, names, checksum, decode };
  });
}

const context = await browser.newContext();

try {
  const page = await kernelPage();
  const written = await page.evaluate(async (project) => {
    const { AT, bootRetrying, writeFile, identity, checksum } = globalThis.vk;
    const { client, sys, failure } = await bootRetrying(project, 0);
    if (failure !== undefined) throw new Error(`boot failed: ${failure}`);
    await sys.mkdirat(AT.AT_FDCWD, "/workspace/app", 0o755);
    await sys.mkdirat(AT.AT_FDCWD, "/workspace/app/src", 0o755);
    const big = new Uint8Array(2_500_000).map((_, i) => (i * 7) % 251);
    await writeFile(sys, "/workspace/app/package.json", new TextEncoder().encode('{"name":"app"}\n'));
    await writeFile(sys, "/workspace/app/src/main.ts", new TextEncoder().encode("console.log(1)\n"));
    await writeFile(sys, "/workspace/app/big.bin", big);
    await sys.symlinkat("src/main.ts", AT.AT_FDCWD, "/workspace/app/entry");
    await client.sync();
    const files = [
      "/workspace/app/package.json",
      "/workspace/app/src/main.ts",
      "/workspace/app/big.bin",
      "/workspace/app/entry",
      "/bin/tool"
    ];
    return {
      identities: await Promise.all(files.map((file) => identity(sys, file))),
      files,
      bigSum: checksum(big),
      isolated: globalThis.crossOriginIsolated
    };
  }, project);
  assert.equal(written.isolated, true, "the page is cross-origin isolated");

  const second = await kernelPage();
  const contended = await second.evaluate(async (project) => (await globalThis.vk.boot(project)).failure, project);
  await second.close();
  assert.equal(contended, "held-elsewhere", "a second tab gets the typed boot error while the first holds the project");
  console.log("kernel-persistence: a second tab got KernelBootError held-elsewhere");

  await page.reload({ waitUntil: "load" });
  await installHelpers(page);
  const reloaded = await page.evaluate(
    async ({ project, files }) => {
      const { bootRetrying, readFile, identity, names, checksum, decode } = globalThis.vk;
      const { client, sys, failure, attempts, waitedMs } = await bootRetrying(project, 5000);
      if (failure !== undefined) throw new Error(`boot after reload failed: ${failure}`);
      const out = {
        attempts,
        waitedMs,
        identities: await Promise.all(files.map((file) => identity(sys, file))),
        main: decode(await readFile(sys, "/workspace/app/src/main.ts")),
        bigSum: checksum(await readFile(sys, "/workspace/app/big.bin")),
        bin: await names(sys, "/bin")
      };
      globalThis.held = { client, sys };
      return out;
    },
    { project, files: written.files }
  );
  assert.deepEqual(reloaded.identities, written.identities, "inode numbers, sizes, and times survive a reload");
  assert.equal(reloaded.main, "console.log(1)\n");
  assert.equal(reloaded.bigSum, written.bigSum, "the 2.5 MB file reads back intact");
  assert.deepEqual(reloaded.bin, ["tool"], "the placeholder installed on both boots is there once and unchanged");
  console.log(
    `kernel-persistence: reload kept the tree and the placeholder (reboot after ${reloaded.attempts} attempt(s), ${reloaded.waitedMs.toFixed(0)} ms)`
  );

  const unsynced = await page.evaluate(async () => {
    const { writeFile } = globalThis.vk;
    const { sys } = globalThis.held;
    await writeFile(sys, "/workspace/app/timed.txt", new TextEncoder().encode("timer"));
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await writeFile(sys, "/workspace/app/unhooked.txt", new TextEncoder().encode("no pagehide"));
    return true;
  });
  assert.equal(unsynced, true);
  await page.reload({ waitUntil: "load" });
  await installHelpers(page);
  const hooked = await page.evaluate(async (project) => {
    const { bootRetrying, exists, writeFile } = globalThis.vk;
    const { client, sys, failure } = await bootRetrying(project, 5000);
    if (failure !== undefined) throw new Error(`boot after the second reload failed: ${failure}`);
    const out = {
      timed: await exists(sys, "/workspace/app/timed.txt"),
      unhooked: await exists(sys, "/workspace/app/unhooked.txt")
    };
    client.syncOnPageHide();
    await writeFile(sys, "/workspace/app/late.txt", new TextEncoder().encode("pagehide"));
    return out;
  }, project);
  assert.equal(hooked.timed, true, "a write left uncommitted is committed by the timer within 1.6 s");
  await page.reload({ waitUntil: "load" });
  await installHelpers(page);
  const late = await page.evaluate(async (project) => {
    const { bootRetrying, exists } = globalThis.vk;
    const { client, worker, sys, failure } = await bootRetrying(project, 5000);
    if (failure !== undefined) throw new Error(`boot after the third reload failed: ${failure}`);
    const survived = await exists(sys, "/workspace/app/late.txt");
    await client.stop();
    worker.terminate();
    const { removeOpfsProject } = await import("/packages/browser-host/src/storage-opfs/opfs-directory.ts");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await removeOpfsProject(project);
    return survived;
  }, project);
  console.log(
    `kernel-persistence: the commit timer kept an unsynced write; a write just before reload ${hooked.unhooked ? "survived" : "was lost"} without a pagehide sync and ${late ? "survived" : "was lost"} with one`
  );
  await page.close();
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
