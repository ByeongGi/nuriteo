/**
 * File operations in the Studio's explorer on the virtual kernel, where a wrong one loses work: the
 * rename form renames the file it was opened for whichever file is selected since, and an image
 * moves with its folder, renames and deletes, in the Studio's workspace and in the kernel.
 *
 *   node --experimental-strip-types test/runtime/kernel-explorer-browser.test.ts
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
  SCRATCH,
  startServer,
  studioReady
} from "./kernel-terminal-harness.ts";

const IMAGE = [0x89, 0x50, 0x4e, 0x47, 0x00, 0xff];

const server = await startServer(await buildFixture());
const profile = path.join(SCRATCH, "profiles", "explorer");
fs.rmSync(profile, { recursive: true, force: true });
const browser = await profileContext(profile);
try {
  const page = await browser.context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(server.origin);
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);

  const tree = page.getByRole("navigation", { name: "프로젝트 파일" });
  const file = (at: string) => tree.locator(`button[title=${JSON.stringify(at)}]`);
  const input = page.locator('input[id^="file-operation"]');
  const beginRename = async (at: string): Promise<void> => {
    await file(at).click({ button: "right" });
    await page.getByRole("menuitem", { name: "이름" }).click();
    await input.waitFor();
  };
  /** The files the Studio saves, once they and the kernel's are the expected ones. */
  const settled = async (expected: readonly string[]): Promise<void> => {
    let seen: { readonly saved: string[]; readonly shown: string[]; readonly kernel: string[] } | undefined;
    for (const started = Date.now(); Date.now() - started < 15_000; await page.waitForTimeout(100)) {
      seen = await page.evaluate(
        async (candidates) => {
          const { adapter, kernel } = window.__kernelJourney;
          const held = await Promise.all(
            candidates.map(async (at) =>
              ((await kernel?.workbench?.readFile(`/workspace/${at}`)) ?? null) === null ? [] : [at]
            )
          );
          return {
            saved: adapter?.workspace.exportBundleFiles().map((entry) => entry.path) ?? [],
            shown: adapter?.workspace.getState().files.map((entry) => entry.path) ?? [],
            kernel: held.flat()
          };
        },
        [...ALL]
      );
      if (
        [seen.saved, seen.shown, seen.kernel].every(
          (paths) => JSON.stringify(paths.filter((at) => ALL.has(at)).sort()) === JSON.stringify([...expected].sort())
        )
      )
        return;
    }
    assert.deepEqual(seen, expected);
  };
  const ALL = new Set([
    "index.html",
    "notes.txt",
    "todo.txt",
    "src/main.js",
    "src/logo.png",
    "lib/src/main.js",
    "lib/src/logo.png",
    "lib/src/icon.png",
    "lib/a.txt"
  ]);

  await beginRename("notes.txt");
  await openInStudio(page, "index.html");
  await input.fill("todo.txt");
  await input.press("Enter");
  await settled(["index.html", "todo.txt", "src/main.js"]);
  assert.equal(new URL(page.url()).searchParams.get("file"), "index.html", "the selected file stays selected");
  console.log("  ok the rename form renames the file it was opened for, not the one selected since");

  await page.evaluate(async (image) => {
    const workspace = window.__kernelJourney.adapter?.workspace;
    workspace?.writeFiles([
      { path: "src/logo.png", kind: "binary", bytes: new Uint8Array(image) },
      { path: "lib/a.txt", kind: "text", bytes: new TextEncoder().encode("a\n") }
    ]);
  }, IMAGE);
  // An edit makes the tree read the workspace again.
  await openInStudio(page, "todo.txt");
  await page.keyboard.insertText("x");
  await file("src/logo.png").waitFor();
  await tree
    .getByRole("button", { name: "src", exact: true })
    .dragTo(tree.getByRole("button", { name: "lib", exact: true }));
  await settled(["index.html", "todo.txt", "lib/a.txt", "lib/src/main.js", "lib/src/logo.png"]);
  await beginRename("lib/src/logo.png");
  await input.fill("lib/src/icon.png");
  await input.press("Enter");
  await settled(["index.html", "todo.txt", "lib/a.txt", "lib/src/main.js", "lib/src/icon.png"]);
  assert.deepEqual(
    await page.evaluate(() => [
      ...(window.__kernelJourney.adapter?.workspace
        .exportBundleFiles()
        .find((entry) => entry.path === "lib/src/icon.png")?.bytes ?? [])
    ]),
    IMAGE
  );
  console.log("  ok a folder holding an image moves whole, and the image renames with its bytes");

  await file("lib/src/icon.png").click({ button: "right" });
  await page.getByRole("menuitem", { name: "삭제" }).click();
  // The fixture page has no CSS, so the dialog's backdrop lies over its buttons.
  await page.getByRole("alertdialog").getByRole("button", { name: "파일 삭제" }).dispatchEvent("click");
  await settled(["index.html", "todo.txt", "lib/a.txt", "lib/src/main.js"]);
  console.log("  ok an image deletes");
  assert.deepEqual(pageErrors, []);
} finally {
  await browser.close();
  await server.close();
}
console.log("kernel explorer browser test ok");
