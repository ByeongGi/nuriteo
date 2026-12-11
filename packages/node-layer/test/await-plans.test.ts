// The await rewrite reused from a stored plan gives the same bytes as a fresh rewrite and as the
// rewrite before plans existed, and a stored entry that is damaged, stale or someone else's is
// planned again rather than applied.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { AwaitPlan, AwaitPlanStore, FullAncestor, Parse } from "../src/async-context.ts";
import { applyPlan, planAwaits, rewriteAwaits, scriptAwaitRewriter, STORE_MIN_LENGTH } from "../src/async-context.ts";
import { AWAIT_STORE_DIR, guestAwaitStore } from "../src/await-store.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";

/** The acorn the layer's lib/ carries, loaded as the CommonJS it is (its package says ES module). */
function vendored(file: string): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  new Function("exports", "module", fs.readFileSync(path.resolve(import.meta.dirname, "../third_party/node/deps/acorn", file), "utf8"))(module.exports, module);
  return module.exports;
}
const acorn = vendored("acorn/dist/acorn.js") as { parse: (source: string, options: object) => ReturnType<Parse> };
const walk = vendored("acorn-walk/dist/walk.js")["fullAncestor"] as FullAncestor;
const options = { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, allowReturnOutsideFunction: true };
const parse: Parse = (source) => acorn.parse(source, options);
const load = (id: string): unknown => (id.endsWith("acorn/dist/acorn") ? acorn : { fullAncestor: walk });

/** The rewrite as it was before plans, kept verbatim as the reference output. */
function referenceRewrite(source: string): string | null {
  if (!source.includes("await")) return null;
  let program: ReturnType<Parse>;
  try {
    program = parse(source);
  } catch {
    return null;
  }
  type Edit = { readonly at: number; readonly text: string; readonly close: boolean; readonly span: number; readonly end?: number };
  const edits: Edit[] = [];
  const wrap = (node: ReturnType<Parse>, open: string, close: string): void => {
    edits.push({ at: node.start, text: open, close: false, span: node.end - node.start }, { at: node.end, text: close, close: true, span: node.end - node.start });
  };
  walk(program, (node, _state, ancestors) => {
    if (node.type === "AwaitExpression") wrap(node, "__vkA(__vkF(),", ")");
    const code = node.arguments?.[0];
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "eval" && code?.type === "Literal" && typeof code.value === "string") {
      const rewritten = referenceRewrite(code.value);
      if (rewritten !== null) edits.push({ at: code.start, end: code.end, text: JSON.stringify(rewritten), close: false, span: 0 });
    }
    if (node.type !== "ForOfStatement" || node.await !== true || node.body === undefined) return;
    let statement = node;
    for (let index = ancestors.length - 2; index >= 0 && ancestors[index]?.type === "LabeledStatement"; index--) statement = ancestors[index] ?? statement;
    wrap(statement, "{const __vkf=__vkF();", "__vkA(__vkf,0);}");
    wrap(node.body, "{__vkA(__vkf,0);", "}");
  });
  if (edits.length === 0) return null;
  edits.sort((a, b) => a.at - b.at || Number(b.close) - Number(a.close) || (a.close ? a.span - b.span : b.span - a.span));
  let out = "";
  let at = 0;
  for (const edit of edits) {
    out += source.slice(at, edit.at) + edit.text;
    at = edit.end ?? edit.at;
  }
  return out + source.slice(at);
}

const padding = `/*${"x".repeat(STORE_MIN_LENGTH)}*/\n`;
const inner = "async function g() { for await (const y of z) { await y; } return await (await h()); }";
const samples: Record<string, string> = {
  plain: "async function f() { const a = await b(); return await c(await a); }",
  arrow: "const f = async (x) => (await x) + await (async () => await 1)();",
  loops: "async function f() { outer: inner: for await (const x of y) { await x; continue outer; } for await (const z of w) await z; }",
  "eval with a JSON literal": `eval(${JSON.stringify(inner)}); eval(${JSON.stringify(`eval(${JSON.stringify(inner)})`)});`,
  "eval with a single-quoted literal": `eval('async function q() { return await \\x61(); }'); async function r() { await s; }`,
  "eval with no await": `eval("1 + 2"); async function t() { await u; }`,
  "await only in a comment": "// await nothing\nconst x = 1;",
  "does not parse": "async function f() { await }}",
  "non-ASCII": "async function ü() { return await \"ünïcode ✓\" + `${await 𝒳}`; }"
};
const next = fs.globSync("node_modules/.pnpm/next@*/node_modules/next/dist/compiled/next-server/*.js", { cwd: path.resolve(import.meta.dirname, "../../..") }).slice(0, 3);
for (const file of next) samples[path.basename(file)] = fs.readFileSync(path.resolve(import.meta.dirname, "../../..", file), "utf8");

for (const [name, body] of Object.entries(samples)) {
  for (const source of [body, padding + body]) {
    const expected = referenceRewrite(source);
    assert.equal(rewriteAwaits(source, parse, walk), expected, `${name}: the rewrite is the reference's`);
    const plan = planAwaits(source, parse, walk);
    const stored = JSON.parse(JSON.stringify(plan)) as AwaitPlan | null;
    assert.equal(stored === null ? null : applyPlan(source, stored), expected, `${name}: a plan read back from JSON gives the same bytes`);

    const entries = new Map<string, string>();
    const store: AwaitPlanStore = {
      read: (key) => (entries.has(key) ? (JSON.parse(entries.get(key) ?? "") as AwaitPlan | null) : undefined),
      write: (key, value) => void entries.set(key, JSON.stringify(value))
    };
    const first = scriptAwaitRewriter(load, store);
    assert.equal(first(source), expected, `${name}: the first process plans`);
    assert.equal(entries.size, source.length >= STORE_MIN_LENGTH && source.includes("await") ? 1 : 0, `${name}: only sources past the threshold are stored`);
    assert.equal(scriptAwaitRewriter(load, store)(source), expected, `${name}: another process reuses the plan`);
  }
}

// A plan that does not fit its source is never applied.
const source = padding + samples["plain"];
const plan = planAwaits(source, parse, walk) ?? [];
assert.throws(() => applyPlan(source, [[plan[0]?.[0] ?? 0, 0], [0, 1]]), /out of order/);
assert.throws(() => applyPlan(source, [[1, 0]]), /no piece/);
assert.throws(() => applyPlan(source, [[source.length + 1, 1]]), /out of order/);
assert.throws(() => applyPlan(source, [[0, "length" as unknown as number]]), /no piece/);
assert.throws(() => applyPlan(source, [[0, 5, []]]), /no string literal/);
const wrong: AwaitPlanStore = { read: () => [[3, 0]], write: () => undefined };
assert.equal(scriptAwaitRewriter(load, wrong)(source), referenceRewrite(source), "a plan that does not fit is planned again");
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
assert.ok(slot.startsWith(`${AWAIT_STORE_DIR}/`) && others.length === 0, `one entry in the store: ${[...files.keys()].join(", ")}`);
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

console.log(`await plans test ok: ${Object.keys(samples).length} sources (${next.length} of Next's server bundles) rewrite byte for byte as before, fresh and from a stored plan; damaged entries are planned again`);
