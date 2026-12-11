/**
 * What a person waits for in the Studio's preview pane on the virtual kernel, in fresh Chrome
 * profiles on disk: the React fixture's dev page from its server listening to rendered (cold:
 * the preview origin's service worker registers first), a reload from the pane's button (warm),
 * and an edit in the editor to the DOM change through Vite's HMR. RUNS profiles (default 5).
 *
 *   VK_VITE_REACT=<React fixture with node_modules> node --experimental-strip-types test/runtime/kernel-preview-bench.ts
 */
import fs from "node:fs";
import path from "node:path";

import { buildFixture, followTerminal, kernelScreen, openInStudio, openTerminal, paneFrame, profileContext, SCRATCH, seed, STANDINS, STANDINS_PATH, startServer, studioReady, summarize, waitForPrompt, workspaceText } from "./kernel-terminal-harness.ts";

const REACT_FIXTURE = process.env["VK_VITE_REACT"] ?? "/private/tmp/claude-501/s/683499648818/scratchpad/vk-node-wasi/vite-react";
if (!fs.existsSync(path.join(REACT_FIXTURE, "node_modules/@rolldown/binding-wasm32-wasi/package.json"))) {
  console.log(`kernel preview bench skipped: no React fixture with node_modules under ${REACT_FIXTURE}`);
  process.exit(0);
}
const { appText, label, messagePath, PROJECT, REACT, startDevServer, writeSources } = await import("./kernel-preview-harness.ts");

const RUNS = Number(process.env["RUNS"] ?? "5");
const EDITS = 5;
const cold: number[] = [];
const warm: number[] = [];
const hmr: number[] = [];
const toWorkspace: number[] = [];
const toKernel: number[] = [];
const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
try {
  for (let run = 0; run < RUNS; run += 1) {
    const profile = path.join(SCRATCH, "profiles", `preview-bench-${run}`);
    fs.rmSync(profile, { recursive: true, force: true });
    const { context, close } = await profileContext(profile);
    try {
      const page = await context.newPage();
      await page.goto(`${server.origin}/?preview=on&project=${PROJECT}`);
      await studioReady(page);
      await openTerminal(page);
      await kernelScreen(page);
      await followTerminal(page);
      await waitForPrompt(page);
      await writeSources(page);
      await seed(page, path.join(REACT, "node_modules"), "/workspace/node_modules");
      await page.evaluate(([file, text]) => window.__kernelJourney.kernel?.workbench?.writeFile(file, new TextEncoder().encode(text)), [STANDINS_PATH, STANDINS] as const);
      await startDevServer(page);
      const listening = Date.now();
      const frame = await paneFrame(page);
      await appText(frame, `${label}:1`);
      cold.push(Date.now() - listening);
      for (let reload = 0; reload < 3; reload += 1) {
        await frame.evaluate(() => Reflect.set(globalThis, "__beforeReload", true));
        const clicked = Date.now();
        await page.getByRole("button", { name: "미리보기 새로고침" }).click();
        await frame.waitForFunction((text) => Reflect.get(globalThis, "__beforeReload") === undefined && document.querySelector("#app")?.textContent === text, `${label}:1`, { polling: "raf", timeout: 60_000 });
        warm.push(Date.now() - clicked);
      }
      await openInStudio(page, messagePath);
      for (let edit = 0; edit < EDITS; edit += 1) {
        const next = `v${run}${edit}`;
        const expected = `${next}:1`;
        const changed = frame.waitForFunction((text) => document.querySelector("#app")?.textContent === text, expected, { polling: "raf", timeout: 60_000 });
        await page.keyboard.press("ControlOrMeta+A");
        const marks = page.evaluate(async ([file, text]) => {
          const started = performance.now();
          let workspace = 0;
          for (;;) {
            if (workspace === 0 && window.__kernelJourney.adapter?.workspace.readText(file)?.includes(text)) workspace = performance.now() - started;
            const kernel = new TextDecoder().decode((await window.__kernelJourney.kernel?.workbench?.readFile(`/workspace/${file}`)) ?? new Uint8Array());
            if (kernel.includes(text)) return { workspace, kernel: performance.now() - started };
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }, [messagePath, next] as const);
        const typed = Date.now();
        await page.keyboard.insertText(`export const label = "${next}";\n`);
        await changed;
        hmr.push(Date.now() - typed);
        const split = await marks;
        toWorkspace.push(split.workspace);
        toKernel.push(split.kernel);
        await workspaceText(page, messagePath, (text) => text.includes(next));
        await new Promise((resolve) => setTimeout(resolve, 1_100));
      }
      console.log(`  run ${run + 1}: cold ${cold.at(-1)} ms, warm ${warm.slice(-3).join("/")} ms, HMR ${hmr.slice(-EDITS).join("/")} ms`);
    } finally {
      await close();
    }
  }
} finally {
  await server.close();
}
console.log(`dev page in the pane, server listening to rendered (cold, fresh profile): ${summarize(cold)}`);
console.log(`dev page reload from the pane's button to rendered (warm): ${summarize(warm)}`);
console.log(`an edit pasted into the editor to the DOM change through HMR: ${summarize(hmr)}; of which to the workspace: ${summarize(toWorkspace)}; to the kernel's file: ${summarize(toKernel)}`);
