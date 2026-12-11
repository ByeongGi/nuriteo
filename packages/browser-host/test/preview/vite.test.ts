/**
 * Real servers from npm in the preview, in Chrome: `sirv` serving a built app, and Vite's dev
 * server for the smallest project and the React fixture, rendered in preview iframes. Vite's
 * client opens its HMR WebSocket through the preview's shim; an edit to the React fixture's
 * `message.js` updates the page without a reload and keeps its state, a syntax error shows
 * Vite's overlay, and fixing it recovers. Missing fixtures are skipped:
 *
 *   VK_VITE_PROJECT=<smallest project> VK_VITE_REACT=<React fixture> VK_SIRV_APP=<dir with node_modules/sirv and dist/> node packages/browser-host/test/preview/vite.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Frame, Page } from "@playwright/test";

import { loadTree } from "../../../module-loader/test/browser/harness.ts";
import { check } from "../../../module-loader/test/report.ts";
import { openPreviewSession } from "./harness.ts";

const SCRATCH = "/private/tmp/claude-501/s/683499648818/scratchpad";
const SMALLEST = process.env["VK_VITE_PROJECT"] ?? `${SCRATCH}/vk-node-wasi/vite-proj`;
const REACT = process.env["VK_VITE_REACT"] ?? `${SCRATCH}/vk-node-wasi/vite-react`;
const SIRV = process.env["VK_SIRV_APP"] ?? `${SCRATCH}/vk-preview/sirv-app`;
const VITE = "node_modules/vite/bin/vite.js";
const STANDINS = "/workspace/vk-standins.cjs";
/** node:http2 loads a binding the node layer lacks; Vite loads it at start and a dev server over http/1.1 never uses it. */
const STANDIN_SOURCE = `
const Module = require("node:module");
const unavailable = () => { throw new Error("http2 is a stand-in in this test"); };
const http2 = { constants: {}, createServer: unavailable, createSecureServer: unavailable, connect: unavailable };
const load = Module._load;
Module._load = function (request, ...rest) { return request === "node:http2" || request === "http2" ? http2 : Reflect.apply(load, this, [request, ...rest]); };
`;
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ENTRY = /<script[^>]*type="module"[^>]*src="([^"]+)"/;

const hasVite = (dir: string): boolean => fs.existsSync(path.join(dir, "node_modules/@rolldown/binding-wasm32-wasi/package.json"));
const entryOf = (dir: string): string => {
  const entry = ENTRY.exec(fs.readFileSync(path.join(dir, "index.html"), "utf8"))?.[1];
  if (entry === undefined) throw new Error(`${dir}/index.html loads no module script`);
  return entry;
};

async function devServer(page: Page, mount: string, port: number, host?: string): Promise<number> {
  const argv = ["-r", STANDINS, VITE, "--port", String(port), "--strictPort", ...(host === undefined ? [] : ["--host", host])];
  return page.evaluate(([args, cwd, log]) => window.vk.spawnNode(args, { cwd, log }), [argv, mount, `/tmp/vite-${port}.log`] as const);
}

/** Resolves with the wall-clock time `selector`'s text first matches `pattern` in `frame`, watched from inside it. */
function textChange(frame: Frame, selector: string, pattern: string): Promise<number> {
  return frame.evaluate(
    ([sel, source]) =>
      new Promise<number>((resolve) => {
        const matches = (): boolean => new RegExp(source).test(document.querySelector(sel)?.textContent ?? "");
        if (matches()) return resolve(Date.now());
        const observer = new MutationObserver(() => {
          if (!matches()) return;
          observer.disconnect();
          resolve(Date.now());
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      }),
    [selector, pattern] as const
  );
}

const session = await openPreviewSession();
const { page } = session;
const logs: string[] = [];
try {
  if (fs.existsSync(path.join(SIRV, "node_modules/sirv")) && fs.existsSync(path.join(SIRV, "dist/index.html"))) {
    await loadTree(page, SIRV, "/workspace/sirv-app");
    logs.push("/tmp/sirv.log");
    await page.evaluate(() =>
      window.vk.spawnNode(["-e", "require('node:http').createServer(require('sirv')('dist', { etag: true })).listen(4000)"], { cwd: "/workspace/sirv-app", log: "/tmp/sirv.log" })
    );
    await page.evaluate(() => window.preview.open(4000));
    const frame = await session.frame(4000);
    await frame.waitForSelector("#app", { polling: 100, timeout: 60_000 });
    const text = await frame.textContent("#app");
    const asset = await frame.evaluate(async () => {
      const script = document.querySelector<HTMLScriptElement>("script[type=module][src*=assets]")!.src;
      const first = await fetch(script);
      const etag = first.headers.get("etag");
      const second = await fetch(script, { headers: { "if-none-match": etag ?? "" } });
      return { type: first.headers.get("content-type"), length: (await first.arrayBuffer()).byteLength, etag, revalidated: second.status };
    });
    const builtScript = /src="([^"]+\.js)"/.exec(fs.readFileSync(path.join(SIRV, "dist/index.html"), "utf8"))?.[1] ?? "";
    assert.equal(asset.length, fs.statSync(path.join(SIRV, "dist", builtScript)).size, "the built script arrives whole");
    assert.equal(asset.revalidated, 304);
    check(`sirv serves the built React app: it renders "${text}", ${builtScript} arrives whole as ${asset.type}, and revalidates with 304`);
  } else console.log(`  skip sirv: no node_modules/sirv and dist/ under ${SIRV}`);

  await page.evaluate(([file, text]) => window.vk.write(file, text), [STANDINS, STANDIN_SOURCE] as const);

  if (hasVite(SMALLEST)) {
    const mount = `/workspace/${path.basename(SMALLEST)}`;
    await loadTree(page, SMALLEST, mount);
    logs.push("/tmp/vite-5174.log");
    await devServer(page, mount, 5174);
    await page.evaluate(() => window.preview.open(5174));
    const frame = await session.frame(5174);
    await frame.waitForFunction(() => document.querySelector("#app")?.textContent === "hello from vite", undefined, { polling: 100, timeout: 120_000 });
    await frame.waitForFunction(() => Reflect.get(globalThis, "__vite_is_modern_browser") !== undefined || document.querySelector("script[src='/@vite/client']") !== null, undefined, { polling: 100, timeout: 10_000 });
    const entry = entryOf(SMALLEST);
    const source = fs.readFileSync(path.join(SMALLEST, entry), "utf8");
    await frame.evaluate(() => Reflect.set(globalThis, "__before", true));
    await page.evaluate(([file, text]) => window.vk.write(file, text), [`${mount}${entry}`, source.replace("hello from vite", "edited by the test")] as const);
    await frame.waitForFunction(() => document.querySelector("#app")?.textContent === "edited by the test", undefined, { polling: 100, timeout: 60_000 });
    assert.equal(await frame.evaluate(() => Reflect.get(globalThis, "__before")), undefined, "an edit to a module without an HMR boundary reloads the page");
    check(`smallest project: Vite's dev server on localhost renders in the preview, and an edit to ${entry} reloads it over the HMR WebSocket`);
  } else console.log(`  skip smallest project: no Rolldown wasm binding under ${SMALLEST}`);

  if (hasVite(REACT)) {
    const mount = `/workspace/${path.basename(REACT)}`;
    await loadTree(page, REACT, mount);
    logs.push("/tmp/vite-5173.log");
    await devServer(page, mount, 5173, "127.0.0.1");
    await page.evaluate(() => window.preview.open(5173));
    const frame = await session.frame(5173);
    const message = path.join(path.dirname(entryOf(REACT)), "message.js");
    const original = fs.readFileSync(path.join(REACT, message), "utf8");
    const label = /label = "([^"]+)"/.exec(original)?.[1] ?? "";
    await frame.waitForFunction((expected) => document.querySelector("#app")?.textContent === expected, `${label}:1`, { polling: 100, timeout: 120_000 });
    check(`React fixture: Vite's dev server renders "${label}:1" in the preview`);

    await frame.evaluate(() => {
      Reflect.set(globalThis, "__noReload", true);
      (Reflect.get(globalThis, "__fixtureState") as { count: number }).count = 7;
    });
    const sent = Date.now();
    const updated = textChange(frame, "#app", "^beta:7$");
    await page.evaluate(([file, text]) => window.vk.write(file, text), [`${mount}${message}`, original.replace(`"${label}"`, '"beta"')] as const);
    const landed = await updated;
    assert.equal(await frame.evaluate(() => Reflect.get(globalThis, "__noReload")), true, "the page was not reloaded");
    check(`React fixture: an edit to ${message} re-renders "beta:7" through HMR in ${landed - sent} ms, state kept and no reload`);

    // A plain .js module is served untransformed even when it does not parse (host Vite 8 too);
    // JSX goes through the transform, so a JSX syntax error is what Vite reports in its overlay.
    const entry = entryOf(REACT);
    const entrySource = fs.readFileSync(path.join(REACT, entry), "utf8");
    await delay(1_100);
    await page.evaluate(([file, text]) => window.vk.write(file, text), [`${mount}${entry}`, `${entrySource}\nconst broken = <div>;\n`] as const);
    await frame.waitForSelector("vite-error-overlay", { state: "attached", timeout: 30_000 });
    const overlay = await frame.evaluate(() => document.querySelector("vite-error-overlay")?.shadowRoot?.textContent ?? "");
    assert.match(overlay, new RegExp(path.basename(entry).replace(".", "\\.")), "the overlay names the broken file");
    await delay(1_100);
    await page.evaluate(([file, text]) => window.vk.write(file, text), [`${mount}${entry}`, entrySource] as const);
    await frame.waitForFunction(() => document.querySelector("vite-error-overlay") === null && /^beta:\d+$/.test(document.querySelector("#app")?.textContent ?? ""), undefined, { polling: 100, timeout: 60_000 });
    check(`React fixture: a JSX syntax error in ${entry} shows Vite's overlay naming it, and fixing it renders the app again`);
    await page.evaluate(([file, text]) => window.vk.write(file, text), [`${mount}${message}`, original] as const);
  } else console.log(`  skip React fixture: no Rolldown wasm binding under ${REACT}`);
} catch (error) {
  console.log(session.console.join("\n"));
  for (const frame of page.frames()) console.log(`--- frame ${frame.url()}: ${await frame.evaluate(() => document.body?.innerText.slice(0, 300)).catch(String)}`);
  for (const log of logs) console.log(`--- ${log}\n${await page.evaluate((file) => window.vk.readText(file), log).catch(() => "")}`);
  throw error;
} finally {
  await session.close();
}
