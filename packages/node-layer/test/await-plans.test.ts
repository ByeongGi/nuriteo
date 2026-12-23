// The await rewrite reused from a stored plan gives the same bytes as a fresh rewrite, the rewrite
// of code that compiles still compiles and keeps its line count, and a stored entry that is
// damaged, stale or someone else's is planned again rather than applied.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { Acorn, AwaitPlan, AwaitPlanStore, Parse } from "../src/async-context.ts";
import {
  applyPlan,
  awaitRewriter,
  contentHash,
  planAwaits,
  rewriteAwaits,
  STORE_MIN_LENGTH
} from "../src/async-context.ts";
import { AWAIT_STORE_DIR, guestAwaitStore } from "../src/await-store.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";

/** The acorn the layer's lib/ carries, loaded as the CommonJS it is (its package says ES module). */
function vendored(file: string): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  new Function(
    "exports",
    "module",
    fs.readFileSync(path.resolve(import.meta.dirname, "../third_party/node/deps/acorn", file), "utf8")
  )(module.exports, module);
  return module.exports;
}
const fullAncestor = vendored("acorn-walk/dist/walk.js")["fullAncestor"] as Acorn["fullAncestor"];
const acorn = { ...(vendored("acorn/dist/acorn.js") as Omit<Acorn, "fullAncestor">), fullAncestor } as Acorn;
const options = { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, allowReturnOutsideFunction: true };
const parse: Parse = (source) => acorn.parse(source, options) as ReturnType<Parse>;
const scriptAwaitRewriter = (_load: unknown, store?: AwaitPlanStore): ((source: string) => string | null) =>
  awaitRewriter(acorn, "script", store);
const load = undefined;

/** Whether `source` compiles as a function body, as CommonJS code does. */
function compiles(source: string): boolean {
  try {
    new Function(source);
    return true;
  } catch {
    return false;
  }
}

/** The rewrite with no store: what every stored or reused plan must reproduce byte for byte. */
const referenceRewrite = (source: string): string | null => rewriteAwaits(source, parse, fullAncestor);

const padding = `/*${"x".repeat(STORE_MIN_LENGTH)}*/\n`;
const inner = "async function g() { for await (const y of z) { await y; } return await (await h()); }";
const samples: Record<string, string> = {
  plain: "async function f() { const a = await b(); return await c(await a); }",
  arrow: "const f = async (x) => (await x) + await (async () => await 1)();",
  loops:
    "async function f() { outer: inner: for await (const x of y) { await x; continue outer; } for await (const z of w) await z; }",
  "eval with a JSON literal": `eval(${JSON.stringify(inner)}); eval(${JSON.stringify(`eval(${JSON.stringify(inner)})`)});`,
  "eval with a single-quoted literal": `eval('async function q() { return await \\x61(); }'); async function r() { await s; }`,
  "eval with no await": `eval("1 + 2"); async function t() { await u; }`,
  "await only in a comment": "// await nothing\nconst x = 1;",
  "does not parse": "async function f() { await }}",
  "non-ASCII": 'async function ü() { return await "ünïcode ✓" + `${await 𝒳}`; }',
  "every construct":
    "async function f() { try { await a; } catch { await b; } finally { c(); } for await (const x of y) { await x; } { await using r = q; } const g = async () => await h(await i); }"
};
const next = fs
  .globSync("node_modules/.pnpm/next@*/node_modules/next/dist/compiled/next-server/*.js", {
    cwd: path.resolve(import.meta.dirname, "../../..")
  })
  .slice(0, 3);
for (const file of next)
  samples[path.basename(file)] = fs.readFileSync(path.resolve(import.meta.dirname, "../../..", file), "utf8");

for (const [name, body] of Object.entries(samples)) {
  for (const source of [body, padding + body]) {
    const expected = referenceRewrite(source);
    if (expected !== null && compiles(source)) {
      assert.ok(compiles(expected), `${name}: the rewrite compiles`);
      assert.equal(
        expected.split("\n").length,
        source.split("\n").length,
        `${name}: the rewrite keeps every line where it was`
      );
      assert.equal(
        referenceRewrite(expected),
        null,
        `${name}: rewritten source (a rewritten function's toString) is not rewritten again`
      );
    }
    const plan = planAwaits(source, parse, fullAncestor);
    const stored = JSON.parse(JSON.stringify(plan)) as AwaitPlan | null;
    assert.equal(
      stored === null ? null : applyPlan(source, stored),
      expected,
      `${name}: a plan read back from JSON gives the same bytes`
    );

    const entries = new Map<string, string>();
    const store: AwaitPlanStore = {
      read: (key) => (entries.has(key) ? (JSON.parse(entries.get(key) ?? "") as AwaitPlan | null) : undefined),
      write: (key, value) => void entries.set(key, JSON.stringify(value))
    };
    const first = scriptAwaitRewriter(load, store);
    assert.equal(first(source), expected, `${name}: the first process plans`);
    assert.equal(
      entries.size,
      source.length >= STORE_MIN_LENGTH && source.includes("await") ? 1 : 0,
      `${name}: only sources past the threshold are stored`
    );
    assert.equal(scriptAwaitRewriter(load, store)(source), expected, `${name}: another process reuses the plan`);
  }
}

// A plan that does not fit its source is never applied.
const source = padding + samples["plain"];
const plan = planAwaits(source, parse, fullAncestor) ?? [];
assert.throws(
  () =>
    applyPlan(source, [
      [plan[0]?.[0] ?? 0, 0],
      [0, 1]
    ]),
  /out of order/
);
assert.throws(() => applyPlan(source, [[1, 0]]), /no piece/);
assert.throws(() => applyPlan(source, [[source.length + 1, 1]]), /out of order/);
assert.throws(() => applyPlan(source, [[0, "length" as unknown as number]]), /no piece/);
assert.throws(() => applyPlan(source, [[0, 5, []]]), /no string literal/);
const wrong: AwaitPlanStore = { read: () => [[3, 0]], write: () => undefined };
assert.equal(
  scriptAwaitRewriter(load, wrong)(source),
  referenceRewrite(source),
  "a plan that does not fit is planned again"
);
const damaged: AwaitPlanStore = { read: () => "garbage" as unknown as AwaitPlan, write: () => undefined };
assert.equal(scriptAwaitRewriter(load, damaged)(source), referenceRewrite(source), "a damaged plan is planned again");

/** Enough of a process's file system for the store: whole-file reads, writes, renames. */
function fakeSys(files: Map<string, Uint8Array>): Sys {
  const open = new Map<number, string>();
  const enoent = (): never => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  return {
    mkdirat: () => undefined,
    gettid: () => 7,
    getpid: () => 7,
    nuriteo_readfile: (_dirfd: number, file: string) => {
      const buf = files.get(String(file)) ?? enoent();
      return { statbuf: { st_size: buf.byteLength }, buf };
    },
    openat: (_dirfd: number, file: string) => {
      files.set(String(file), new Uint8Array());
      open.set(3, String(file));
      return 3;
    },
    write: (fd: number, buf: Uint8Array) => {
      const file = open.get(fd) ?? enoent();
      const prior = files.get(file) ?? new Uint8Array();
      const next = new Uint8Array(prior.byteLength + buf.byteLength);
      next.set(prior);
      next.set(buf, prior.byteLength);
      files.set(file, next);
      return buf.byteLength;
    },
    close: (fd: number) => void open.delete(fd),
    renameat2: (_a: number, from: string, _b: number, to: string) => {
      files.set(String(to), files.get(String(from)) ?? enoent());
      files.delete(String(from));
    },
    unlinkat: (_dirfd: number, file: string) => void files.delete(String(file))
  } as unknown as Sys;
}

const files = new Map<string, Uint8Array>();
const guest = (): ((text: string) => string | null) => scriptAwaitRewriter(load, guestAwaitStore(fakeSys(files)));
const expected = referenceRewrite(source);
assert.equal(guest()(source), expected);
const [slot = "", ...others] = [...files.keys()];
assert.ok(
  slot.startsWith(`${AWAIT_STORE_DIR}/`) && others.length === 0,
  `one entry in the store: ${[...files.keys()].join(", ")}`
);
assert.equal(guest()(source), expected, "a plan read from the guest's file system gives the same bytes");
const entry = new TextDecoder().decode(files.get(slot) ?? new Uint8Array());
for (const [what, text] of [
  ["torn", entry.slice(0, entry.length - 5)],
  ["a payload that does not match its hash", entry.replace(/\[\[(\d)/, "[[9$1")],
  ["another source's key", entry.replace(/^[^-]+-/, "0000-")],
  ["empty", ""]
] as const) {
  files.set(slot, new TextEncoder().encode(text));
  assert.equal(guest()(source), expected, `a ${what} entry is planned again`);
  assert.equal(new TextDecoder().decode(files.get(slot)), entry, `a ${what} entry is replaced by a whole one`);
}

// Plans whose keys hash to the same first slot are both kept, so neither is planned again in every process.
{
  const firstSlot = new Map<string, string>();
  let pair: [string, string] | undefined;
  for (let index = 0; pair === undefined; index++) {
    const key = `v1-${index}`;
    const slot = contentHash(key).slice(0, 3);
    const earlier = firstSlot.get(slot);
    if (earlier === undefined) firstSlot.set(slot, key);
    else pair = [earlier, key];
  }
  const store = guestAwaitStore(fakeSys(new Map()));
  for (const [at, key] of pair.entries()) store.write(key, [[at, 0]]);
  for (const [at, key] of pair.entries())
    assert.deepEqual(
      store.read(key),
      [[at, 0]],
      `${key} is kept beside ${pair[1 - at]}, whose key shares its first slot`
    );
}

console.log(
  `await plans test ok: ${Object.keys(samples).length} sources (${next.length} of Next's server bundles) compile after the rewrite and rewrite byte for byte alike, fresh and from a stored plan; damaged entries are planned again`
);
