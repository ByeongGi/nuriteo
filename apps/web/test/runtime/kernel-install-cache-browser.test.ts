/**
 * The shared package cache and install snapshots (docs/design/virtual-kernel.md 9.4 and 10.6), as
 * a person meets them in one Chrome profile. Project A is a new project from a template: the run
 * button installs it and the registry serves every tarball. Project B, a second new project from
 * the same template on another runtime origin, installs with no tarball from the registry (the
 * shared cache answers), only metadata. B reopened runs its dev server without npm install (the
 * snapshot's key still matches), and with node_modules deleted it comes back from the snapshot,
 * again without npm. "패키지 캐시 지우기" empties the shared cache, and the next install fetches
 * tarballs from the registry again. A Playwright route stands in for registry.npmjs.org with the
 * template's pinned tarballs, as in kernel-templates-browser.test.ts, and counts what reaches it.
 * Prints each phase's times: the numbers in design 12.9.
 *
 *   node --experimental-strip-types test/runtime/kernel-install-cache-browser.test.ts [vite-react|next-app] [--latency <ms>]
 *
 * `--latency` delays each registry answer, for numbers closer to a real registry's round trips.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";

import type { Page } from "@playwright/test";

import { startFakeRegistry } from "../../../../packages/module-loader/test/browser/npm-registry.ts";
import { NEXT_FIXTURE, requirePins } from "../../../../packages/module-loader/test/browser/test-inputs.ts";
import {
  buildFixture,
  followTerminal,
  kernelScreen,
  openTerminal,
  profileContext,
  SCRATCH,
  screen,
  startServer,
  type,
  until,
  waitForPrompt
} from "./kernel-terminal-harness.ts";

const NPM = "https://registry.npmjs.org/";
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line no-control-regex
const plain = (text: string): string => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, "");

const TEMPLATES = {
  "vite-react": {
    pins: path.resolve(NEXT_FIXTURE, "../vite-react-kernel"),
    ready: /Local:\s+http:\/\/127\.0\.0\.1:\d+/u
  },
  "next-app": { pins: NEXT_FIXTURE, ready: /Ready in/u }
} as const;
const args = process.argv.slice(2);
const template = (args.find((arg) => !arg.startsWith("--") && !/^\d+$/u.test(arg)) ??
  "vite-react") as keyof typeof TEMPLATES;
assert.ok(template in TEMPLATES, `unknown template ${template}`);
const latencyAt = args.indexOf("--latency");
const latencyMs = latencyAt < 0 ? 0 : Number(args[latencyAt + 1]);
const { pins, ready } = TEMPLATES[template];
const PROJECT_A = "0199ee6c-c777-7000-8000-00000000ca01";
const PROJECT_B = "0199ee6c-c777-7000-8000-00000000ca02";
const PROJECT_C = "0199ee6c-c777-7000-8000-00000000ca03";

let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};
const timings: { readonly phase: string; readonly values: Readonly<Record<string, number | string>> }[] = [];

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const registry = await startFakeRegistry("registry.localhost", requirePins(pins));
const profile = path.join(SCRATCH, "profiles", `install-cache-${template}`);
fs.rmSync(profile, { recursive: true, force: true });
const browser = await profileContext(profile);

/** What reached the registry since the last `take`: tarballs (`/-/`) and metadata. */
const registryLog: string[] = [];
const take = (): { readonly tarballs: number; readonly metadata: number; readonly all: readonly string[] } => {
  const all = registryLog.splice(0);
  const tarballs = all.filter((url) => new URL(url).pathname.includes("/-/")).length;
  return { tarballs, metadata: all.length - tarballs, all };
};

const fromRegistry = (
  pathname: string
): Promise<{ readonly status: number; readonly type: string; readonly body: Buffer }> =>
  new Promise((resolve, reject) => {
    https
      .get(new URL(pathname.slice(1), registry.url), { rejectUnauthorized: false }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const contentType = String(response.headers["content-type"] ?? "application/octet-stream");
          const body = Buffer.concat(chunks);
          resolve({
            status: response.statusCode ?? 502,
            type: contentType,
            body: contentType.startsWith("application/json")
              ? Buffer.from(body.toString("utf8").replaceAll(registry.url, NPM))
              : body
          });
        });
      })
      .on("error", reject);
  });

try {
  const outbound: string[] = [];
  await browser.context.route(/^https?:\/\/(?!127\.0\.0\.1[:/])(?![^/]*localhost[:/])/u, async (route) => {
    const request = route.request();
    outbound.push(`${request.method()} ${request.url()}`);
    const url = new URL(request.url());
    if (url.origin !== new URL(NPM).origin || request.method() !== "GET") return route.abort();
    registryLog.push(request.url());
    if (latencyMs > 0) await delay(latencyMs);
    const answer = await fromRegistry(url.pathname);
    await route.fulfill({
      status: answer.status,
      headers: { "access-control-allow-origin": "*", "content-type": answer.type },
      body: answer.body
    });
  });

  /** Opens `project` in a new page; resolves once its kernel terminal shows a prompt, with how long that took. */
  const open = async (project: string): Promise<{ readonly page: Page; readonly bootMs: number }> => {
    const page = await browser.context.newPage();
    const started = performance.now();
    await page.goto(`${server.origin}/?preview=on&template=${template}&project=${project}`);
    await page
      .getByRole("navigation", { name: "프로젝트 파일" })
      .getByRole("button", { name: "package.json", exact: true })
      .waitFor({ timeout: 60_000 });
    await openTerminal(page);
    await kernelScreen(page);
    await followTerminal(page);
    await waitForPrompt(page);
    return { page, bootMs: performance.now() - started };
  };

  /** Presses the run button; resolves once the install step ended and the dev server serves. */
  const run = async (
    page: Page
  ): Promise<{ readonly installed: string; readonly installMs: number; readonly devMs: number }> => {
    const starting = (await screen(page)).length;
    const output = async (): Promise<string> => plain((await screen(page)).slice(starting));
    const started = performance.now();
    await page.getByRole("button", { name: "미리보기 실행" }).click();
    const installStep = /added \d+ packages|설치를 건너뜁니다|되살렸습니다|npm error/u;
    for (; !installStep.test(await output()); await delay(100)) {
      if (performance.now() - started > 900_000)
        throw new Error(`the install step never finished: ${(await output()).slice(-1500)}`);
    }
    const installMs = performance.now() - started;
    for (; !ready.test(await output()); await delay(100)) {
      if (performance.now() - started > 900_000 || /npm error|ERR!/u.test(await output()))
        throw new Error(`npm run dev never served: ${(await output()).slice(-1500)}`);
    }
    const devMs = performance.now() - started;
    const installed = await output();
    await page.locator('[data-terminal-backend="kernel"] .xterm-helper-textarea').focus();
    await page.keyboard.press("Control+C");
    await until(page, await type(page, "echo dev stopped"), /\r\ndev stopped\r\n/u, 60_000);
    return { installed, installMs, devMs };
  };

  const close = async (page: Page): Promise<void> => {
    await page.close({ runBeforeUnload: false });
    // The next page on this project waits for the kernel worker to let go of the project's lock.
    await delay(500);
  };

  // Project A: the first project in a new profile; every tarball comes from the registry.
  const a = await open(PROJECT_A);
  take();
  const aRun = await run(a.page);
  const aSeen = take();
  assert.match(aRun.installed, /added \d+ packages/u);
  assert.match(aRun.installed, /설치 스냅샷 [0-9a-f]{12}을 남겼습니다/u, "the first install leaves a snapshot");
  assert.ok(aSeen.tarballs > 0, "the first project's tarballs came from the registry");
  const packages = Number(/added (\d+) packages/u.exec(aRun.installed)?.[1]);
  timings.push({
    phase: "A: first project, new profile",
    values: {
      boot: a.bootMs,
      install: aRun.installMs,
      toDevServer: aRun.devMs,
      registryTarballs: aSeen.tarballs,
      registryMetadata: aSeen.metadata,
      packages
    }
  });
  check(
    `project A installs ${packages} packages; the registry served ${aSeen.tarballs} tarballs and ${aSeen.metadata} metadata documents`
  );
  await close(a.page);

  // Project B: another new project, another runtime origin; its tarballs come from the shared cache.
  const b = await open(PROJECT_B);
  take();
  const bRun = await run(b.page);
  const bSeen = take();
  assert.match(bRun.installed, /added \d+ packages/u);
  assert.equal(
    bSeen.tarballs,
    0,
    `no tarball reached the registry for the second project: ${bSeen.all.filter((url) => url.includes("/-/")).join(", ")}`
  );
  assert.ok(bSeen.all.every((url) => !new URL(url).pathname.includes("/-/")));
  timings.push({
    phase: "B: second project, shared cache",
    values: {
      boot: b.bootMs,
      install: bRun.installMs,
      toDevServer: bRun.devMs,
      registryTarballs: bSeen.tarballs,
      registryMetadata: bSeen.metadata
    }
  });
  check(
    `project B, on another runtime origin, installs with no tarball from the registry (${bSeen.metadata} metadata requests only)`
  );
  await close(b.page);

  // B reopened: the snapshot's key matches, so the dev server starts without npm install.
  const reopened = await open(PROJECT_B);
  take();
  const skip = await run(reopened.page);
  const skipSeen = take();
  assert.match(
    skip.installed,
    /nuriteo-install: node_modules가 package\.json, package-lock\.json과 맞아 설치를 건너뜁니다/u
  );
  assert.doesNotMatch(skip.installed, /added \d+ packages|up to date/u, "npm install did not run");
  assert.deepEqual(skipSeen.all, [], "nothing reached the registry");
  timings.push({
    phase: "B reopened: snapshot key matches",
    values: { boot: reopened.bootMs, install: skip.installMs, toDevServer: skip.devMs }
  });
  check(
    `project B reopened boots (${reopened.bootMs.toFixed(0)} ms) and starts its dev server without npm install or the registry`
  );

  // For comparison: npm install itself on the same up-to-date tree, which the skip replaces.
  const npmMark = await type(reopened.page, "npm install --no-audit --no-fund");
  const npmStarted = performance.now();
  await until(reopened.page, npmMark, /up to date|added \d+ packages/u, 600_000);
  const upToDateMs = performance.now() - npmStarted;
  take();

  // node_modules deleted: restored from the snapshot, without npm or the registry.
  await until(
    reopened.page,
    await type(reopened.page, "rm -rf node_modules && echo removed"),
    /\r\nremoved\r\n/u,
    300_000
  );
  const restore = await run(reopened.page);
  const restoreSeen = take();
  assert.match(restore.installed, /설치 스냅샷 [0-9a-f]{12}에서 node_modules를 되살렸습니다/u);
  assert.doesNotMatch(restore.installed, /added \d+ packages/u);
  assert.deepEqual(restoreSeen.all, []);
  timings.push({
    phase: "B: node_modules deleted, restored",
    values: { install: restore.installMs, toDevServer: restore.devMs, npmInstallUpToDate: upToDateMs }
  });
  check(
    `a deleted node_modules is restored from the snapshot in ${restore.installMs.toFixed(0)} ms without npm (npm install on the up-to-date tree: ${upToDateMs.toFixed(0)} ms)`
  );

  // "패키지 캐시 지우기": the shared cache and this project's snapshots go; the next new project fetches tarballs again.
  await reopened.page.getByRole("button", { name: "Studio 메뉴" }).click();
  await reopened.page.getByRole("menuitem", { name: "패키지 캐시 지우기" }).click();
  const dialog = reopened.page.getByRole("dialog", { name: "패키지 캐시 지우기" });
  // The fixture page has no Tailwind, so the dialog's backdrop covers its own buttons: click them directly.
  await dialog.getByRole("button", { name: "캐시 지우기" }).dispatchEvent("click");
  const cleared = await dialog.getByRole("status").textContent({ timeout: 30_000 });
  await dialog.getByRole("button", { name: "닫기" }).dispatchEvent("click");
  const entries = Number(/패키지 (\d+)개/u.exec(cleared ?? "")?.[1]);
  assert.ok(entries > 0, `the shared cache held the tarballs: ${cleared}`);
  const cacheTree = (await reopened.page.evaluate(async () =>
    window.__kernelJourney.kernel?.workbench?.call({ op: "list", root: "/home/user/.cache/nuriteo" }, (value) => value)
  )) as { path: string }[];
  assert.deepEqual(
    cacheTree.filter((entry) => entry.path.startsWith("install-snapshots")),
    [],
    "this project's install snapshots are gone"
  );
  check(`패키지 캐시 지우기 empties the shared cache (${entries} tarballs) and this project's snapshots`);
  await close(reopened.page);

  const c = await open(PROJECT_C);
  take();
  const cRun = await run(c.page);
  const cSeen = take();
  assert.match(cRun.installed, /added \d+ packages/u);
  assert.ok(cSeen.tarballs > 0, "after clearing, tarballs come from the registry again");
  check(`after clearing, a new project's tarballs come from the registry again (${cSeen.tarballs})`);
  await close(c.page);

  const elsewhere = outbound.filter((request) => !request.startsWith(`GET ${NPM}`));
  assert.deepEqual(elsewhere, [], "only GETs to registry.npmjs.org left the browser");
} finally {
  await browser.close();
  await registry.close();
  await server.close();
}

console.log(`\n${template}${latencyMs > 0 ? `, registry latency ${latencyMs} ms` : ""} (ms):`);
for (const { phase, values } of timings)
  console.log(
    `  ${phase}: ${Object.entries(values)
      .map(([name, value]) => `${name} ${typeof value === "number" ? value.toFixed(0) : value}`)
      .join(", ")}`
  );
console.log(`kernel install cache browser test ok (${checks} checks)`);
