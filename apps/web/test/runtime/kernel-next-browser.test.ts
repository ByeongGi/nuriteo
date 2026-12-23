/**
 * A Next.js 16 app in the Studio on the virtual kernel, as a person meets it: a dependency (ms) added to
 * package.json in the Studio editor, the preview pane's run
 * button, which runs `npm install` and `npm run dev` (a plain `next dev`, which runs on webpack) in the terminal, the app in the
 * preview pane, then an edit to a client component in the Studio editor that Fast Refresh applies
 * with the component's state kept. A Playwright route stands in for registry.npmjs.org, serving the pinned tarballs from the
 * local fake registry, so nothing reaches the internet. Fails, naming `pnpm fetch:test-inputs`,
 * when a pinned tarball is missing.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";

import { startFakeRegistry } from "../../../../packages/module-loader/test/browser/npm-registry.ts";
import { NEXT_FIXTURE, requirePins } from "../../../../packages/module-loader/test/browser/test-inputs.ts";
import {
  buildFixture,
  followTerminal,
  kernelScreen,
  openInStudio,
  openTerminal,
  paneFrame,
  profileContext,
  SCRATCH,
  screen,
  startServer,
  studioReady,
  type,
  until,
  waitForPrompt,
  workspaceText
} from "./kernel-terminal-harness.ts";

const packages = requirePins(NEXT_FIXTURE);

const PROJECT = "0199ee6c-c777-7000-8000-00000000c0d3";
const NPM = "https://registry.npmjs.org/";
const SKIPPED = new Set(["tarballs.json", "README.md", ".gitignore", "node_modules", ".next"]);
const COUNTER = "app/counter.tsx";

let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line no-control-regex
const plain = (text: string): string => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, "");

function fixtureFiles(dir = NEXT_FIXTURE, prefix = ""): [string, string][] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry): [string, string][] => {
    if (SKIPPED.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory()
      ? fixtureFiles(full, `${prefix}${entry.name}/`)
      : [[`${prefix}${entry.name}`, fs.readFileSync(full, "utf8")]];
  });
}

const registry = await startFakeRegistry("registry.localhost", packages);

/** The fake registry's answer for `pathname`, with its own origin in packuments replaced by npm's. */
function fromRegistry(
  pathname: string
): Promise<{ readonly status: number; readonly type: string; readonly body: Buffer }> {
  return new Promise((resolve, reject) => {
    https
      .get(new URL(pathname.slice(1), registry.url), { rejectUnauthorized: false }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const type = String(response.headers["content-type"] ?? "application/octet-stream");
          const body = Buffer.concat(chunks);
          resolve({
            status: response.statusCode ?? 502,
            type,
            body: type.startsWith("application/json")
              ? Buffer.from(body.toString("utf8").replaceAll(registry.url, NPM))
              : body
          });
        });
      })
      .on("error", reject);
  });
}

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const profile = path.join(SCRATCH, "profiles", "next");
fs.rmSync(profile, { recursive: true, force: true });
const browser = await profileContext(profile);
/** Every request that left for a host other than this machine's, as `METHOD url`. */
const outbound: string[] = [];
try {
  await browser.context.route(/^https?:\/\/(?!127\.0\.0\.1[:/])(?![^/]*localhost[:/])/u, async (route) => {
    const request = route.request();
    outbound.push(`${request.method()} ${request.url()}`);
    const url = new URL(request.url());
    if (url.origin !== new URL(NPM).origin || request.method() !== "GET") return route.abort();
    const answer = await fromRegistry(url.pathname);
    await route.fulfill({
      status: answer.status,
      headers: { "access-control-allow-origin": "*", "content-type": answer.type },
      body: answer.body
    });
  });
  const page = await browser.context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${server.origin}/?preview=on&project=${PROJECT}`);
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
  await page.evaluate(async (files) => {
    const workbench = window.__kernelJourney.kernel?.workbench;
    for (const stale of ["/workspace/index.html", "/workspace/src"]) await workbench?.remove(stale);
    for (const [file, text] of files) await workbench?.writeFile(`/workspace/${file}`, new TextEncoder().encode(text));
  }, fixtureFiles());
  await workspaceText(page, COUNTER, (text) => text.includes('const label = "count";'));

  const manifestSource = fs.readFileSync(path.join(NEXT_FIXTURE, "package.json"), "utf8");
  const manifest = JSON.parse(manifestSource) as { dependencies: Record<string, string> };
  const withMs = JSON.stringify({ ...manifest, dependencies: { ...manifest.dependencies, ms: "2.1.3" } });
  const lastDependency = manifestSource.split("\n").findIndex((line) => line.trim() === '"react-dom": "19.3.1"');
  assert.ok(lastDependency >= 0, 'package.json ends its dependencies with "react-dom": "19.3.1"');
  await openInStudio(page, "package.json");
  await page.keyboard.press("ControlOrMeta+Home");
  for (let line = 0; line < lastDependency; line += 1) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.type(',\n"ms": "2.1.3"');
  const edited = await workspaceText(page, "package.json", (text) => {
    try {
      return JSON.stringify(JSON.parse(text)) === withMs;
    } catch {
      return false;
    }
  });
  await page.waitForFunction(
    async (expected) =>
      new TextDecoder().decode(
        (await window.__kernelJourney.kernel?.workbench?.readFile("/workspace/package.json")) ?? new Uint8Array()
      ) === expected,
    edited,
    { polling: 100, timeout: 30_000 }
  );

  const starting = (await screen(page)).length;
  await page.getByRole("button", { name: "미리보기 실행" }).click();
  const output = async () => plain((await screen(page)).slice(starting));
  for (const started = Date.now(); !/added \d+ packages|npm error/u.test(await output()); await delay(250)) {
    if (Date.now() - started > 900_000)
      throw new Error(`the run button's npm install never finished: ${(await output()).slice(-1500)}`);
  }
  const installed = await output();
  assert.doesNotMatch(installed, /npm error/u, installed);
  check(
    `the preview pane's run button, in a project without node_modules, installs in the Studio terminal: ${/added \d+ packages[^\r\n]*/u.exec(installed)?.[0]}`
  );

  const kernelText = (file: string): Promise<string> =>
    page.evaluate(
      async (at) =>
        new TextDecoder().decode((await window.__kernelJourney.kernel?.workbench?.readFile(at)) ?? new Uint8Array()),
      file
    );
  const lock = await kernelText("/workspace/package-lock.json");
  assert.doesNotMatch(lock, /product-fixture/u, "the lockfile holds no stand-in versions");
  assert.equal(
    (JSON.parse(lock) as { packages: Record<string, { version?: string }> }).packages["node_modules/ms"]?.version,
    "2.1.3",
    "the lockfile records ms@2.1.3"
  );
  assert.equal(
    (JSON.parse((await kernelText("/workspace/node_modules/ms/package.json")) || "{}") as { version?: string }).version,
    "2.1.3",
    "node_modules/ms is ms@2.1.3"
  );
  check(
    "ms@2.1.3, added to package.json in the Studio editor, is in node_modules and the lockfile, which holds no product-fixture stand-ins"
  );

  const typed = await page.waitForFunction(
    () => {
      const types = window.__kernelJourney.kernel?.packageTypes;
      return types !== undefined &&
        ["next", "react", "react-dom"].every((name) => types.typed.has(name)) &&
        types.files.has("node_modules/next/link.d.ts")
        ? types.files.size
        : false;
    },
    undefined,
    { polling: 250, timeout: 60_000 }
  );
  check(
    `the install's lockfile brings the editor ${await typed.jsonValue()} declaration files, next/link's among them, with next, react and react-dom typed`
  );

  for (const started = Date.now(); !/Ready in/u.test(await output()); await delay(250)) {
    if (Date.now() - started > 600_000)
      throw new Error(`next dev never printed Ready: ${(await output()).slice(-1500)}`);
  }
  // The script has no --webpack; the kernel's Node defaults Next to webpack, and Next's banner names it.
  assert.match(await output(), /Next\.js [^\n]*\(webpack\)/u, "plain next dev runs on webpack");
  check("then npm run dev starts a plain next dev, on webpack, and it prints Ready");

  const frame = await paneFrame(page);
  await frame
    .waitForFunction(() => document.querySelector("#title")?.textContent === "hello from next", undefined, {
      polling: 200,
      timeout: 600_000
    })
    .catch(async (error: unknown) => {
      throw new Error(
        `the pane never showed the page: ${await frame.evaluate(() => document.body?.innerText.slice(0, 600)).catch(String)}\n${plain(await screen(page)).slice(-1500)}`,
        { cause: error }
      );
    });
  await frame.waitForFunction(
    () => {
      document.querySelector<HTMLButtonElement>("#counter")?.click();
      return /^count:[1-9]/u.test(document.querySelector("#counter")?.textContent ?? "");
    },
    undefined,
    { polling: 250, timeout: 180_000 }
  );
  const counted = (await frame.textContent("#counter")) ?? "";
  check(`the preview pane shows the app and its client component hydrated ("${counted}")`);

  await frame.evaluate(() => Reflect.set(globalThis, "__noReload", true));
  const clicks = counted.split(":")[1] ?? "";
  const refreshed = frame.waitForFunction(
    (expected) => document.querySelector("#counter")?.textContent === expected,
    `clicks:${clicks}`,
    { polling: 100, timeout: 120_000 }
  );
  refreshed.catch(() => undefined);
  const source = fs.readFileSync(path.join(NEXT_FIXTURE, COUNTER), "utf8");
  const labelLine = source.split("\n").indexOf('const label = "count";');
  assert.ok(labelLine >= 0, `${COUNTER} declares const label = "count"`);
  await openInStudio(page, COUNTER);
  await page.keyboard.press("ControlOrMeta+Home");
  for (let line = 0; line < labelLine; line += 1) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  for (const key of ["ArrowLeft", "ArrowLeft", ...Array<string>("count".length).fill("Backspace")])
    await page.keyboard.press(key);
  await page.keyboard.type("clicks");
  await workspaceText(
    page,
    COUNTER,
    (text) => text === source.replace('const label = "count";', 'const label = "clicks";')
  );
  await refreshed.catch(async (error: unknown) => {
    const kernel = await page.evaluate(
      async (file) =>
        new TextDecoder().decode(
          (await window.__kernelJourney.kernel?.workbench?.readFile(`/workspace/${file}`)) ?? new Uint8Array()
        ),
      COUNTER
    );
    const terminal = plain(await screen(page));
    fs.writeFileSync(path.join(SCRATCH, "next-terminal.txt"), terminal);
    throw new Error(
      `Fast Refresh never showed clicks:${clicks}: ${await frame.textContent("#counter").catch(String)}\nkernel ${COUNTER}: ${JSON.stringify(kernel)}\nterminal in ${path.join(SCRATCH, "next-terminal.txt")}`,
      { cause: error }
    );
  });
  assert.equal(await frame.evaluate(() => Reflect.get(globalThis, "__noReload")), true, "Fast Refresh, not a reload");
  check(
    `editing ${COUNTER} in the Studio editor Fast Refreshes the pane to "clicks:${clicks}", state kept and no reload`
  );

  await page.locator('[data-terminal-backend="kernel"] .xterm-helper-textarea').focus();
  await page.keyboard.press("Control+C");
  await until(page, await type(page, "echo next dev stopped"), /\r\nnext dev stopped\r\n/u, 30_000);
  check("Ctrl-C stops next dev and the shell takes commands again");

  const elsewhere = outbound.filter((request) => !request.startsWith(`GET ${NPM}`));
  assert.deepEqual(elsewhere, [], "only GETs to registry.npmjs.org left the kernel");
  assert.ok(
    outbound.some((request) => request.includes("/@next/swc-wasm-nodejs/-/")),
    "Next fetched its wasm SWC from the registry"
  );
  check(
    `${outbound.length} requests left the kernel, all GETs to registry.npmjs.org (served by the test), Next's wasm SWC among them; no POST, no telemetry`
  );
  assert.deepEqual(pageErrors, []);
} finally {
  await browser.close();
  await server.close();
  await registry.close();
}
console.log(`kernel next browser test ok (${checks} checks)`);
