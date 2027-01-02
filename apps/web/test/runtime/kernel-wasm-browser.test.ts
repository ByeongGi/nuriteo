/**
 * A WASI command in the Studio terminal on the virtual kernel, in Chrome: the product's bundled
 * process worker on the runtime origin, under its CSP. The probe (tests/fixtures/wasi-probe) is
 * copied to the user's home, run by path through a shell pipe, and stopped with ^C on the PTY.
 * A ripgrep built for wasm32-wasip1 runs too when `pnpm build:wasi-ripgrep` has built one or
 * `NURITEO_RG_WASM` names one, and so does the WALI probe (tests/fixtures/wali-probe) when
 * `pnpm build:wali-probe` has built it. riscv64 Linux binaries run through the CPU emulator the
 * product ships when `pnpm build:elf-fixtures` has fetched and built some, and with them
 * Alpine's vim, typed into as a person does and read off the rows that xterm.js paints.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findElfFixtures, TEST_INTERPRETER } from "../../../../tests/fixtures/elf/build.ts";
import { findProbe as findWaliProbe } from "../../../../tests/fixtures/wali-probe/build.ts";
import { alpineRoot, VIM_PACKAGES } from "../../../../tooling/elf/toolchain.ts";
import { buildProbe } from "../../../../tests/fixtures/wasi-probe/build.ts";
import { findRipgrep } from "../../../../tests/fixtures/wasi-ripgrep/build.ts";
import type { Page } from "@playwright/test";
import {
  buildFixture,
  followTerminal,
  kernelScreen,
  openTerminal,
  privateContext,
  screen,
  seed,
  startServer,
  studioReady,
  type,
  until,
  waitForPrompt
} from "./kernel-terminal-harness.ts";

const BIN = "/home/user/wasm-bin";
const RIPGREP = process.env["NURITEO_RG_WASM"] ?? findRipgrep()?.wasm;
let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};

/** What vim needs of its packages, and where it is put for a user who cannot write to `/usr`. */
const VIM: readonly (readonly [RegExp, string])[] = [
  [/^usr\/bin\/vim$/u, "vim"],
  [/^usr\/lib\/libncursesw\.so\.6\.\d+$/u, "libncursesw.so.6"],
  [/^etc\/terminfo\/x\/xterm-256color$/u, "terminfo/x/xterm-256color"]
];

const programs = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-wasm-programs-"));
fs.copyFileSync(buildProbe().wasm, path.join(programs, "probe.wasm"));
if (RIPGREP !== undefined) fs.copyFileSync(RIPGREP, path.join(programs, "rg.wasm"));
const WALI = findWaliProbe();
if (WALI !== undefined) fs.copyFileSync(WALI, path.join(programs, "wali-probe.wasm"));
const ELF = findElfFixtures();
if (ELF !== undefined) {
  fs.copyFileSync(ELF.busybox, path.join(programs, "busybox"));
  fs.copyFileSync(ELF.probe, path.join(programs, "rv-probe"));
  fs.copyFileSync(ELF.dynamicProbe, path.join(programs, "rv-probe-dynamic"));
  fs.copyFileSync(ELF.musl, path.join(programs, path.basename(TEST_INTERPRETER)));
  for (const entry of alpineRoot(VIM_PACKAGES)) {
    const to = VIM.find(([from]) => from.test(entry.path))?.[1];
    if (to === undefined || entry.kind !== "file") continue;
    fs.mkdirSync(path.dirname(path.join(programs, to)), { recursive: true });
    fs.writeFileSync(path.join(programs, to), entry.bytes);
  }
}
for (const name of fs.readdirSync(programs)) fs.chmodSync(path.join(programs, name), 0o755);

/** The rows of the terminal as xterm.js paints them. */
const painted = (page: Page): Promise<string[]> =>
  page
    .locator('[data-terminal-backend="kernel"] .xterm-rows > div')
    .evaluateAll((rows) => rows.map((row) => (row.textContent ?? "").replaceAll("\u00a0", " ").trimEnd()));

/** Waits until the rows are as `shown` says. */
async function shows(page: Page, what: string, shown: (rows: readonly string[]) => boolean): Promise<string[]> {
  for (const started = Date.now(); ; await page.waitForTimeout(25)) {
    const rows = await painted(page);
    if (shown(rows)) return rows;
    assert.ok(Date.now() - started < 60_000, `${what}; the terminal shows\n${rows.join("\n")}`);
  }
}

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const browser = await privateContext();
try {
  const page = await browser.context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));
  await page.goto(`${server.origin}/`);
  await studioReady(page);
  // The page is without the style sheet of xterm.js, and then a whole screen is painted below what
  // the panel shows, where xterm.js leaves it out.
  await page.addStyleTag({ path: path.join(import.meta.dirname, "../../node_modules/@xterm/xterm/css/xterm.css") });
  await openTerminal(page);
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
  await seed(page, programs, BIN);

  let mark = await type(page, `${BIN}/probe.wasm args in "the studio" | cat -n`);
  await until(page, mark, /\r\n\s+1\s+in\r\n\s+2\s+the studio\r\n/u);
  check("a wasm program runs by path in the Studio terminal, its output through a shell pipe");

  mark = await type(page, `echo typed here | ${BIN}/probe.wasm upper; echo status $?`);
  await until(page, mark, /\r\nTYPED HERE\r\nstatus 0\r\n/u);
  check("it reads a pipe on stdin and the shell sees its exit status");

  mark = await type(page, `${BIN}/probe.wasm cat notes.txt > copy.txt && cmp notes.txt copy.txt && echo same`);
  await until(page, mark, /\r\nsame\r\n/u);
  check("it reads a project file by a relative path");

  mark = await type(page, `${BIN}/probe.wasm spin`);
  for (const started = Date.now(); !(await screen(page)).slice(mark).includes("spinning");) {
    assert.ok(Date.now() - started < 30_000, "the spinning program never printed");
    await page.waitForTimeout(25);
  }
  await page.keyboard.press("Control+C");
  mark = await type(page, "echo status $?");
  await until(page, mark, /\r\nstatus 130\r\n/u);
  check("^C on the terminal ends a wasm program that makes no system call, with status 130");

  if (WALI !== undefined) {
    mark = await type(
      page,
      `GREETING=studio ${BIN}/wali-probe.wasm env | grep GREETING; ${BIN}/wali-probe.wasm ids | head -4 | tail -1`
    );
    await until(page, mark, /\r\nGREETING=studio\r\ncwd \/\S+ \d+\r\n/u);
    mark = await type(page, `${BIN}/wali-probe.wasm signal | tail -2`);
    await until(page, mark, /\r\nbad signal -22\r\ndying\r\n/u);
    mark = await type(page, `${BIN}/wali-probe.wasm spin`);
    for (const started = Date.now(); !(await screen(page)).slice(mark).includes("spinning");) {
      assert.ok(Date.now() - started < 30_000, "the spinning WALI program never printed");
      await page.waitForTimeout(25);
    }
    await page.keyboard.press("Control+C");
    mark = await type(page, "echo status $?");
    await until(page, mark, /\r\nstatus 130\r\n/u);
    check("a WALI program reads its environment and working directory, runs a signal handler, and ends on ^C");
  }

  if (ELF !== undefined) {
    mark = await type(page, `${BIN}/busybox uname -m; ${BIN}/busybox sh -c 'echo $((6 * 7)) | ${BIN}/busybox tr 2 9'`);
    await until(page, mark, /\r\nriscv64\r\n49\r\n/u, 60_000);
    check("Alpine's riscv64 busybox runs in the Studio terminal: its shell forks and pipes into another");

    mark = await type(page, `${BIN}/rv-probe threads | tail -2`);
    await until(page, mark, /\r\nin turn: abcd\r\nechoed to a thread\r\n/u, 60_000);
    check("a riscv64 program runs threads");

    mark = await type(
      page,
      `cp ${BIN}/${path.basename(TEST_INTERPRETER)} ${TEST_INTERPRETER} && ${BIN}/rv-probe-dynamic args dynamically linked`
    );
    await until(page, mark, /\r\ndynamically\r\nlinked\r\n/u, 60_000);
    check("the dynamic linker loads a shared libc");

    mark = await type(page, `${BIN}/busybox sh -c 'echo started; ${BIN}/busybox sleep 100'`);
    for (const started = Date.now(); !/\r\nstarted\r\n/u.test((await screen(page)).slice(mark));) {
      assert.ok(Date.now() - started < 60_000, "the emulated shell never printed");
      await page.waitForTimeout(25);
    }
    await page.keyboard.press("Control+C");
    mark = await type(page, "echo status $?");
    await until(page, mark, /\r\nstatus 130\r\n/u);
    check("^C on the terminal ends the emulated shell and its child, with status 130");

    const before = await painted(page);
    const vim = `${BIN}/${path.basename(TEST_INTERPRETER)} --library-path ${BIN} ${BIN}/vim -u NONE -N`;
    await type(page, `TERMINFO=${BIN}/terminfo ${vim} --cmd "set ruler showmode" vim-note.txt`);
    // A line there is not is a ~, down to the last row, which tells of the file.
    const opened = await shows(
      page,
      "vim did not draw its screen",
      (rows) =>
        rows[0] === "" &&
        rows.slice(1, -1).every((row) => row === "~") &&
        rows.at(-1)?.startsWith('"vim-note.txt" [New]') === true
    );
    await page.keyboard.type("ifirst line");
    await page.keyboard.press("Enter");
    await page.keyboard.type("second lines");
    await page.keyboard.press("Backspace");
    await shows(
      page,
      "what is typed is not there",
      (rows) => rows[1] === "second line" && (rows.at(-1) ?? "").startsWith("-- INSERT --")
    );
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Home");
    await page.keyboard.type("the ");
    await page.keyboard.press("Escape");
    await shows(
      page,
      "the arrow keys do not move",
      (rows) => rows[0] === "the first line" && /1,4\s+All$/u.test(rows.at(-1) ?? "")
    );
    await page.keyboard.type("yyp:%s/line/row/");
    await page.keyboard.press("Enter");
    await shows(
      page,
      "the lines are not changed",
      (rows) => rows.slice(0, 3).join() === "the first row,the first row,second row"
    );
    // The panel is made taller, and then as it was.
    const panel = page.locator('[data-terminal-backend="kernel"]');
    await panel.evaluate((host) => void ((host as HTMLElement).style.height = "640px"));
    await shows(
      page,
      "vim did not follow the size of the panel",
      (rows) =>
        rows.length > opened.length &&
        rows[2] === "second row" &&
        rows.slice(3, -1).every((row) => row === "~") &&
        /3,1\s+All$/u.test(rows.at(-1) ?? "")
    );
    await panel.evaluate((host) => void ((host as HTMLElement).style.height = ""));
    await shows(
      page,
      "vim did not follow it back",
      (rows) => rows.length === opened.length && /3,1\s+All$/u.test(rows.at(-1) ?? "")
    );
    await page.keyboard.type(":wq");
    await page.keyboard.press("Enter");
    await shows(
      page,
      "the shell's screen is not back",
      (rows) => rows.some((row) => row !== "" && before.includes(row)) && !rows.includes("~")
    );
    mark = await type(page, "cat vim-note.txt; echo status $?");
    await until(page, mark, /\r\nthe first row\r\nthe first row\r\nsecond row\r\nstatus 0\r\n/u);
    check("Alpine's vim edits a file on the whole terminal, follows the panel's size and gives the screen back");
  }

  if (RIPGREP !== undefined) {
    mark = await type(page, `${BIN}/rg.wasm --version`);
    await until(page, mark, /\r\nripgrep \d+\.\d+\.\d+/u);
    mark = await type(page, `${BIN}/rg.wasm -c . notes.txt src | sort | head -3; echo status $?`);
    const listed = await until(page, mark, /status \d+\r\n/u);
    assert.match(listed, /notes\.txt:\d+/u, listed);
    check("ripgrep built for wasm32-wasip1 searches the project");
  }

  assert.deepEqual(pageErrors, [], "no page errors");
} finally {
  await browser.close();
  await server.close();
  fs.rmSync(programs, { recursive: true });
}
console.log(`kernel wasm browser test ok (${checks} checks)`);
