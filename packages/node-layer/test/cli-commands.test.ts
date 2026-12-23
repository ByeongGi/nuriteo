// Command lines that run no script of their own (`node -v`, `--help`, `-c`, `--test`), run in the
// layer and by host Node. Each once waited on stdin, or in the case of -c ran the file it checks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openSession } from "./harness.ts";

const FILES: Readonly<Record<string, string>> = {
  "side-effect.js": "console.log('ran');",
  "broken.js": "const = 1;",
  "module.mjs": "import 'node:fs'; console.log('ran');",
  "broken.mjs": "import { from 'node:fs';",
  "sum.test.js": `
const test = require('node:test');
const assert = require('node:assert');
test('adds', () => assert.equal(1 + 1, 2));
test('fails', { skip: process.env.PASS === '1' }, () => assert.equal(1, 2));
`
};
const DIR = "/workspace/cli-commands";
const host = fs.mkdtempSync(path.join(os.tmpdir(), "node-layer-cli-"));
const session = await openSession();
const layer = (argv: readonly string[], env: Readonly<Record<string, string>> = {}): ReturnType<typeof session.run> =>
  session.run({ argv, cwd: DIR, env, timeoutMs: 30_000 });
const onHost = (
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {}
): { readonly code: number | null; readonly stdout: string } => {
  const run = spawnSync(process.execPath, argv, {
    cwd: host,
    input: "",
    encoding: "utf8",
    env: { PATH: process.env["PATH"], HOME: host, ...env }
  });
  return { code: run.status, stdout: run.stdout };
};
/** The spec reporter's lines without their times. */
const settled = (text: string): string =>
  text.replace(/\([\d.]+ms\)/gu, "(ms)").replace(/duration_ms [\d.]+/gu, "duration_ms");

try {
  await session.plumber.writeFiles(
    Object.fromEntries(Object.entries(FILES).map(([name, text]) => [`${DIR}/${name}`, text]))
  );
  for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(host, name), text);

  for (const word of ["-v", "--version"]) {
    const run = await layer([word]);
    assert.deepEqual({ code: run.code, stdout: run.stdout }, onHost([word]));
  }
  const help = await layer(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^Usage: node \[options\] \[ script\.js \] \[arguments\]/u);
  assert.match(help.stdout, /--env-file/u);
  console.log("  ok -v, --version and --help answer and exit");

  for (const file of ["side-effect.js", "module.mjs"]) {
    const checked = await layer(["-c", file]);
    assert.deepEqual(
      { code: checked.code, stdout: checked.stdout },
      { code: 0, stdout: "" },
      `${file} is parsed, not run: ${checked.stderr}`
    );
  }
  for (const file of ["broken.js", "broken.mjs"]) {
    const broken = await layer(["--check", file]);
    assert.equal(broken.code, 1);
    assert.match(broken.stderr, /SyntaxError/u);
  }
  console.log("  ok -c checks a file's syntax without running it");

  for (const env of [{ PASS: "1" }, { PASS: "0" }]) {
    const run = await layer(["--test"], env);
    const expected = onHost(["--test"], env);
    assert.equal(run.code, expected.code, run.stderr);
    if (env.PASS === "1") assert.equal(settled(run.stdout), settled(expected.stdout));
    else assert.match(run.stdout, /ℹ pass 1\n[\s\S]*ℹ fail 1\n/u);
  }
  console.log("  ok --test finds and runs the test files, and its exit status says whether they passed");

  // Bindings outlive their line, `await` works at the top, an error does not end the session.
  const repl = await session.run({
    argv: ["-i"],
    cwd: DIR,
    env: { NODE_REPL_HISTORY: "" },
    stdin:
      "const six = 6; let a = 1\nclass Box { v = six * 7 }\nnew Box().v + a\nmissing\nrequire('path').sep\nawait Promise.resolve('waited')\n",
    timeoutMs: 30_000
  });
  assert.equal(repl.code, 0, repl.stderr);
  assert.match(
    repl.stdout,
    /> undefined\n> undefined\n> 43\n> Uncaught ReferenceError: missing is not defined\n[\s\S]*> '\/'\n> 'waited'\n/u
  );
  console.log("  ok -i is the REPL");

  const unsupported = await layer(["--run", "build"]);
  assert.equal(unsupported.code, 9);
  assert.match(unsupported.stderr, /--run is not supported in this environment: use `npm run <script>` instead/u);
  console.log("  ok an option the layer cannot honor fails at once and says so");
} finally {
  await session.close();
  fs.rmSync(host, { recursive: true, force: true });
}
console.log("node layer command lines ok");
