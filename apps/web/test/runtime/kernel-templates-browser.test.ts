/**
 * Each product template, as a person starts it in the Studio on the virtual kernel: a new project
 * with no saved content opens on the template's kernel variant (kernel-starter.ts), the preview
 * pane's run button runs `npm install && npm run dev` in the Studio terminal, and the template's own
 * page shows in the pane. A Playwright route stands in for registry.npmjs.org, serving the
 * template's pinned tarballs (tests/fixtures/vite-react-kernel and tests/fixtures/next-app, whose
 * package.json the templates' kernel manifests match, kernel-starter.test.ts) from a local fake
 * registry, so nothing reaches the internet. Fails, naming `pnpm fetch:test-inputs`, when a pinned
 * tarball is missing.
 *
 *   node --experimental-strip-types test/runtime/kernel-templates-browser.test.ts [vite-react|next-app]
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";

import { getProjectTemplate } from "@nuriteo/browser-host/templates";

import { startFakeRegistry } from "../../../../packages/module-loader/test/browser/npm-registry.ts";
import { NEXT_FIXTURE, requirePins } from "../../../../packages/module-loader/test/browser/test-inputs.ts";
import { kernelStarterFiles } from "../../src/runtime/kernel/kernel-starter.ts";
import type { RuntimeStarterTemplate } from "../../src/runtime/runtime-adapter.ts";
import { buildFixture, followTerminal, kernelScreen, openTerminal, paneFrame, profileContext, SCRATCH, screen, startServer, type, until, waitForPrompt } from "./kernel-terminal-harness.ts";

const NPM = "https://registry.npmjs.org/";
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line no-control-regex
const plain = (text: string): string => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, "");

type Case = {
  readonly template: RuntimeStarterTemplate;
  readonly project: string;
  /** The fixture whose tarballs.json pins every package the template's kernel manifest installs. */
  readonly pins: string;
  /** What the dev server prints once it serves. */
  readonly ready: RegExp;
  /** The template's page heading, from its own sources. */
  readonly heading: string;
};

const CASES: readonly Case[] = [
  { template: "vite-react", project: "0199ee6c-c777-7000-8000-00000000c0a1", pins: path.resolve(NEXT_FIXTURE, "../vite-react-kernel"), ready: /Local:\s+http:\/\/127\.0\.0\.1:\d+/u, heading: "Vite + React + TS" },
  { template: "next-app", project: "0199ee6c-c777-7000-8000-00000000c0a2", pins: NEXT_FIXTURE, ready: /Ready in/u, heading: "Next.js" }
];
const only = process.argv[2];
const selected = CASES.filter((entry) => only === undefined || entry.template === only);
assert.ok(selected.length > 0, `unknown template ${only}; expected one of ${CASES.map((entry) => entry.template).join(", ")}`);

let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
try {
  for (const entry of selected) await runTemplate(entry);
} finally {
  await server.close();
}
console.log(`kernel templates browser test ok (${checks} checks)`);

async function runTemplate({ template, project, pins, ready, heading }: Case): Promise<void> {
  const registry = await startFakeRegistry("registry.localhost", requirePins(pins));
  /** The fake registry's answer for `pathname`, with its own origin in packuments replaced by npm's. */
  const fromRegistry = (pathname: string): Promise<{ readonly status: number; readonly type: string; readonly body: Buffer }> =>
    new Promise((resolve, reject) => {
      https
        .get(new URL(pathname.slice(1), registry.url), { rejectUnauthorized: false }, (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const contentType = String(response.headers["content-type"] ?? "application/octet-stream");
            const body = Buffer.concat(chunks);
            resolve({ status: response.statusCode ?? 502, type: contentType, body: contentType.startsWith("application/json") ? Buffer.from(body.toString("utf8").replaceAll(registry.url, NPM)) : body });
          });
        })
        .on("error", reject);
    });
  const profile = path.join(SCRATCH, "profiles", `template-${template}`);
  fs.rmSync(profile, { recursive: true, force: true });
  const browser = await profileContext(profile);
  const outbound: string[] = [];
  try {
    await browser.context.route(/^https?:\/\/(?!127\.0\.0\.1[:/])(?![^/]*localhost[:/])/u, async (route) => {
      const request = route.request();
      outbound.push(`${request.method()} ${request.url()}`);
      const url = new URL(request.url());
      if (url.origin !== new URL(NPM).origin || request.method() !== "GET") return route.abort();
      const answer = await fromRegistry(url.pathname);
      await route.fulfill({ status: answer.status, headers: { "access-control-allow-origin": "*", "content-type": answer.type }, body: answer.body });
    });
    const page = await browser.context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${server.origin}/?preview=on&template=${template}&project=${project}`);

    // A new project opens on the template's kernel variant: package.json is the kernel manifest, no pnpm lockfile.
    const tree = page.getByRole("navigation", { name: "프로젝트 파일" });
    await tree.getByRole("button", { name: "package.json", exact: true }).waitFor({ timeout: 60_000 }).catch(async (error: unknown) => {
      throw new Error(`the Studio did not open the ${template} template:\n${(await page.locator("body").innerText()).slice(0, 2000)}`, { cause: error });
    });
    await openTerminal(page);
    await kernelScreen(page);
    await followTerminal(page);
    await waitForPrompt(page);
    const starter = kernelStarterFiles(template);
    const kernelText = (file: string): Promise<string | null> => page.evaluate(async (at) => {
      const bytes = await window.__kernelJourney.kernel?.workbench?.readFile(at);
      return bytes === undefined || bytes === null ? null : new TextDecoder().decode(bytes);
    }, file);
    for (const started = Date.now(); (await kernelText("/workspace/package.json")) !== new TextDecoder().decode(starter.find((file) => file.path === "package.json")?.bytes); await delay(100)) {
      if (Date.now() - started > 30_000) throw new Error(`the kernel's package.json is not the ${template} kernel manifest: ${await kernelText("/workspace/package.json")}`);
    }
    for (const file of starter) assert.equal(await kernelText(`/workspace/${file.path}`), new TextDecoder().decode(file.bytes), `${template}: /workspace/${file.path} is the starter's`);
    assert.equal(await kernelText("/workspace/pnpm-lock.yaml"), null, `${template}: no pnpm lockfile in the kernel`);
    assert.ok(getProjectTemplate(template).files.some((file) => file.path === "pnpm-lock.yaml"), "the shipped template keeps its lockfile for the kernel-off runtime");
    check(`${template}: a new project opens on the template's kernel variant (${starter.length} files, no pnpm lockfile) in the kernel's /workspace`);

    const starting = (await screen(page)).length;
    await page.getByRole("button", { name: "미리보기 실행" }).click();
    const output = async (): Promise<string> => plain((await screen(page)).slice(starting));
    for (const started = Date.now(); !/added \d+ packages|npm error/u.test(await output()); await delay(250)) {
      if (Date.now() - started > 900_000) throw new Error(`${template}: the run button's npm install never finished: ${(await output()).slice(-1500)}`);
    }
    const installed = await output();
    assert.doesNotMatch(installed, /npm error/u, installed);
    const lock = JSON.parse((await kernelText("/workspace/package-lock.json")) ?? "{}") as { packages?: Record<string, { version?: string }> };
    const manifest = JSON.parse(new TextDecoder().decode(starter.find((file) => file.path === "package.json")?.bytes)) as { dependencies: Record<string, string> };
    for (const [name, range] of Object.entries(manifest.dependencies)) {
      const version = lock.packages?.[`node_modules/${name}`]?.version;
      assert.ok(version !== undefined && (range === version || !/^\d/u.test(range)), `${template}: the lockfile has ${name}@${range} (${version})`);
    }
    check(`${template}: the run button installs the template with the kernel's npm: ${/added \d+ packages[^\r\n]*/u.exec(installed)?.[0]}`);

    for (const started = Date.now(); !ready.test(await output()); await delay(250)) {
      if (Date.now() - started > 600_000 || /npm error|ERR!/u.test(await output())) throw new Error(`${template}: npm run dev never served: ${(await output()).slice(-1500)}`);
    }
    check(`${template}: npm run dev starts the template's dev server`);

    const frame = await paneFrame(page);
    await frame.waitForFunction((text) => document.querySelector("h1")?.textContent === text, heading, { polling: 200, timeout: 600_000 }).catch(async (error: unknown) => {
      const saved = path.join(SCRATCH, `template-${template}-terminal.txt`);
      fs.writeFileSync(saved, plain(await screen(page)));
      throw new Error(`${template}: the pane never showed "${heading}": ${await frame.evaluate(() => document.body?.innerText.slice(0, 600)).catch(String)}\nterminal in ${saved}`, { cause: error });
    });
    if (template === "vite-react") {
      // The counter starts at 1; a click proves React hydrated the template's App.
      await frame.waitForFunction(() => {
        document.querySelector<HTMLButtonElement>(".card button")?.click();
        return /:[2-9]\d*$/u.test(document.querySelector(".card button")?.textContent ?? "");
      }, undefined, { polling: 250, timeout: 120_000 });
    } else {
      await frame.click('a[href="/about"]');
      await frame.waitForFunction(() => document.querySelector("h1")?.textContent === "About", undefined, { polling: 200, timeout: 300_000 });
    }
    check(`${template}: the preview pane shows the template's page and it responds (${template === "vite-react" ? "React counter" : "App Router link to /about"})`);

    await page.locator('[data-terminal-backend="kernel"] .xterm-helper-textarea').focus();
    await page.keyboard.press("Control+C");
    await until(page, await type(page, "echo dev stopped"), /\r\ndev stopped\r\n/u, 30_000);
    const elsewhere = outbound.filter((request) => !request.startsWith(`GET ${NPM}`));
    assert.deepEqual(elsewhere, [], `${template}: only GETs to registry.npmjs.org left the kernel`);
    assert.deepEqual(pageErrors, []);
    check(`${template}: Ctrl-C stops the dev server; ${outbound.length} requests left the kernel, all GETs to registry.npmjs.org (served by the test)`);
  } finally {
    await browser.close();
    await registry.close();
  }
}
