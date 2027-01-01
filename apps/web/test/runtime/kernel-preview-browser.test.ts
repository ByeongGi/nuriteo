/**
 * The Studio's preview pane on the virtual kernel, driven as a person drives it, in a Chrome
 * profile on disk: run the React fixture's Vite dev server in the terminal, see the app in the
 * pane, edit a module in the editor and see HMR update it without a reload, click a React component's
 * state up and edit the component to see Fast Refresh keep that state, break and fix it
 * (Vite's overlay comes and goes), stop and restart the server, reload the Studio and find the
 * files and the preview back, then build the app with `npm run build`. The preview's kernel port
 * reaches its own guest port and no other.
 *
 * The fixture is tests/fixtures/vite-react-kernel (vite-react's sources), installed on the host
 * from its pinned tarballs by `pnpm fetch:test-inputs` and copied into the kernel; without it the
 * test fails.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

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
  seed,
  STANDINS,
  STANDINS_PATH,
  startServer,
  studioReady,
  type,
  until,
  waitForPrompt,
  workspaceText
} from "./kernel-terminal-harness.ts";
import {
  appText,
  entry,
  entrySource,
  label,
  messagePath,
  PORT,
  PROJECT,
  REACT,
  startDevServer,
  writeSources
} from "./kernel-preview-harness.ts";

let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const COUNTER = "src/counter.jsx";

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const profile = path.join(SCRATCH, "profiles", "preview");
fs.rmSync(profile, { recursive: true, force: true });
const browser = await profileContext(profile);
const timings = { coldLoad: 0, warmLoad: 0, hmr: 0 };
try {
  const page = await browser.context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const failures: string[] = [];
  page.on("response", (response) => {
    if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`);
  });
  await page.goto(`${server.origin}/?preview=on&project=${PROJECT}`);
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
  await writeSources(page);
  await seed(page, path.join(REACT, "node_modules"), "/workspace/node_modules");
  await page.evaluate(
    ([file, text]) => window.__kernelJourney.kernel?.workbench?.writeFile(file, new TextEncoder().encode(text)),
    [STANDINS_PATH, STANDINS] as const
  );
  await page.getByText("실행 중인 개발 서버가 없습니다", { exact: true }).waitFor({ timeout: 10_000 });
  check("with no server listening, the pane says so and how to start one");

  await startDevServer(page);
  const shownAt = Date.now();
  let frame = await paneFrame(page);
  await appText(frame, `${label}:1`);
  timings.coldLoad = Date.now() - shownAt;
  const iframe = page.locator('section[aria-label="미리보기"] iframe');
  const src = (await iframe.getAttribute("src")) ?? "";
  assert.match(
    src,
    /^http:\/\/r-[a-z2-7]{45}-p5173\.preview\.localhost:\d+\/$/u,
    "the pane loads the port's signed preview origin"
  );
  assert.equal(
    await iframe.getAttribute("sandbox"),
    "allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups"
  );
  assert.equal(await iframe.getAttribute("allow"), "cross-origin-isolated");
  check(
    `Vite's dev server started in the terminal renders "${label}:1" in the Studio's preview pane (${timings.coldLoad} ms from the server listening)`
  );

  const probe = await frame.evaluate(async () => {
    const port = await new Promise<MessagePort>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event) => resolve(event.ports[0] as MessagePort);
      window.top?.postMessage({ kind: "vk-preview-net-request" }, "*", [channel.port2]);
    });
    port.start();
    const ask = (message: Record<string, unknown>, transfer: Transferable[] = []) =>
      new Promise<{ kind: string; listeners?: { addr: { port: number } }[] }>((resolve) => {
        const listen = (event: MessageEvent) => {
          if (event.data?.id !== message["id"]) return;
          port.removeEventListener("message", listen);
          resolve(event.data);
        };
        port.addEventListener("message", listen);
        port.postMessage(message, transfer);
      });
    const listeners = await ask({ kind: "listeners", id: 1 });
    const conn = new MessageChannel();
    const other = await ask({ kind: "connect", id: 2, port: 4100, conn: conn.port2 }, [conn.port2]);
    port.close();
    return { listening: (listeners.listeners ?? []).map((event) => event.addr.port), other: other.kind };
  });
  assert.deepEqual(
    probe.listening,
    [PORT],
    "the kernel port the preview asked the app for lists its own guest port only"
  );
  assert.equal(probe.other, "refused");
  check("the preview document gets a kernel port from the app through the pane's grant, bound to its own guest port");

  await frame.evaluate(() => Reflect.set(globalThis, "__beforeReload", true));
  const reloadedAt = Date.now();
  await page.getByRole("button", { name: "미리보기 새로고침" }).click();
  await frame.waitForFunction(
    (text) =>
      Reflect.get(globalThis, "__beforeReload") === undefined && document.querySelector("#app")?.textContent === text,
    `${label}:1`,
    { polling: "raf", timeout: 60_000 }
  );
  timings.warmLoad = Date.now() - reloadedAt;
  await page.locator('input[aria-label="미리보기 주소"]').fill("/about?x=1");
  await page.locator('input[aria-label="미리보기 주소"]').press("Enter");
  await frame.waitForFunction(() => location.pathname === "/about" && location.search === "?x=1", undefined, {
    timeout: 30_000
  });
  await page.waitForFunction(
    () =>
      (document.querySelector('input[aria-label="미리보기 주소"]') as HTMLInputElement | null)?.value === "/about?x=1",
    undefined,
    { timeout: 10_000 }
  );
  await page.getByRole("button", { name: "미리보기 뒤로" }).click();
  await frame.waitForFunction(() => location.pathname === "/", undefined, { timeout: 30_000 });
  await appText(frame, `${label}:1`);
  check(
    `the pane's reload (${timings.warmLoad} ms to render), address bar and back button drive the preview as the shipped pane does`
  );

  await frame.evaluate(() => {
    Reflect.set(globalThis, "__noReload", true);
    (Reflect.get(globalThis, "__fixtureState") as { count: number }).count = 7;
  });
  await delay(1_100);
  const watched = frame.waitForFunction(() => document.querySelector("#app")?.textContent === "beta:7", undefined, {
    polling: "raf",
    timeout: 60_000
  });
  watched.catch(() => undefined);
  const typedAt = Date.now();
  await openInStudio(page, messagePath);
  await page.keyboard.press("ControlOrMeta+A");
  const inserted = Date.now();
  await page.keyboard.insertText('export const label = "beta";\n');
  await workspaceText(page, messagePath, (text) => text === 'export const label = "beta";\n');
  await watched.catch(async (error: unknown) => {
    const seen = {
      app: await frame.evaluate(() => document.querySelector("#app")?.textContent).catch(String),
      noReload: await frame.evaluate(() => Reflect.get(globalThis, "__noReload")).catch(String),
      workspace: await page.evaluate((file) => window.__kernelJourney.adapter?.workspace.readText(file), messagePath),
      kernel: await page.evaluate(
        async (file) =>
          new TextDecoder().decode(
            (await window.__kernelJourney.kernel?.workbench?.readFile(`/workspace/${file}`)) ?? new Uint8Array()
          ),
        messagePath
      ),
      terminal: (await screen(page)).slice(-600)
    };
    throw new Error(`HMR never showed beta:7: ${JSON.stringify(seen)}`, { cause: error });
  });
  timings.hmr = Date.now() - inserted;
  assert.equal(await frame.evaluate(() => Reflect.get(globalThis, "__noReload")), true, "the page was not reloaded");
  check(
    `editing ${messagePath} in the Studio editor re-renders "beta:7" through Vite's HMR, state kept and no reload (${timings.hmr} ms from the edit, ${Date.now() - typedAt} ms with opening the file)`
  );

  await delay(1_100);
  await openInStudio(page, entry);
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("const broken = <div>;");
  await workspaceText(page, entry, (text) => text.includes("const broken = <div>;"));
  await frame.waitForSelector("vite-error-overlay", { state: "attached", timeout: 60_000 });
  assert.match(
    await frame.evaluate(() => document.querySelector("vite-error-overlay")?.shadowRoot?.textContent ?? ""),
    new RegExp(path.basename(entry).replace(".", "\\."), "u")
  );
  await delay(1_100);
  for (
    let undo = 0;
    (await page.evaluate((path) => window.__kernelJourney.adapter?.workspace.readText(path), entry)) !== entrySource;
    undo += 1
  ) {
    assert.ok(undo < 60, "undo never restored the entry");
    await page.keyboard.press("ControlOrMeta+Z");
    await delay(30);
  }
  await frame
    .waitForFunction(
      () =>
        document.querySelector("vite-error-overlay") === null &&
        /^beta:\d+$/u.test(document.querySelector("#app")?.textContent ?? ""),
      undefined,
      { polling: 100, timeout: 60_000 }
    )
    .catch(async (error: unknown) => {
      throw new Error(
        `the fixed ${entry} never rendered: ${await frame.evaluate(() => document.body.innerHTML.slice(0, 600)).catch(String)}\n${failures.join("\n")}\n${(await screen(page)).slice(-600)}`,
        { cause: error }
      );
    });
  check(`a syntax error typed into ${entry} shows Vite's overlay in the pane, and fixing it renders the app again`);

  // The undo keystrokes above can leave one more Vite reload on its way; a reload that lands after the
  // address is submitted reloads the old page and drops the navigation, so the address is submitted again.
  for (const started = Date.now(); ;) {
    await page.locator('input[aria-label="미리보기 주소"]').fill("/counter.html");
    await page.locator('input[aria-label="미리보기 주소"]').press("Enter");
    if (
      await frame.waitForSelector("#counter", { timeout: 5_000 }).then(
        () => true,
        () => false
      )
    )
      break;
    if (Date.now() - started > 60_000)
      throw new Error(
        `the pane never showed /counter.html's counter: ${frame.url()} ${await frame.evaluate(() => document.documentElement.outerHTML.slice(0, 1500)).catch(String)}\n${(await screen(page)).slice(-800)}`
      );
  }
  for (let click = 0; click < 3; click += 1) await frame.click("#counter");
  await frame.waitForFunction(() => document.querySelector("#counter")?.textContent === "count:3", undefined, {
    timeout: 10_000
  });
  await frame.evaluate(() => Reflect.set(globalThis, "__noReload", true));
  const counterSource = fs.readFileSync(path.join(REACT, COUNTER), "utf8");
  const counterLine = counterSource.split("\n").findIndex((line) => line.trim() === "count:{count}");
  assert.ok(counterLine >= 0, `${COUNTER} renders count:{count}`);
  const refreshed = frame.waitForFunction(
    () => document.querySelector("#counter")?.textContent === "clicks:3",
    undefined,
    { polling: 100, timeout: 60_000 }
  );
  refreshed.catch(() => undefined);
  await openInStudio(page, COUNTER);
  await page.keyboard.press("ControlOrMeta+Home");
  for (let line = 0; line < counterLine; line += 1) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  for (let key = 0; key < "count".length; key += 1) await page.keyboard.press("Delete");
  await page.keyboard.type("clicks");
  await workspaceText(page, COUNTER, (text) => text === counterSource.replace("count:{count}", "clicks:{count}"));
  await refreshed.catch(async (error: unknown) => {
    throw new Error(
      `Fast Refresh never showed clicks:3: ${await frame.textContent("#counter").catch(String)}\n${(await screen(page)).slice(-600)}`,
      { cause: error }
    );
  });
  assert.equal(await frame.evaluate(() => Reflect.get(globalThis, "__noReload")), true, "Fast Refresh, not a reload");
  await page.getByRole("button", { name: "미리보기 뒤로" }).click();
  await frame.waitForFunction(() => location.pathname === "/", undefined, { timeout: 30_000 });
  check(
    `clicking the counter on /counter.html to 3, then editing ${COUNTER} in the Studio editor, Fast Refreshes it to "clicks:3": state kept, no reload`
  );

  let mark = (await screen(page)).length;
  await page.locator('[data-terminal-backend="kernel"] .xterm-helper-textarea').focus();
  await page.keyboard.press("Control+C");
  await waitForPrompt(page, mark, 30_000);
  await page.getByText("개발 서버가 중지되었습니다", { exact: true }).waitFor({ timeout: 15_000 });
  assert.equal(
    await page.locator('section[aria-label="미리보기"] iframe').count(),
    0,
    "a stopped server clears the pane"
  );
  check("Ctrl-C stops the server; after the restart grace the pane is cleared and says the server stopped");

  await startDevServer(page);
  frame = await paneFrame(page);
  await appText(frame, "beta:1");
  assert.equal(
    await page.locator('section[aria-label="미리보기"] iframe').getAttribute("src"),
    src,
    "the restarted server is shown on the same preview origin"
  );
  check("restarting the server brings the preview back");

  await page.evaluate(() => window.__kernelJourney.kernel?.workbench?.sync());
  await page.reload();
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
  await page.getByText("실행 중인 개발 서버가 없습니다", { exact: true }).waitFor({ timeout: 30_000 });
  await startDevServer(page);
  frame = await paneFrame(page);
  await appText(frame, "beta:1");
  check(
    "after reloading the Studio the edited files are still in the kernel, and restarting the server shows them in the pane"
  );

  await page.getByRole("toolbar", { name: "하단 패널" }).getByRole("button", { name: /^포트/u }).click();
  await page.getByText(`개발 서버 · localhost:${PORT}`, { exact: true }).waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: `포트 ${PORT} 중지` }).click();
  await page.getByText("개발 서버가 중지되었습니다", { exact: true }).waitFor({ timeout: 15_000 });
  await page.getByText("열린 개발 서버 포트가 없습니다.", { exact: true }).waitFor({ timeout: 10_000 });
  check("the ports list shows the kernel's listening port, and its stop button stops the server and clears the pane");

  await page.getByRole("toolbar", { name: "하단 패널" }).getByRole("button").first().click();
  const built = await until(
    page,
    await type(page, "npm run build"),
    /dist\/index\.html[\s\S]*built in [^\r\n]*/u,
    120_000
  );
  check(`npm run build in the terminal builds the app into dist: ${/built in [^\r\n]*/u.exec(built)?.[0]}`);

  assert.deepEqual(pageErrors, []);
} finally {
  await browser.close();
  await server.close();
}
console.log(
  `preview timings: cold load ${timings.coldLoad} ms, warm reload ${timings.warmLoad} ms, HMR ${timings.hmr} ms`
);
console.log(`kernel preview browser test ok (${checks} checks)`);
