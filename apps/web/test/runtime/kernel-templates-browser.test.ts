/**
 * Each product template, as a person starts it in the Studio on the virtual kernel: a new project
 * with no saved content opens on the template's kernel variant (kernel-starter.ts), the preview
 * pane's run button runs `nuriteo-install && npm run dev` in the Studio terminal, the template's own
 * page shows in the pane and responds, and an edit in the Studio editor reaches the pane (through
 * the dev server's HMR without a reload for the Vite and Next.js templates; through `node --watch-path`
 * restarting the Express server). A Playwright route stands in for registry.npmjs.org, serving the
 * template's pinned tarballs (tests/fixtures/vite-react-kernel, next-app and <template>-kernel,
 * whose package.json the templates' kernel manifests match, kernel-starter.test.ts) from a local
 * fake registry, so nothing reaches the internet. Fails, naming `pnpm fetch:test-inputs`, when a
 * pinned tarball is missing.
 *
 *   node --experimental-strip-types test/runtime/kernel-templates-browser.test.ts [<template>]
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";

import { getProjectTemplate, templateRunsOnShippedRuntime } from "@nuriteo/browser-host/templates";

import { startFakeRegistry } from "../../../../packages/module-loader/test/browser/npm-registry.ts";
import { NEXT_FIXTURE, requirePins } from "../../../../packages/module-loader/test/browser/test-inputs.ts";
import { kernelStarterFiles } from "../../src/runtime/kernel/kernel-starter.ts";
import type { RuntimeStarterTemplate } from "../../src/runtime/runtime-adapter.ts";
import {
  buildFixture,
  followTerminal,
  kernelScreen,
  openInStudio,
  openTerminal,
  paneFrame,
  profileContext,
  projectProblems,
  SCRATCH,
  screen,
  startServer,
  type,
  until,
  waitForPrompt,
  workspaceText
} from "./kernel-terminal-harness.ts";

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
  /** How the shown page proves it runs: a counter button, an App Router link, the server's JSON API, or an example app doing its job. */
  readonly responds: "counter" | "link" | "api" | "orders" | "board" | "chat";
  /**
   * An edit in the Studio editor: `from` becomes `to` on the first line holding `line`, typed as plain
   * words (the editor's auto-indent and tag and bracket closing would change typed markup), and the
   * page expression that is true once the pane shows it.
   */
  readonly edit: {
    readonly file: string;
    readonly line: string;
    readonly from: string;
    readonly to: string;
    readonly shown: string;
  };
  /** For `hmr: false`: what the page gets from the restarted server once it runs the edit. */
  readonly restarted?: { readonly url: string; readonly includes: string };
  /** The edit applies through HMR: no reload, and (`keepsState`) the counter keeps its count. */
  readonly hmr: false | { readonly keepsState: boolean };
};

const fixture = (name: string): string => path.resolve(NEXT_FIXTURE, "..", name);
const headingIs = (text: string): string => `document.querySelector("h1")?.textContent === ${JSON.stringify(text)}`;
const CASES: readonly Case[] = [
  {
    template: "vite-react",
    project: "0199ee6c-c777-7000-8000-00000000c0a1",
    pins: fixture("vite-react-kernel"),
    ready: /Local:\s+http:\/\/127\.0\.0\.1:\d+/u,
    heading: "Vite + React + TS",
    responds: "counter",
    edit: {
      file: "src/App.tsx",
      line: "<h1>",
      from: "Vite + React + TS",
      to: "React edited",
      shown: headingIs("React edited")
    },
    hmr: { keepsState: true }
  },
  {
    template: "next-app",
    project: "0199ee6c-c777-7000-8000-00000000c0a2",
    pins: NEXT_FIXTURE,
    ready: /Ready in/u,
    heading: "Next.js",
    responds: "link",
    edit: {
      file: "app/about/page.tsx",
      line: "<h1>",
      from: "About",
      to: "About edited",
      shown: headingIs("About edited")
    },
    hmr: { keepsState: false }
  },
  {
    template: "vite-vue",
    project: "0199ee6c-c777-7000-8000-00000000c0a3",
    pins: fixture("vite-vue-kernel"),
    ready: /Local:\s+http:\/\/127\.0\.0\.1:\d+/u,
    heading: "Vite + Vue + TS",
    responds: "counter",
    edit: {
      file: "src/App.vue",
      line: "<h1>",
      from: "Vite + Vue + TS",
      to: "Vue edited",
      shown: headingIs("Vue edited")
    },
    hmr: { keepsState: true }
  },
  {
    template: "vite-svelte",
    project: "0199ee6c-c777-7000-8000-00000000c0a4",
    pins: fixture("vite-svelte-kernel"),
    ready: /Local:\s+http:\/\/127\.0\.0\.1:\d+/u,
    heading: "Vite + Svelte + TS",
    responds: "counter",
    edit: {
      file: "src/App.svelte",
      line: "<h1>",
      from: "Vite + Svelte + TS",
      to: "Svelte edited",
      shown: headingIs("Svelte edited")
    },
    hmr: { keepsState: false }
  },
  {
    template: "vite-vanilla",
    project: "0199ee6c-c777-7000-8000-00000000c0a5",
    pins: fixture("vite-vanilla-kernel"),
    ready: /Local:\s+http:\/\/127\.0\.0\.1:\d+/u,
    heading: "Vite + TypeScript",
    responds: "counter",
    // Vanilla modules have no HMR boundary; CSS does.
    edit: {
      file: "src/style.css",
      line: "line-height: 1.1;",
      from: "1.1",
      to: "3",
      shown: `(({ fontSize, lineHeight }) => Math.abs(parseFloat(lineHeight) - parseFloat(fontSize) * 3) < 0.5)(getComputedStyle(document.querySelector("h1")))`
    },
    hmr: { keepsState: true }
  },
  {
    template: "node-express",
    project: "0199ee6c-c777-7000-8000-00000000c0a6",
    pins: fixture("node-express-kernel"),
    ready: /Server listening on/u,
    heading: "Node.js + Express",
    responds: "api",
    edit: { file: "src/routes.js", line: "Hello, ", from: "Hello", to: "Hi", shown: "" },
    restarted: { url: "/api/hello", includes: "Hi, nuriteo!" },
    hmr: false
  },
  {
    template: "next-dashboard",
    project: "0199ee6c-c777-7000-8000-00000000c0a7",
    pins: NEXT_FIXTURE,
    ready: /Ready in/u,
    heading: "대시보드",
    responds: "orders",
    edit: {
      file: "app/orders/new/page.tsx",
      line: "<h1>",
      from: "새 주문",
      to: "주문 추가",
      shown: headingIs("주문 추가")
    },
    hmr: { keepsState: false }
  },
  {
    template: "react-kanban",
    project: "0199ee6c-c777-7000-8000-00000000c0a8",
    pins: fixture("vite-react-kernel"),
    ready: /Local:\s+http:\/\/127\.0\.0\.1:\d+/u,
    heading: "칸반 보드",
    responds: "board",
    edit: {
      file: "src/components/toolbar.tsx",
      line: "<h1>",
      from: "칸반 보드",
      to: "우리 팀 보드",
      shown: headingIs("우리 팀 보드")
    },
    hmr: { keepsState: false }
  },
  {
    template: "express-chat",
    project: "0199ee6c-c777-7000-8000-00000000c0a9",
    pins: fixture("node-express-kernel"),
    ready: /채팅 서버:/u,
    heading: "실시간 채팅",
    responds: "chat",
    edit: { file: "src/app.js", line: "다시 들어와", from: "다시 들어와 주세요", to: "토큰이 없습니다", shown: "" },
    restarted: { url: "/api/rooms", includes: "토큰이 없습니다" },
    hmr: false
  }
];
const only = process.argv[2];
const selected = CASES.filter((entry) => only === undefined || entry.template === only);
assert.ok(
  selected.length > 0,
  `unknown template ${only}; expected one of ${CASES.map((entry) => entry.template).join(", ")}`
);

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

async function runTemplate({
  template,
  project,
  pins,
  ready,
  heading,
  responds,
  edit,
  restarted,
  hmr
}: Case): Promise<void> {
  const registry = await startFakeRegistry("registry.localhost", requirePins(pins));
  /** The fake registry's answer for `pathname`, with its own origin in packuments replaced by npm's. */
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
      await route.fulfill({
        status: answer.status,
        headers: { "access-control-allow-origin": "*", "content-type": answer.type },
        body: answer.body
      });
    });
    const page = await browser.context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${server.origin}/?preview=on&template=${template}&project=${project}`);

    // A new project opens on the template's kernel variant: package.json is the kernel manifest, no pnpm lockfile.
    const tree = page.getByRole("navigation", { name: "프로젝트 파일" });
    await tree
      .getByRole("button", { name: "package.json", exact: true })
      .waitFor({ timeout: 60_000 })
      .catch(async (error: unknown) => {
        throw new Error(
          `the Studio did not open the ${template} template:\n${(await page.locator("body").innerText()).slice(0, 2000)}`,
          { cause: error }
        );
      });
    await openTerminal(page);
    await kernelScreen(page);
    await followTerminal(page);
    await waitForPrompt(page);
    const starter = kernelStarterFiles(template);
    const kernelText = (file: string): Promise<string | null> =>
      page.evaluate(async (at) => {
        const bytes = await window.__kernelJourney.kernel?.workbench?.readFile(at);
        return bytes === undefined || bytes === null ? null : new TextDecoder().decode(bytes);
      }, file);
    for (
      const started = Date.now();
      (await kernelText("/workspace/package.json")) !==
      new TextDecoder().decode(starter.find((file) => file.path === "package.json")?.bytes);
      await delay(100)
    ) {
      if (Date.now() - started > 30_000)
        throw new Error(
          `the kernel's package.json is not the ${template} kernel manifest: ${await kernelText("/workspace/package.json")}`
        );
    }
    for (const file of starter)
      assert.equal(
        await kernelText(`/workspace/${file.path}`),
        new TextDecoder().decode(file.bytes),
        `${template}: /workspace/${file.path} is the starter's`
      );
    assert.equal(await kernelText("/workspace/pnpm-lock.yaml"), null, `${template}: no pnpm lockfile in the kernel`);
    if (templateRunsOnShippedRuntime(template))
      assert.ok(
        getProjectTemplate(template).files.some((file) => file.path === "pnpm-lock.yaml"),
        "the shipped template keeps its lockfile for the kernel-off runtime"
      );
    else
      assert.throws(
        () => getProjectTemplate(template),
        /runs only on the virtual kernel/u,
        `${template} has no shipped runtime variant`
      );
    check(
      `${template}: a new project opens on the template's kernel variant (${starter.length} files, no pnpm lockfile) in the kernel's /workspace`
    );

    // What the stand-ins cannot cover: that notFound() and redirect() never return, and React's generic DragEvent.
    const uncovered =
      /^app\/orders\/(?:%5Bid%5D|\[id\])\/page\.tsx:|^app\/orders\/actions\.ts:|Type 'DragEvent' is not generic/u;
    assert.deepEqual(
      (await projectProblems(page)).filter((problem) => !uncovered.test(problem)),
      [],
      `${template}: missing packages are not reported as problems in the template's files`
    );

    const starting = (await screen(page)).length;
    await page.getByRole("button", { name: "미리보기 실행" }).click();
    const output = async (): Promise<string> => plain((await screen(page)).slice(starting));
    for (const started = Date.now(); !/added \d+ packages|npm error/u.test(await output()); await delay(250)) {
      if (Date.now() - started > 900_000)
        throw new Error(`${template}: the run button's npm install never finished: ${(await output()).slice(-1500)}`);
    }
    const installed = await output();
    assert.doesNotMatch(installed, /npm error/u, installed);
    const lock = JSON.parse((await kernelText("/workspace/package-lock.json")) ?? "{}") as {
      packages?: Record<string, { version?: string }>;
    };
    const manifest = JSON.parse(
      new TextDecoder().decode(starter.find((file) => file.path === "package.json")?.bytes)
    ) as { dependencies: Record<string, string> };
    for (const [name, range] of Object.entries(manifest.dependencies)) {
      const version = lock.packages?.[`node_modules/${name}`]?.version;
      assert.ok(
        version !== undefined && (range === version || !/^\d/u.test(range)),
        `${template}: the lockfile has ${name}@${range} (${version})`
      );
    }
    check(
      `${template}: the run button installs the template with the kernel's npm: ${/added \d+ packages[^\r\n]*/u.exec(installed)?.[0]}`
    );

    // The editor takes the installed declarations a moment after npm finishes.
    for (const started = Date.now(); ; await delay(500)) {
      const problems = await projectProblems(page);
      if (problems.length === 0) break;
      if (Date.now() - started > 60_000)
        assert.deepEqual(problems, [], `${template}: the editor shows no problems in the template's files`);
    }
    if (template === "vite-react")
      assert.equal(
        await page.evaluate(
          () => window.__kernelJourney.monaco.typescript.typescriptDefaults.getCompilerOptions().strict
        ),
        true,
        "tsconfig.app.json's options reach the editor"
      );
    check(`${template}: the editor shows no problems in any of the template's files`);

    for (const started = Date.now(); !ready.test(await output()); await delay(250)) {
      if (Date.now() - started > 600_000 || /npm error|ERR!/u.test(await output()))
        throw new Error(`${template}: npm run dev never served: ${(await output()).slice(-1500)}`);
    }
    check(`${template}: npm run dev starts the template's dev server`);

    const frame = await paneFrame(page);
    await frame
      .waitForFunction((text) => document.querySelector("h1")?.textContent === text, heading, {
        polling: 200,
        timeout: 600_000
      })
      .catch(async (error: unknown) => {
        const saved = path.join(SCRATCH, `template-${template}-terminal.txt`);
        fs.writeFileSync(saved, plain(await screen(page)));
        throw new Error(
          `${template}: the pane never showed "${heading}": ${await frame.evaluate(() => document.body?.innerText.slice(0, 600)).catch(String)}\nterminal in ${saved}`,
          { cause: error }
        );
      });
    if (responds === "counter") {
      // The counter starts at 1; a click proves the framework hydrated the template's page.
      await frame.waitForFunction(
        () => {
          document.querySelector<HTMLButtonElement>(".card button")?.click();
          return /:[2-9]\d*$/u.test(document.querySelector(".card button")?.textContent ?? "");
        },
        undefined,
        { polling: 250, timeout: 120_000 }
      );
    } else if (responds === "link") {
      await frame.click('a[href="/about"]');
      await frame.waitForFunction(() => document.querySelector("h1")?.textContent === "About", undefined, {
        polling: 200,
        timeout: 300_000
      });
    } else if (responds === "orders") {
      // A new order goes through the form's server action and shows on its own page.
      await frame.click('a[href="/orders"]');
      await frame.locator('a[href="/orders/new"]').click({ timeout: 300_000 });
      await frame.waitForFunction(() => document.querySelector("h1")?.textContent === "새 주문", undefined, {
        polling: 200,
        timeout: 300_000
      });
      await frame.getByLabel("고객 이름").fill("커널 고객");
      await frame.getByLabel("이메일").fill("customer@example.test");
      await frame.getByLabel("상품 1 이름").fill("공책");
      await frame.getByLabel("상품 1 단가").fill("3000");
      await frame.getByRole("button", { name: "주문 만들기" }).click();
      await frame.waitForFunction(
        () => location.pathname.startsWith("/orders/") && document.body.innerText.includes("커널 고객"),
        undefined,
        { polling: 200, timeout: 300_000 }
      );
      await frame.evaluate(() => history.back());
      await frame.waitForFunction(() => document.querySelector("h1")?.textContent === "새 주문", undefined, {
        polling: 200,
        timeout: 120_000
      });
    } else if (responds === "board") {
      // Alt+ArrowRight moves the first card to the next column, a drag reorders it, and undo takes both back.
      // The fixture page has no CSS, so the frame is 300 by 150: give it a pane's size to drag in.
      await page.locator('section[aria-label="미리보기"] iframe').evaluate((element) => {
        element.style.cssText = "width:1100px;height:640px";
      });
      const inColumn = (title: string): Promise<number> =>
        frame.locator(`section[aria-label="${title}"] [data-card-id="seed-1"]`).count();
      await frame.locator('[data-card-id="seed-1"]').press("Alt+ArrowRight");
      await frame.locator('section[aria-label="진행 중"] [data-card-id="seed-1"]').waitFor({ timeout: 30_000 });
      const order = (): Promise<(string | null)[]> =>
        frame
          .locator('section[aria-label="진행 중"] [data-card-id]')
          .evaluateAll((cards) => cards.map((card) => card.getAttribute("data-card-id")));
      const before = await order();
      const first = before[0];
      assert.ok(first);
      await frame
        .locator(`[data-card-id="${first}"]`)
        .dragTo(frame.locator('section[aria-label="진행 중"] li:last-child [data-card-id]'), {
          targetPosition: { x: 40, y: 60 }
        });
      assert.notDeepEqual(await order(), before, `${template}: dragging a card changes the order`);
      await frame.getByRole("button", { name: "되돌리기" }).click();
      await frame.getByRole("button", { name: "되돌리기" }).click();
      assert.equal(await inColumn("할 일"), 1, `${template}: undo brings the card back`);
    } else if (responds === "chat") {
      await frame.locator("#name").fill("가람");
      await frame.getByRole("button", { name: "들어가기" }).click();
      await frame.locator("#members").filter({ hasText: "1명: 가람" }).waitFor({ timeout: 60_000 });
      await frame.getByPlaceholder(/^메시지/u).fill("커널에서 보냅니다");
      await frame.getByRole("button", { name: "보내기" }).click();
      await frame.locator("#messages .mine").filter({ hasText: "커널에서 보냅니다" }).waitFor({ timeout: 60_000 });
    } else {
      await frame.click("#hello");
      await frame.waitForFunction(
        () => document.querySelector("#result")?.textContent?.includes("Hello, nuriteo!"),
        undefined,
        { polling: 200, timeout: 60_000 }
      );
    }
    check(
      `${template}: the preview pane shows the template's page and it responds (${{ counter: "counter button", link: "App Router link to /about", api: "GET /api/hello from the page", orders: "an order made through a server action", board: "keyboard move, drag and undo", chat: "a message over the event stream" }[responds]})`
    );

    // An edit in the Studio editor, as a person makes it.
    const before = await frame.evaluate(() => {
      Reflect.set(globalThis, "__noReload", true);
      return document.querySelector(".card button")?.textContent ?? null;
    });
    const original = new TextDecoder().decode(starter.find((file) => file.path === edit.file)?.bytes);
    const lines = original.split("\n");
    const lineIndex = lines.findIndex((line) => line.includes(edit.line));
    const target = lines[lineIndex] ?? "";
    assert.ok(
      lineIndex >= 0 && target.includes(edit.from),
      `${template}: ${edit.file} has a line with ${edit.line} and ${edit.from}`
    );
    const edited = [
      ...lines.slice(0, lineIndex),
      target.replace(edit.from, edit.to),
      ...lines.slice(lineIndex + 1)
    ].join("\n");
    const editedAt = Date.now();
    await openInStudio(page, edit.file);
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("ArrowLeft");
    for (let line = 0; line < lineIndex; line += 1) await page.keyboard.press("ArrowDown");
    // Home lands on the line's first non-blank character.
    await page.keyboard.press("Home");
    for (let column = target.length - target.trimStart().length; column < target.indexOf(edit.from); column += 1)
      await page.keyboard.press("ArrowRight");
    for (let selected = 0; selected < edit.from.length; selected += 1) await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.insertText(edit.to);
    await workspaceText(page, edit.file, (text) => text === edited);
    if (hmr === false) {
      // `node --watch-path=src` restarts the server; the page asks the new one.
      for (const started = Date.now(); ; await delay(500)) {
        const message = await (
          await paneFrame(page)
        )
          .evaluate(
            (url) =>
              fetch(url).then(
                (response) => response.text(),
                () => ""
              ),
            restarted?.url ?? ""
          )
          .catch(() => "");
        if (restarted !== undefined && message.includes(restarted.includes)) break;
        if (Date.now() - started > 120_000)
          throw new Error(
            `${template}: the restarted server never answered the edit (last: ${message}): ${(await output()).slice(-1500)}`
          );
      }
      assert.match(await output(), /Restarting/u, `${template}: watch mode restarted the server`);
      check(
        `${template}: editing ${edit.file} in the Studio editor restarts the server (node --watch-path) and the pane's page gets the edited answer in ${Date.now() - editedAt} ms`
      );
    } else {
      await frame
        .waitForFunction(edit.shown, undefined, { polling: 200, timeout: 120_000 })
        .catch(async (error: unknown) => {
          throw new Error(
            `${template}: the pane never showed the edit to ${edit.file}: ${await frame.evaluate(() => document.body?.innerText.slice(0, 600)).catch(String)}\n${(await output()).slice(-1500)}`,
            { cause: error }
          );
        });
      assert.equal(
        await frame.evaluate(() => Reflect.get(globalThis, "__noReload")),
        true,
        `${template}: the edit applied without reloading the page`
      );
      if (hmr.keepsState)
        assert.equal(
          await frame.evaluate(() => document.querySelector(".card button")?.textContent ?? null),
          before,
          `${template}: the counter kept its count through HMR`
        );
      check(
        `${template}: editing ${edit.file} in the Studio editor reaches the pane through HMR in ${Date.now() - editedAt} ms, no reload${hmr.keepsState ? `, state kept (${before})` : ""}`
      );
    }

    await page.locator('[data-terminal-backend="kernel"] .xterm-helper-textarea').focus();
    await page.keyboard.press("Control+C");
    await until(page, await type(page, "echo dev stopped"), /\r\ndev stopped\r\n/u, 30_000);
    const elsewhere = outbound.filter((request) => !request.startsWith(`GET ${NPM}`));
    assert.deepEqual(elsewhere, [], `${template}: only GETs to registry.npmjs.org left the kernel`);
    assert.deepEqual(pageErrors, []);
    check(
      `${template}: Ctrl-C stops the dev server; ${outbound.length} requests left the kernel, all GETs to registry.npmjs.org (served by the test)`
    );
  } finally {
    await browser.close();
    await registry.close();
  }
}
