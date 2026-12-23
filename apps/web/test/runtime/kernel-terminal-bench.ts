/**
 * What a person waits for with the flag on, in a Chrome profile on disk (OPFS at its real speed):
 * the Studio opening to a shell prompt in a fresh profile and after a reload, the memory an idle
 * session holds, and `vite build` of the smallest project. RUNS fresh profiles (default 5).
 *
 *   node --experimental-strip-types test/runtime/kernel-terminal-bench.ts
 */
import fs from "node:fs";
import path from "node:path";

import type { Page } from "@playwright/test";

import {
  buildFixture,
  openTerminal,
  profileContext,
  SCRATCH,
  seed,
  STANDINS,
  STANDINS_PATH,
  startServer,
  studioReady,
  summarize
} from "./kernel-terminal-harness.ts";
import { followTerminal, type, until } from "./kernel-terminal-harness.ts";

const RUNS = Number(process.env["RUNS"] ?? "5");
const VITE_PROJECT = process.env["VK_VITE_PROJECT"] ?? path.join(SCRATCH, "vite-proj");
const PROJECT = "0199ee6c-c777-7000-8000-00000000c0b1";

type Opening = { readonly toKernelMs: number; readonly toPromptMs: number; readonly fromNavigationMs: number };

/** From the moment the Studio shows the project (terminal opened then) to the kernel being ready and to the prompt. */
async function timeOpening(page: Page): Promise<Opening> {
  await studioReady(page);
  const start = await page.evaluate(() => performance.now());
  await openTerminal(page);
  const marks = await page.evaluate(
    () =>
      new Promise<{ kernel: number; prompt: number }>((resolve) => {
        let kernel = 0;
        const tick = () => {
          if (kernel === 0 && window.__kernelJourney.kernel?.getState().status === "ready") kernel = performance.now();
          const rows = document.querySelector('[data-terminal-backend="kernel"] .xterm-rows')?.textContent ?? "";
          if (/workspace\$/u.test(rows)) resolve({ kernel: kernel || performance.now(), prompt: performance.now() });
          else requestAnimationFrame(tick);
        };
        tick();
      })
  );
  return {
    toKernelMs: Math.max(0, marks.kernel - start),
    toPromptMs: marks.prompt - start,
    fromNavigationMs: marks.prompt
  };
}

type Memory = {
  readonly page: number;
  readonly kernelWorker: number;
  readonly processWorkers: number;
  readonly moduleHelper: number;
  readonly other: number;
  readonly kernelHeap: number;
};

/**
 * Idle memory of the page and of the kernel's frame. With the kernel on a runtime origin its
 * workers live in another site's process, which the page's own measurement cannot attribute, so
 * the frame is measured from inside and both are summed.
 */
async function idleMemory(page: Page): Promise<Memory> {
  await page.waitForTimeout(3_000);
  const runtime = page.frames().find((frame) => frame.url().includes("/kernel-runtime/frame.html"));
  const inFrame = runtime === undefined ? undefined : await runtime.evaluate(measure);
  const inPage = await page.evaluate(measure);
  const kernelHeap =
    (await page.evaluate(async () => window.__kernelJourney.kernel?.workbench?.kernelHeapBytes())) ?? 0;
  const add = (key: keyof Omit<Memory, "kernelHeap">) => inPage[key] + (inFrame?.[key] ?? 0);
  return {
    page: inPage.page,
    kernelWorker: add("kernelWorker"),
    processWorkers: add("processWorkers"),
    moduleHelper: add("moduleHelper"),
    other: add("other") + (inFrame?.page ?? 0),
    kernelHeap
  };
}

function measure(): Promise<Omit<Memory, "kernelHeap">> {
  return (async () => {
    type Breakdown = { bytes: number; attribution: { url: string; scope: string }[] };
    const measured = (
      await (
        performance as unknown as { measureUserAgentSpecificMemory(): Promise<{ breakdown: Breakdown[] }> }
      ).measureUserAgentSpecificMemory()
    ).breakdown;
    const sum = (test: (url: string, scope: string) => boolean) =>
      measured
        .filter((entry) => entry.attribution.some((owner) => test(owner.url, owner.scope)))
        .reduce((total, entry) => total + entry.bytes, 0);
    const kernelWorker = sum((url) => url.includes("/kernel-worker.js"));
    const processWorkers = sum((url) => url.includes("/kernel-runtime/") && url.includes("/process-worker.js"));
    const moduleHelper = sum((url) => url.includes("/module-helper.js"));
    const page = sum((_url, scope) => scope === "Window");
    const all = measured.reduce((total, entry) => total + entry.bytes, 0);
    return {
      page,
      kernelWorker,
      processWorkers,
      moduleHelper,
      other: all - page - kernelWorker - processWorkers - moduleHelper
    };
  })();
}

/** Key down in xterm's textarea to the echoed character painted in its rows, per keystroke. */
async function echoLatencies(page: Page, count = 20): Promise<number[]> {
  await followTerminal(page);
  await page.locator('[data-terminal-backend="kernel"] .xterm-helper-textarea').focus();
  const samples: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const char = "abcdefghijklmnopqrstuvwxyz"[index % 26] ?? "a";
    const waiting = page.evaluate(
      (expected) =>
        new Promise<number>((resolve) => {
          const rows = document.querySelector('[data-terminal-backend="kernel"] .xterm-rows');
          const textarea = document.querySelector<HTMLTextAreaElement>(
            '[data-terminal-backend="kernel"] .xterm-helper-textarea'
          );
          const before = (rows?.textContent ?? "").split(expected).length;
          let down = 0;
          textarea?.addEventListener(
            "keydown",
            () => {
              down = performance.now();
            },
            { once: true, capture: true }
          );
          const tick = () => {
            if (down > 0 && (rows?.textContent ?? "").split(expected).length > before)
              requestAnimationFrame(() => resolve(performance.now() - down));
            else requestAnimationFrame(tick);
          };
          tick();
        }),
      char
    );
    await page.waitForTimeout(30);
    await page.keyboard.press(char);
    samples.push(await waiting);
  }
  await page.keyboard.press("Control+U");
  return samples;
}

const mb = (bytes: number) => bytes / 1e6;
const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const cold: Opening[] = [];
const reloaded: Opening[] = [];
const memory: Memory[] = [];
const builds: number[] = [];
const echoes: number[] = [];
const hasVite = fs.existsSync(path.join(VITE_PROJECT, "node_modules/@rolldown/binding-wasm32-wasi/package.json"));
try {
  for (let run = 0; run < RUNS; run += 1) {
    const profile = path.join(SCRATCH, "profiles", `bench-${run}`);
    fs.rmSync(profile, { recursive: true, force: true });
    const { context, close } = await profileContext(profile);
    try {
      const page = await context.newPage();
      await page.goto(`${server.origin}/?project=${PROJECT}`);
      cold.push(await timeOpening(page));
      memory.push(await idleMemory(page));
      await page.evaluate(() => window.__kernelJourney.kernel?.workbench?.sync());
      await page.reload();
      reloaded.push(await timeOpening(page));
      echoes.push(...(await echoLatencies(page)));
      if (hasVite) {
        await followTerminal(page);
        await seed(page, path.join(VITE_PROJECT, "node_modules"), "/workspace/node_modules");
        await page.evaluate(
          async ([file, text]) =>
            window.__kernelJourney.kernel?.workbench?.writeFile(file, new TextEncoder().encode(text)),
          [STANDINS_PATH, STANDINS] as const
        );
        const started = Date.now();
        const mark = await type(page, `rm -rf dist; NODE_OPTIONS="-r ${STANDINS_PATH}" node_modules/.bin/vite build`);
        await until(page, mark, /built in [\d.]+\s*m?s/u, 300_000);
        builds.push(Date.now() - started);
      }
      console.log(
        `  run ${run + 1}: cold ${cold.at(-1)?.toPromptMs.toFixed(0)} ms, reload ${reloaded.at(-1)?.toPromptMs.toFixed(0)} ms, idle ${mb(Object.values(memory.at(-1) ?? {}).reduce((a, b) => a + b, 0) - (memory.at(-1)?.kernelHeap ?? 0)).toFixed(0)} MB, vite build ${builds.at(-1) ?? "-"} ms`
      );
    } finally {
      await close();
    }
  }
} finally {
  await server.close();
}
console.log(
  `terminal open to first prompt, fresh profile: ${summarize(cold.map((sample) => sample.toPromptMs))}; of which to kernel ready: ${summarize(cold.map((sample) => sample.toKernelMs))}; navigation to prompt: ${summarize(cold.map((sample) => sample.fromNavigationMs))}`
);
console.log(
  `terminal open to first prompt, after reload: ${summarize(reloaded.map((sample) => sample.toPromptMs))}; of which to kernel ready: ${summarize(reloaded.map((sample) => sample.toKernelMs))}; navigation to prompt: ${summarize(reloaded.map((sample) => sample.fromNavigationMs))}`
);
for (const key of ["page", "kernelWorker", "processWorkers", "moduleHelper", "other", "kernelHeap"] as const) {
  console.log(
    `idle memory ${key}: ${summarize(
      memory.map((sample) => mb(sample[key])),
      "MB"
    )}`
  );
}
console.log(`keystroke to echo painted: ${summarize(echoes)}`);
if (builds.length > 0) console.log(`vite build, Enter to prompt: ${summarize(builds)}`);
