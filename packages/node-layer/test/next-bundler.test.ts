/**
 * Which bundler a Next.js command gets, through real guest processes and a stand-in for Next's CLI
 * at node_modules/next/dist/bin/next that prints what it was started with, and what a child it
 * starts as Next starts its dev server and workers was started with. No flag means webpack; an
 * explicit Turbopack request means Turbopack through @swissspidy/next-turbopack-wasi when it is
 * installed, and our message when it is not; a variable the user set is left to Next.
 */
import assert from "node:assert/strict";

import { DEFAULT_ENV, openSession } from "./harness.ts";

const APP = "/workspace/bundler-app";
const NEXT = "node_modules/next/dist/bin/next";
const SHOW = `({ IS_WEBPACK_TEST: process.env.IS_WEBPACK_TEST ?? null, TURBOPACK: process.env.TURBOPACK ?? null, bindings: process.env.__INTERNAL_CUSTOM_TURBOPACK_BINDINGS ?? null })`;
// Next sets TURBOPACK=1 once it chose Turbopack, then forks with its own environment.
const FAKE_NEXT = `
const { execFileSync } = require("node:child_process");
if (process.argv.includes("--turbopack") || process.env.TURBOPACK) process.env.TURBOPACK ??= "1";
const child = JSON.parse(execFileSync(process.execPath, ["-e", "console.log(JSON.stringify(${SHOW}))"], { encoding: "utf8" }));
console.log(JSON.stringify({ self: ${SHOW}, child }));
`;

type Seen = {
  readonly IS_WEBPACK_TEST: string | null;
  readonly TURBOPACK: string | null;
  readonly bindings: string | null;
};

const session = await openSession();
try {
  const { plumber } = session;
  await plumber.mkdir([`${APP}/node_modules/next/dist/bin`]);
  await plumber.writeFiles({
    [`${APP}/${NEXT}`]: FAKE_NEXT,
    [`${APP}/node_modules/next/package.json`]: JSON.stringify({ name: "next", version: "16.5.1" })
  });

  const next = async (
    args: readonly string[],
    env: Readonly<Record<string, string>> = {}
  ): Promise<{ code: number; stderr: string; seen?: { self: Seen; child: Seen } }> => {
    const run = await session.run({ argv: [NEXT, ...args], cwd: APP, env: { ...DEFAULT_ENV, ...env } });
    return {
      code: run.code,
      stderr: run.stderr,
      ...(run.code === 0 ? { seen: JSON.parse(run.stdout) as { self: Seen; child: Seen } } : {})
    };
  };
  const webpack: Seen = { IS_WEBPACK_TEST: "kernel-default", TURBOPACK: null, bindings: null };

  const plain = await session.run({ argv: ["-e", `console.log(JSON.stringify(${SHOW}))`], env: DEFAULT_ENV });
  assert.deepEqual(JSON.parse(plain.stdout), webpack);
  for (const command of [["dev"], ["build"], []]) {
    const run = await next(command);
    assert.deepEqual(run.seen, { self: webpack, child: webpack }, `next ${command.join(" ")}`);
  }
  console.log(
    "  ok with no flag every Node process starts with IS_WEBPACK_TEST=kernel-default, which Next reads as --webpack, and its children too"
  );

  for (const request of [
    { args: ["dev", "--turbopack"], env: {} },
    { args: ["build", "--turbo"], env: {} },
    { args: ["build"], env: { TURBOPACK: "1" } }
  ]) {
    const missing = await next(request.args, request.env);
    assert.equal(missing.code, 1, missing.stderr);
    assert.equal(missing.seen, undefined, "Next never ran");
    assert.match(missing.stderr, /its WebAssembly build is not installed/);
    assert.match(
      missing.stderr,
      /^ {2}npm pkg set 'overrides\.@swissspidy\/next-turbopack-wasi\.next=\$next' && npm install -D @swissspidy\/next-turbopack-wasi$/m
    );
  }
  console.log(
    "  ok next dev --turbopack, next build --turbo and TURBOPACK=1 next build without the WASI build exit 1 with our message and the line that installs it"
  );

  await plumber.mkdir([`${APP}/node_modules/@swissspidy/next-turbopack-wasi`]);
  await plumber.writeFiles({
    [`${APP}/node_modules/@swissspidy/next-turbopack-wasi/package.json`]: JSON.stringify({
      name: "@swissspidy/next-turbopack-wasi",
      version: "16.5.0-sandburg.7",
      main: "index.cjs",
      sandburg: { next: "16.5.0" }
    }),
    [`${APP}/node_modules/@swissspidy/next-turbopack-wasi/index.cjs`]: "module.exports = {};"
  });
  const turbopack: Seen = { IS_WEBPACK_TEST: null, TURBOPACK: "1", bindings: "@swissspidy/next-turbopack-wasi" };
  const flagged = await next(["dev", "--turbopack"]);
  assert.equal(flagged.code, 0, flagged.stderr);
  assert.deepEqual(flagged.seen, { self: turbopack, child: turbopack });
  assert.equal(
    flagged.stderr,
    "@swissspidy/next-turbopack-wasi 16.5.0-sandburg.7 is Turbopack from Next.js 16.5.0; this project has Next.js 16.5.1.\n"
  );
  assert.deepEqual((await next(["build"], { TURBOPACK: "1" })).seen, { self: turbopack, child: turbopack });
  console.log(
    "  ok with the WASI build installed, --turbopack starts Next without the webpack default and with the binding, its children inherit TURBOPACK=1, and a build for another Next release is named"
  );

  await plumber.writeFiles({
    [`${APP}/node_modules/next/package.json`]: JSON.stringify({ name: "next", version: "16.4.6" })
  });
  const minor = await next(["dev", "--turbopack"]);
  assert.equal(minor.code, 1, "a build from another minor release is refused before Next starts");
  assert.match(
    minor.stderr,
    /is Turbopack from Next\.js 16\.5\.0; this project has Next\.js 16\.4\.6\. A build from another minor release does not work with it\. Install a build for Next\.js 16\.4 /
  );
  await plumber.writeFiles({
    [`${APP}/node_modules/next/package.json`]: JSON.stringify({ name: "next", version: "16.5.1" })
  });
  console.log(
    "  ok a WASI build from another minor release of Next is refused with a message instead of Next's napi error at the end of the build"
  );

  // npm run dev: npm starts with the default and passes its environment to the script's next.
  const viaNpm = await session.run({
    argv: [
      "-e",
      `process.stdout.write(require("node:child_process").execFileSync(process.execPath, [${JSON.stringify(NEXT)}, "dev", "--turbopack"], { encoding: "utf8" }))`
    ],
    cwd: APP,
    env: DEFAULT_ENV
  });
  assert.equal(viaNpm.code, 0, viaNpm.stderr);
  assert.deepEqual(
    (JSON.parse(viaNpm.stdout) as { child: Seen }).child,
    turbopack,
    "the inherited default is dropped again"
  );
  console.log(
    "  ok a next dev --turbopack started by a process that had the default (npm run dev) still gets Turbopack"
  );

  const conflict = await next(["dev", "--turbopack"], { IS_WEBPACK_TEST: "1" });
  assert.equal(conflict.seen?.self.IS_WEBPACK_TEST, "1", "a value the user set stays, and Next reports the conflict");
  assert.equal(
    (await next(["build", "--webpack"], { IS_WEBPACK_TEST: "" })).seen?.self.IS_WEBPACK_TEST,
    "",
    "an emptied default stays empty"
  );
  console.log("  ok IS_WEBPACK_TEST the user set is left as set, so Next itself reports a conflict with --turbopack");
} finally {
  await session.close();
}
