/**
 * How the virtual kernel copes with a Project near the size limit (issue #37): a saved Project of
 * BULK_FILES generated files and BULK_BYTES bytes opens in the Studio, the terminal starts the
 * kernel, which copies every file into its OPFS-backed /workspace, then one editor edit is pushed
 * to the kernel. Reports how long each step took and the memory the page and the kernel held, in
 * a Chrome profile on disk (OPFS at its real speed).
 *
 *   node --experimental-strip-types test/runtime/kernel-sync-bench.ts
 */
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";

import {
  buildFixture,
  openTerminal,
  profileContext,
  SCRATCH,
  startServer,
  studioReady
} from "./kernel-terminal-harness.ts";

const BULK_FILES = Number(process.env["BULK_FILES"] ?? "2000");
const BULK_BYTES = Number(process.env["BULK_BYTES"] ?? String(100 * 1024 * 1024));
const PROJECT = "0199ee6c-c777-7000-8000-00000000c0b2";
const EDITED = "packages/pkg-0/src/file-0000.ts";

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const profile = path.join(SCRATCH, "profiles", "kernel-sync-bench");
fs.rmSync(profile, { recursive: true, force: true });
const { context, close } = await profileContext(profile);
try {
  const page = await context.newPage();
  const navigated = Date.now();
  await page.goto(`${server.origin}/?project=${PROJECT}&bulkFiles=${BULK_FILES}&bulkBytes=${BULK_BYTES}`);
  await studioReady(page);
  const openMs = Date.now() - navigated;

  const kernelStarted = Date.now();
  await openTerminal(page);
  await page.waitForFunction(() => window.__kernelJourney.kernel?.getState().status === "ready", undefined, {
    timeout: 600_000,
    polling: 100
  });
  const kernelMs = Date.now() - kernelStarted;
  const navigationToKernelMs = Date.now() - navigated;
  const inKernel = await page.evaluate(async (file) => {
    const workbench = window.__kernelJourney.kernel?.workbench;
    if (workbench === undefined) throw new Error("no workbench");
    const listed = (await workbench.listTree("/workspace")).filter((entry) => entry.kind === "file").length;
    const bytes = await workbench.readFile(`/workspace/${file}`);
    return { listed, edited: bytes === null ? 0 : bytes.byteLength };
  }, EDITED);
  assert.ok(inKernel.listed >= BULK_FILES, `the kernel holds ${inKernel.listed} files`);

  // An editor edit reaches the kernel through the workspace poll.
  const pushStarted = Date.now();
  await page.evaluate((file) => {
    const adapter = window.__kernelJourney.adapter;
    if (adapter === undefined) throw new Error("no adapter");
    adapter.workspace.writeText(file, `${adapter.workspace.readText(file)}// pushed\n`);
  }, EDITED);
  await page.waitForFunction(
    async (file) => {
      const bytes = await window.__kernelJourney.kernel?.workbench?.readFile(`/workspace/${file}`);
      return bytes !== null && bytes !== undefined && new TextDecoder().decode(bytes).endsWith("// pushed\n");
    },
    EDITED,
    { timeout: 120_000, polling: 50 }
  );
  const pushMs = Date.now() - pushStarted;

  await page.waitForTimeout(2_000);
  const memory = await page.evaluate(async () => {
    type Breakdown = { bytes: number; attribution: { url: string; scope: string }[] };
    const measured = (
      await (
        performance as unknown as { measureUserAgentSpecificMemory(): Promise<{ breakdown: Breakdown[] }> }
      ).measureUserAgentSpecificMemory()
    ).breakdown;
    const window = measured
      .filter((entry) => entry.attribution.some((owner) => owner.scope === "Window"))
      .reduce((total, entry) => total + entry.bytes, 0);
    return { page: window, all: measured.reduce((total, entry) => total + entry.bytes, 0) };
  });
  const kernelHeap =
    (await page.evaluate(async () => window.__kernelJourney.kernel?.workbench?.kernelHeapBytes())) ?? 0;

  // A reload finds the files in OPFS already and compares both sides before it is ready.
  await page.evaluate(() => window.__kernelJourney.kernel?.workbench?.sync());
  const reloaded = Date.now();
  await page.reload();
  await studioReady(page);
  await openTerminal(page);
  await page.waitForFunction(() => window.__kernelJourney.kernel?.getState().status === "ready", undefined, {
    timeout: 600_000,
    polling: 100
  });
  const reloadToKernelMs = Date.now() - reloaded;
  const mib = (bytes: number) => Math.round(bytes / 1024 / 1024);
  console.log(
    JSON.stringify({
      files: BULK_FILES,
      logicalMiB: mib(BULK_BYTES),
      studioOpenSeconds: openMs / 1000,
      terminalToKernelReadySeconds: kernelMs / 1000,
      navigationToKernelReadySeconds: navigationToKernelMs / 1000,
      reloadToKernelReadySeconds: reloadToKernelMs / 1000,
      filesInKernel: inKernel.listed,
      editToKernelSeconds: pushMs / 1000,
      pageMemoryMiB: mib(memory.page),
      measuredMemoryMiB: mib(memory.all),
      kernelHeapMiB: mib(kernelHeap)
    })
  );
} finally {
  await close();
  await server.close();
}
