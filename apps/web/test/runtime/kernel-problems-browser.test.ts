/**
 * What the Studio reports as problems, before any package is installed: a JSON file's own errors
 * when it opens, and none for a script that imports valid JSON. And a file's byte order mark: kept
 * through an edit and the sync to the kernel, never shown, never added.
 *
 *   node --experimental-strip-types test/runtime/kernel-problems-browser.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildFixture,
  kernelScreen,
  openInStudio,
  openTerminal,
  profileContext,
  projectProblems,
  SCRATCH,
  startServer,
  studioReady
} from "./kernel-terminal-harness.ts";

const FILES = {
  "tsconfig.json": '\uFEFF{ "compilerOptions": { "strict": true } }\n',
  "src/bom.js": "\uFEFFconst bom = 1;\n",
  "src/plain.js": "const plain = 1;\n",
  "src/bad.json": '{ "a": 1,, }\n',
  "src/data.json": '{ "count": 1 }\n',
  "src/use.ts":
    'import data from "./data.json";\nimport * as all from "./data.json";\nimport { count as named } from "./data.json";\nexport const count: number = data.count + all.count + named;\nexport const wrong: string = data.count;\n'
};

const server = await startServer(await buildFixture());
const profile = path.join(SCRATCH, "profiles", "problems");
fs.rmSync(profile, { recursive: true, force: true });
const browser = await profileContext(profile);
try {
  const page = await browser.context.newPage();
  await page.goto(server.origin);
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);
  await page.evaluate(async (files) => {
    for (const [at, text] of Object.entries(files))
      await window.__kernelJourney.kernel?.workbench?.writeFile(`/workspace/${at}`, new TextEncoder().encode(text));
  }, FILES);
  await page.getByRole("navigation", { name: "프로젝트 파일" }).locator('button[title="src/use.ts"]').waitFor();

  await page.waitForFunction(() =>
    window.__kernelJourney.monaco.editor.getModels().some((model) => model.uri.path.endsWith("/use.ts"))
  );
  let problems: string[] = [];
  for (const started = Date.now(); Date.now() - started < 15_000; await page.waitForTimeout(250)) {
    problems = (await projectProblems(page)).filter((problem) => problem.includes("use.ts"));
    if (problems.length === 1 && problems[0]?.includes("is not assignable")) break;
  }
  assert.deepEqual(
    problems.map((problem) => problem.replace(/^.*use\.ts/u, "use.ts")),
    ["use.ts:5 Type 'number' is not assignable to type 'string'."]
  );
  console.log("  ok a JSON import resolves, with the file's types");

  await page.waitForFunction(() =>
    window.__kernelJourney.monaco.editor
      .getModelMarkers({})
      .some((marker) => marker.resource.path.endsWith("/bad.json"))
  );
  const panel = page.locator('[aria-label="하단 도구 패널"]');
  await panel.getByRole("button", { name: /^문제/u }).click();
  for (const attempt of ["first", "again"]) {
    await openInStudio(page, "src/data.json");
    await panel.getByText("Property expected").waitFor({ state: "detached", timeout: 10_000 });
    await openInStudio(page, "src/bad.json");
    await panel
      .getByText("Property expected")
      .first()
      .waitFor({ timeout: 10_000 })
      .catch(async (error: unknown) => {
        throw new Error(`the panel (${attempt}) shows ${JSON.stringify(await panel.innerText())}`, { cause: error });
      });
  }
  console.log("  ok the problems panel lists a JSON file's errors each time it opens");

  const firstBytes = (
    at: string
  ): Promise<{
    readonly kernel: number[];
    readonly saved: number[];
    readonly text: string;
    readonly model: string | undefined;
  }> =>
    page.evaluate(async (file) => {
      const { adapter, kernel, monaco } = window.__kernelJourney;
      const kernelBytes = (await kernel?.workbench?.readFile(`/workspace/${file}`)) ?? new Uint8Array();
      const saved =
        adapter?.workspace.exportBundleFiles().find((entry) => entry.path === file)?.bytes ?? new Uint8Array();
      const model = monaco.editor.getModels().find((candidate) => candidate.uri.path.endsWith(`/${file}`));
      return {
        kernel: [...kernelBytes.slice(0, 3)],
        saved: [...saved.slice(0, 3)],
        text: adapter?.workspace.readText(file) ?? "",
        model: model?.getValue()
      };
    }, at);
  for (const [at, edited] of [
    ["src/bom.js", "\uFEFFconst bom = 1;//e\n"],
    ["src/plain.js", "const plain = 1;//e\n"]
  ] as const) {
    await openInStudio(page, at);
    await page.keyboard.press("ControlOrMeta+ArrowUp");
    await page.keyboard.press("End");
    await page.keyboard.insertText("//e");
    const BOM = [0xef, 0xbb, 0xbf];
    let seen = await firstBytes(at);
    for (
      const started = Date.now();
      Date.now() - started < 10_000 &&
      (seen.text !== edited || JSON.stringify(seen.kernel) !== JSON.stringify(seen.saved));
      await page.waitForTimeout(100)
    )
      seen = await firstBytes(at);
    assert.equal(seen.text, edited, at);
    const expected = edited.startsWith("\uFEFF") ? BOM : [...new TextEncoder().encode(edited.slice(0, 3))];
    assert.deepEqual([seen.saved, seen.kernel], [expected, expected], `${at} keeps its bytes' start through the edit`);
    assert.ok(
      seen.model !== undefined && !seen.model.startsWith("\uFEFF"),
      `the editor does not show ${at}'s byte order mark`
    );
  }
  assert.equal(
    await page.evaluate(() => window.__kernelJourney.monaco.typescript.typescriptDefaults.getCompilerOptions().strict),
    true,
    "a tsconfig.json with a byte order mark is read"
  );
  console.log(
    "  ok an edited file keeps its byte order mark, a file without one gains none, and a marked tsconfig.json is read"
  );
} finally {
  await browser.close();
  await server.close();
}
console.log("kernel problems browser test ok");
