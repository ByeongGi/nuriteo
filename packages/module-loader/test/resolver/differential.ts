/**
 * Resolves every harvested pair with this resolver and with host Node, and compares the
 * resolved URL or path, or the error code and message.
 *
 *   node packages/module-loader/test/resolver/differential.ts <project-dir>... [--out report.json]
 *
 * Each project directory needs a node_modules tree. The resolver runs with Node's own default
 * conditions (including `node-addons`) and no substitution table, so any difference is the
 * algorithm's.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import process from "node:process";

import { pathToFileUrl } from "../../src/paths.ts";
import { Resolver } from "../../src/resolver/resolver.ts";
import type { ResolveOutcome } from "../../src/resolver/resolver.ts";
import { hostFs } from "../host-fs.ts";
import { harvest } from "./corpus.ts";
import type { Pair } from "./corpus.ts";
import type { Answer } from "./oracle.ts";

export const NODE_DEFAULT_CONDITIONS = {
  import: ["node", "import", "module-sync", "node-addons"],
  require: ["require", "node", "node-addons", "module-sync"]
};

export function format(pair: Pair, outcome: ResolveOutcome): Answer {
  if (!outcome.ok) return { ok: false, code: outcome.failure.code, message: outcome.failure.message };
  const { resolution } = outcome;
  if (resolution.kind === "url") return { ok: true, value: resolution.url };
  if (resolution.kind === "builtin")
    return { ok: true, value: pair.mode === "require" ? pair.specifier : `node:${resolution.name}` };
  if (pair.mode === "require") return { ok: true, value: resolution.path };
  const url = pathToFileUrl(resolution.path);
  url.search = resolution.search;
  url.hash = resolution.hash;
  return { ok: true, value: url.href };
}

export function askNode(pairs: readonly Pair[], cwd: string = process.cwd()): Answer[] {
  const run = spawnSync(
    process.execPath,
    ["--expose-internals", "--no-warnings", new URL("./oracle.ts", import.meta.url).pathname],
    {
      input: JSON.stringify(pairs),
      maxBuffer: 1 << 30,
      cwd,
      env: { ...process.env, NODE_PATH: "" }
    }
  );
  if (run.status !== 0) throw new Error(`oracle failed: ${run.stderr.toString()}`);
  return JSON.parse(run.stdout.toString());
}

export type Mismatch = { readonly pair: Pair; readonly node: Answer; readonly ours: Answer };

export function compare(pairs: readonly Pair[], node: readonly Answer[], ours: readonly Answer[]): Mismatch[] {
  const mismatches: Mismatch[] = [];
  pairs.forEach((pair, at) => {
    const expected = node[at];
    const actual = ours[at];
    if (expected === undefined || actual === undefined) throw new Error(`no answer for pair ${at}`);
    if (JSON.stringify(expected) !== JSON.stringify(actual)) mismatches.push({ pair, node: expected, ours: actual });
  });
  return mismatches;
}

function classify(mismatch: Mismatch): string {
  const { node, ours, pair } = mismatch;
  const side = (answer: Answer) => (answer.ok ? "ok" : answer.code);
  const kind = node.ok === ours.ok && !node.ok && !ours.ok && node.code === ours.code ? "message" : "outcome";
  return `${pair.mode} ${side(node)} -> ${side(ours)} (${kind})`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outAt = args.indexOf("--out");
  const out = outAt === -1 ? undefined : args[outAt + 1];
  const roots = args.filter((arg, at) => arg !== "--out" && at !== outAt + 1);
  if (roots.length === 0) throw new Error("usage: differential.ts <project-dir>... [--out report.json]");
  const pairs = await harvest(roots);
  const started = performance.now();
  const node = askNode(pairs);
  const nodeMs = performance.now() - started;
  const resolver = new Resolver({ conditions: NODE_DEFAULT_CONDITIONS, substitutions: null, cwd: process.cwd() });
  const ourStarted = performance.now();
  const ours = pairs.map((pair) =>
    format(pair, resolver.resolveSync({ specifier: pair.specifier, parent: pair.parent, mode: pair.mode }, hostFs))
  );
  const ourMs = performance.now() - ourStarted;
  const mismatches = compare(pairs, node, ours);
  const classes = new Map<string, number>();
  for (const mismatch of mismatches) classes.set(classify(mismatch), (classes.get(classify(mismatch)) ?? 0) + 1);
  const byMode = (mode: Pair["mode"]) => pairs.filter((pair) => pair.mode === mode).length;
  const failures = node.filter((answer) => !answer.ok).length;
  console.log(
    `pairs ${pairs.length} (import ${byMode("import")}, require ${byMode("require")}; node errors ${failures})`
  );
  console.log(
    `match ${pairs.length - mismatches.length}/${pairs.length} = ${(((pairs.length - mismatches.length) / pairs.length) * 100).toFixed(3)}%`
  );
  console.log(
    `time: node oracle ${nodeMs.toFixed(0)} ms (includes process start), ours ${ourMs.toFixed(0)} ms, fs requests ${resolver.stats.fsRequests}`
  );
  for (const [name, count] of [...classes].sort((a, b) => b[1] - a[1]))
    console.log(`  ${String(count).padStart(6)}  ${name}`);
  for (const mismatch of mismatches.slice(0, 40)) console.log(JSON.stringify(mismatch));
  if (out !== undefined)
    fs.writeFileSync(
      out,
      JSON.stringify({ pairs: pairs.length, mismatches, classes: Object.fromEntries(classes) }, null, 1)
    );
}
