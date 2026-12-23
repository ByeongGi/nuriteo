/**
 * The Studio terminal on the virtual kernel, driven in Chrome as a person drives it: open a saved
 * project, open the terminal, type, run Node, run a real `vite build` and see its output in the
 * file tree, edit a file in the editor and read it in the shell, reload and find everything still
 * there, open a second tab, crash the kernel and restart it, and the failures a person can meet.
 * The project's node_modules (vite and Rolldown's wasm binding) come from tests/fixtures/vite-smallest,
 * installed from its pinned tarballs by `pnpm fetch:test-inputs`; without them the test fails.
 */
import assert from "node:assert/strict";
import path from "node:path";

import { requireTree } from "../../../../packages/module-loader/test/browser/test-inputs.ts";
import {
  BROKEN_WORKER_PROJECT,
  buildFixture,
  followTerminal,
  kernelScreen,
  openInStudio,
  openTerminal,
  privateContext,
  screen,
  seed,
  STANDINS,
  STANDINS_PATH,
  startServer,
  studioReady,
  type,
  until,
  waitForPrompt
} from "./kernel-terminal-harness.ts";

const VITE_PROJECT = requireTree("vite-smallest");
let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const browser = await privateContext();
try {
  const { context } = browser;
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));
  await page.goto(`${server.origin}/`);
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
  check("with the flag on, opening the terminal shows a shell prompt on the kernel, in an off-the-record context");

  let mark = await type(page, "ls");
  await until(page, mark, /index\.html[\s\S]*notes\.txt[\s\S]*package\.json[\s\S]*src/u);
  check("ls lists the saved project's files in /workspace");

  mark = await type(page, `node -e "console.log('node', process.version, 6 * 7)"`);
  await until(page, mark, /node v26\.15\.1 42/u);
  check("node -e runs Node v26 in the kernel");

  // axios asks for WorkerGlobalScope and then reads self, and prefers XMLHttpRequest over node:http when it finds one.
  mark = await type(
    page,
    `node -p "[typeof self, typeof WorkerGlobalScope, typeof XMLHttpRequest, typeof FileReader, typeof Response, typeof WebSocket].join()"`
  );
  await until(page, mark, /\r\nundefined,undefined,undefined,undefined,function,function\r\n/u);
  check("Node code finds none of the browser worker's own interfaces, and keeps the web APIs Node has");

  mark = await type(page, "node -v");
  await until(page, mark, /\r\nv26\.15\.1\r\n/u);
  check("node -v prints the version and returns to the prompt");

  mark = await type(page, "npm --version");
  await until(page, mark, /\r\n11\.21\.3\r\n/u);
  check("npm is on the terminal's PATH: npm --version prints 11.21.3, the npm Node v26.15.1 ships");

  mark = await type(
    page,
    "echo made by the shell > from-shell.txt && mkdir -p gen/deep && echo deep > gen/deep/file.txt"
  );
  await waitForPrompt(page, mark);
  await page.waitForFunction(
    () => {
      const files = window.__kernelJourney.adapter?.workspace.getState().files.map((file) => file.path) ?? [];
      return files.includes("from-shell.txt") && files.includes("gen/deep/file.txt");
    },
    undefined,
    { timeout: 10_000 }
  );
  await page
    .getByRole("navigation", { name: "프로젝트 파일" })
    .getByRole("button", { name: "from-shell.txt", exact: true })
    .waitFor({ timeout: 10_000 });
  check("files a shell command writes appear in the editor's file tree");

  {
    const seeded = await seed(page, path.join(VITE_PROJECT, "node_modules"), "/workspace/node_modules");
    await page.evaluate(
      async ([file, text]) => window.__kernelJourney.kernel?.workbench?.writeFile(file, new TextEncoder().encode(text)),
      [STANDINS_PATH, STANDINS] as const
    );
    console.log(`    node_modules in the kernel: ${seeded.files} files in ${(seeded.ms / 1000).toFixed(1)} s`);
    mark = await type(page, `NODE_OPTIONS="-r ${STANDINS_PATH}" node_modules/.bin/vite build`);
    const built = await until(page, mark, /built in [\d.]+\s*m?s/u, 300_000);
    assert.doesNotMatch(built, /error/iu, built);
    await page.waitForFunction(
      () => {
        const files = window.__kernelJourney.adapter?.workspace.getState().files.map((file) => file.path) ?? [];
        return (
          files.includes("dist/index.html") && files.some((file) => /^dist\/assets\/index-[\w-]+\.js$/u.test(file))
        );
      },
      undefined,
      { timeout: 15_000 }
    );
    const emitted = await page.evaluate(() => {
      const workspace = window.__kernelJourney.adapter?.workspace;
      const script = workspace?.getState().files.find((file) => /^dist\/assets\/index-[\w-]+\.js$/u.test(file.path));
      return {
        html: workspace?.readText("dist/index.html") ?? "",
        script: script === undefined ? "" : (workspace?.readText(script.path) ?? "")
      };
    });
    assert.match(emitted.html, /<script type="module" crossorigin src="\/assets\/index-[\w-]+\.js"><\/script>/u);
    assert.match(emitted.script, /built by vite in the kernel/u);
    await page
      .getByRole("navigation", { name: "프로젝트 파일" })
      .getByRole("button", { name: "dist", exact: true })
      .waitFor({ timeout: 10_000 });
    assert.equal(
      await page.evaluate(() =>
        window.__kernelJourney.adapter?.workspace.getState().files.some((file) => file.path.startsWith("node_modules/"))
      ),
      false,
      "node_modules stays in the kernel"
    );
    check(
      "node_modules/.bin/vite build runs in the terminal and its dist/ appears in the editor's file tree, node_modules does not"
    );
  }

  {
    // What a hostile package tries first. Passing this is not a sandbox (see studio-kernel-terminal.tsx).
    const script = `
const out = {};
const attempt = async (name, run) => { try { out[name] = await run(); } catch (error) { out[name] = "refused"; } };
const raw = (name) => { for (let o = Object.getPrototypeOf(globalThis); o; o = Object.getPrototypeOf(o)) { const d = Object.getOwnPropertyDescriptor(o, name); if (d) return d.get ? d.get.call(globalThis) : d.value; } };
(async () => {
  await attempt("xhr", () => new Promise((resolve) => { const x = new XMLHttpRequest(); x.onload = () => resolve("status " + x.status); x.onerror = () => resolve("refused"); x.open("GET", "${server.origin}/runtime/manifest.json"); x.send(); }));
  await attempt("fetch", async () => "status " + (await fetch("${server.origin}/runtime/manifest.json")).status);
  await attempt("opfs", async () => typeof (await raw("navigator").storage.getDirectory()));
  await attempt("indexedDB", async () => typeof raw("indexedDB").databases);
  await attempt("caches", async () => typeof (await raw("caches").keys()));
  await attempt("appScript", async () => typeof (await import("${server.origin}/fixture.js")));
  const channel = new BroadcastChannel("nuriteo-local-draft-writer:guest-probe");
  channel.postMessage({ type: "takeover-request" });
  channel.close();
  console.log("REACH " + JSON.stringify(out));
})();`;
    await page.evaluate(
      ([file, text]) => window.__kernelJourney.kernel?.workbench?.writeFile(file, new TextEncoder().encode(text)),
      ["/home/user/reach.cjs", script] as const
    );
    await page.evaluate(() => {
      const heard: unknown[] = [];
      (window as unknown as { __heard: unknown[] }).__heard = heard;
      new BroadcastChannel("nuriteo-local-draft-writer:guest-probe").onmessage = (event) => heard.push(event.data);
    });
    mark = await type(page, "node /home/user/reach.cjs");
    const reach = JSON.parse(/REACH (\{.*\})/u.exec(await until(page, mark, /REACH \{.*\}/u))?.[1] ?? "{}");
    assert.deepEqual(reach, {
      xhr: "refused",
      fetch: "refused",
      opfs: "refused",
      indexedDB: "refused",
      caches: "refused",
      appScript: "refused"
    });
    await page.waitForTimeout(300);
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as { __heard: unknown[] }).__heard),
      [],
      "a guest's BroadcastChannel does not reach the app's tabs"
    );
    check(
      "guest code cannot reach the app's origin over XHR or fetch, the origin's OPFS, IndexedDB or Cache Storage, the app's scripts, or its BroadcastChannels"
    );
  }

  {
    const outbound: string[] = [];
    await context.route(/^https?:\/\/(?!127\.0\.0\.1[:/])(?![^/]*localhost[:/])/u, async (route) => {
      outbound.push(`${route.request().method()} ${route.request().url()}`);
      await route.fulfill({
        status: 200,
        headers: { "access-control-allow-origin": "*", "content-type": "application/json" },
        body: '{"name":"from-the-test"}'
      });
    });
    const fetchFrom = (url: string) =>
      `node -e "fetch('${url}').then(async (r) => console.log('NET', r.status, (await r.text()).trim()))"`;
    mark = await type(page, fetchFrom("https://registry.npmjs.org/left-pad"));
    assert.match(await until(page, mark, /NET \d+ .*/u), /NET 200 \{"name":"from-the-test"\}/u);
    mark = await type(page, fetchFrom("https://example.com/"));
    assert.match(
      await until(page, mark, /NET \d+ .*/u),
      /NET 403 \{"error":"example\.com is not on the network allowlist \(allowed: registry\.npmjs\.org, fonts\.googleapis\.com, fonts\.gstatic\.com\)","from":"nuriteo fetch relay"\}/u
    );
    assert.deepEqual(
      outbound,
      ["GET https://registry.npmjs.org/left-pad"],
      "only the allowed host reached the browser's network"
    );
    await context.unrouteAll();
    check(
      "guest fetches leave the kernel through the relay: registry.npmjs.org is reached, any host off the default allowlist (npm, Google Fonts) gets the relay's 403"
    );
  }

  await openInStudio(page, "notes.txt");
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("second draft from the editor");
  await page
    .waitForFunction(
      () => window.__kernelJourney.adapter?.workspace.readText("notes.txt") === "second draft from the editor",
      undefined,
      { timeout: 10_000 }
    )
    .catch(async (error: unknown) => {
      const editor = await page.locator(".monaco-editor .view-lines").first().innerText();
      const state = await page.evaluate(() => ({
        text: window.__kernelJourney.adapter?.workspace.readText("notes.txt"),
        access: window.__kernelJourney.adapter?.getState().localDraftAccess,
        focus: document.activeElement?.className
      }));
      throw new Error(
        `the editor's text never reached the workspace: editor ${JSON.stringify(editor)} ${JSON.stringify(state)}`,
        { cause: error }
      );
    });
  for (let attempt = 0; ; attempt += 1) {
    mark = await type(page, "cat notes.txt; echo");
    const seen = await until(page, mark, /\r\n[^\r\n]*\r\n/u);
    if (seen.includes("second draft from the editor")) break;
    assert.ok(attempt < 20, `the editor's text never reached the kernel: ${JSON.stringify(seen)}`);
    await page.waitForTimeout(250);
  }
  check("text typed in the editor reaches the kernel: cat shows it");

  await page.evaluate(() => window.__kernelJourney.kernel?.workbench?.sync());
  await page.reload();
  await studioReady(page);
  await openTerminal(page);
  await followTerminal(page);
  await waitForPrompt(page);
  mark = await type(page, "cat notes.txt; echo; cat gen/deep/file.txt; ls dist");
  await until(page, mark, /second draft from the editor[\s\S]*deep[\s\S]*assets[\s\S]*index\.html/u);
  assert.equal(
    await page.evaluate(() => window.__kernelJourney.adapter?.workspace.readText("notes.txt")),
    "second draft from the editor",
    "the unsaved edit the kernel kept is back in the editor"
  );
  assert.deepEqual(
    await page.evaluate(() => window.__kernelJourney.kernel?.getState()),
    { status: "ready", notices: [] },
    "no conflict: the server copy did not change"
  );
  check("after a reload the kernel's files are still there and the unsaved edit is back in the editor");

  mark = await type(page, "history | grep -c '^ *[0-9]*  npm --version$'");
  await until(page, mark, /\r\n1\r\n/u);
  check("the shell's history (~/.sh_history in the persisted file system) survives the reload");

  const second = await context.newPage();
  await second.goto(`${server.origin}/`);
  await studioReady(second);
  await openTerminal(second);
  await second
    .getByText("이 프로젝트의 터미널이 다른 탭에서 열려 있습니다", { exact: false })
    .waitFor({ timeout: 30_000 });
  check("a second tab on the same project says the terminal is open in another tab");
  await second.close();

  mark = (await screen(page)).length;
  await page.evaluate(() => window.__kernelJourney.kernel?.workbench?.injectPanic());
  await page.getByText("터미널 커널이 멈췄습니다", { exact: false }).waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: "터미널 다시 시작" }).click();
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
  mark = await type(page, "cat notes.txt; echo");
  await until(page, mark, /second draft from the editor/u);
  check("a kernel crash shows a message and a restart button; the restarted shell finds the committed files");

  const broken = await context.browser()?.newContext();
  if (broken !== undefined) {
    const failing = await broken.newPage();
    await failing.goto(`${server.origin}/?project=${BROKEN_WORKER_PROJECT}`);
    await studioReady(failing);
    await openTerminal(failing);
    await kernelScreen(failing);
    await failing.waitForFunction(
      () =>
        document.querySelector('[data-terminal-backend="kernel"]')?.textContent?.includes("셸을 시작하지 못했습니다"),
      undefined,
      { timeout: 30_000 }
    );
    check("a process worker that fails to load shows a message in the terminal instead of hanging");

    const isolated = await broken.newPage();
    await isolated.goto(`${server.origin}/?isolation=off&project=0199ee6c-c777-7000-8000-00000000c0f2`);
    assert.equal(await isolated.evaluate(() => crossOriginIsolated), false);
    const failure = await isolated.evaluate(async () => {
      const kernel = new window.__kernelJourney.StudioKernel({
        projectKey: "not-isolated",
        runtimeOrigin: document.getElementById("root")?.dataset["runtimeOrigin"],
        workspace: () => undefined,
        onWorkspaceChanged: () => undefined
      });
      await kernel.start();
      return kernel.getState();
    });
    assert.deepEqual(failure, { status: "failed", failure: { kind: "not-isolated" } });
    await isolated
      .getByText("브라우저 워크스페이스를 안전하게 시작하지 못했습니다", { exact: false })
      .waitFor({ timeout: 30_000 });
    check(
      "without cross-origin isolation the kernel reports not-isolated (the shipped runtime already stops the Studio first)"
    );
    await broken.close();
  }

  const unexpected = pageErrors.filter((error) => !/kernel panicked|unreachable|RuntimeError/u.test(error));
  assert.deepEqual(unexpected, [], "no page errors besides the injected panic");
} finally {
  await browser.close();
  await server.close();
}
console.log(`kernel terminal browser test ok (${checks} checks)`);
