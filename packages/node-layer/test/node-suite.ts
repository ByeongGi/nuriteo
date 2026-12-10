// Runs the vendored slice of Node's test/parallel through the layer and prints a pass/fail/skip baseline.
// Usage: node packages/node-layer/test/node-suite.ts [--json <path>] [--only <substring>] [--jobs <n>] [--timeout <ms>]
//        node packages/node-layer/test/node-suite.ts --select <node-source>/test/parallel
//          prints the sample for TEST_SLICE.tests and the literal fixtures the runnable part of it reads.
import fs from "node:fs";
import path from "node:path";

import { DEFAULT_ENV, openSession } from "./harness.ts";
import type { GuestRun, Session } from "./harness.ts";

const AREAS = [
  { area: "fs", pattern: /^test-fs-/, cap: 110 },
  { area: "path", pattern: /^test-path/, cap: 40 },
  { area: "events", pattern: /^test-event/, cap: 40 },
  { area: "util", pattern: /^test-util/, cap: 40 },
  { area: "buffer", pattern: /^test-buffer/, cap: 50 },
  { area: "stream", pattern: /^test-stream/, cap: 80 },
  { area: "timers", pattern: /^test-timers/, cap: 40 },
  { area: "string_decoder", pattern: /^test-string-decoder/, cap: 40 },
  { area: "url", pattern: /^test-(url|whatwg-url)/, cap: 40 },
  { area: "os", pattern: /^test-os/, cap: 40 },
  { area: "child_process", pattern: /^test-child-process-/, cap: 120 },
  { area: "signals", pattern: /^test-(signal-|process-kill-|process-remove-all-signal|sigint-)/, cap: 20 },
  { area: "tty", pattern: /^test-(tty|ttywrap)-/, cap: 20 },
  { area: "zlib", pattern: /^test-zlib/, cap: 100 },
  { area: "crypto", pattern: /^test-crypto-(hash|hmac|oneshot-hash|default-shake|random)/, cap: 40 },
  { area: "net", pattern: /^test-net-/, cap: 80 },
  { area: "http", pattern: /^test-http-/, cap: 100 },
  { area: "dgram", pattern: /^test-dgram-/, cap: 40 },
  { area: "dns", pattern: /^test-dns/, cap: 20 }
] as const;
type Area = (typeof AREAS)[number]["area"];

const mod = (names: string): RegExp => new RegExp(`require\\(['"](node:)?(${names})['"]\\)`);

/**
 * Source features the layer does not provide yet; a test matching one is skipped before it runs.
 * A rule naming `except` does not apply to tests of those areas, which exercise the part that exists.
 */
const PREFILTER: readonly { readonly reason: string; readonly pattern: RegExp; readonly except?: readonly Area[] }[] = [
  { reason: "needs CLI flags or env (// Flags: / // Env: header)", pattern: /^\/\/ (Flags|Env):/m },
  { reason: "needs TLS, HTTPS, or HTTP/2", pattern: /require\(['"](node:)?(https|http2|tls)['"]\)|common\/(http2|tls)|hasCrypto/ },
  { reason: "needs sockets/net/http/dns", pattern: /require\(['"](node:)?(net|http|dgram|dns)['"]\)|common\/(net|dns|udp)/, except: ["net", "http", "dgram", "dns"] },
  { reason: "needs crypto beyond digests and random", pattern: /require\(['"](node:)?crypto['"]\)|common\/crypto|\bcrypto\.\w|globalThis\.crypto|webcrypto/, except: ["crypto", "zlib"] },
  { reason: "needs worker_threads", pattern: /new Worker\(/ },
  { reason: "needs internals", pattern: /require\(['"]internal\/|internalBinding\(/ },
  { reason: "needs ESM", pattern: /\bimport\(|\.mjs['"`]/ },
  { reason: "needs inspector", pattern: mod("inspector") },
  { reason: "needs vm contexts", pattern: mod("vm") },
  { reason: "needs process.binding", pattern: /process\.binding\(/ },
  { reason: "needs cluster", pattern: mod("cluster") },
  { reason: "needs fixtures outside the slice", pattern: /fixtures\.(path|readSync|fileURL|readKey)\(\s*[^'"\s)]|fixturesDir/ }
];

type Outcome =
  | { readonly kind: "pass" }
  | { readonly kind: "fail"; readonly how: "exit" | "timeout" | "crash"; readonly code: number | null; readonly firstLine: string; readonly errorLine: string }
  | { readonly kind: "skip"; readonly by: "prefilter" | "test"; readonly reason: string };

type TestResult = {
  readonly name: string;
  readonly area: Area;
  readonly outcome: Outcome;
  readonly ms: number;
  readonly missing: Record<string, string[]>;
  readonly stderr: string;
};

function areaOf(name: string): Area | undefined {
  return AREAS.find((entry) => entry.pattern.test(name))?.area;
}

function prefilter(source: string, area: Area | undefined): string | undefined {
  return PREFILTER.find((rule) => !(area !== undefined && rule.except?.includes(area)) && rule.pattern.test(source))?.reason;
}

function literalFixtures(source: string): string[] {
  return [...source.matchAll(/fixtures\.(?:path|readSync|fileURL)\(\s*((?:'[^']*'|"[^"]*")(?:\s*,\s*(?:'[^']*'|"[^"]*"))*)/g)].map((match) =>
    path.posix.join("test/fixtures", ...[...(match[1] ?? "").matchAll(/['"]([^'"]*)['"]/g)].map((part) => part[1] ?? ""))
  );
}

/** An even stride over the sorted area files, so the sample spans each area instead of its alphabetical head. */
function stride<T>(items: readonly T[], cap: number): T[] {
  if (items.length <= cap) return [...items];
  return Array.from({ length: cap }, (_, i) => items[Math.floor((i * items.length) / cap)]).filter((item): item is T => item !== undefined);
}

function select(parallelDir: string): void {
  const files = fs.readdirSync(parallelDir).filter((name) => name.endsWith(".js")).sort();
  const tests = AREAS.flatMap(({ pattern, cap }) => stride(files.filter((name) => pattern.test(name)), cap));
  const fixtures = new Set<string>();
  for (const name of tests) {
    const source = fs.readFileSync(path.join(parallelDir, name), "utf8");
    if (prefilter(source, areaOf(name)) === undefined) literalFixtures(source).forEach((file) => fixtures.add(file));
  }
  console.log(JSON.stringify({ tests, fixtures: [...fixtures].sort() }, null, 2));
}

const vendoredTest = path.resolve(import.meta.dirname, "../third_party/node/test");
const GUEST_ROOT = "/workspace/node/test";
const SKIP_MARKER = /^1\.\.0 # Skipped:?\s*(.*)$/m;

function listTree(root: string, prefix = ""): string[] {
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.posix.join(prefix, entry.name);
    return entry.isDirectory() ? listTree(root, rel) : [rel];
  });
}

function classify(run: GuestRun): Outcome {
  const skipped = SKIP_MARKER.exec(run.stdout);
  if (run.code === 0 && skipped !== null) return { kind: "skip", by: "test", reason: skipped[1] ?? "" };
  if (run.code === 0) return { kind: "pass" };
  const lines = run.stderr.split("\n").filter((line) => line.trim() !== "");
  return {
    kind: "fail",
    how: "exit",
    code: run.code,
    firstLine: lines[0] ?? "",
    errorLine: lines.find((line) => /^\s*(\w*Error|\w*Exception|Uncaught|AssertionError|\s*code: )/.test(line)) ?? lines[0] ?? ""
  };
}

type Options = { readonly json: string | undefined; readonly only: string | undefined; readonly jobs: number; readonly timeoutMs: number };

function parseOptions(args: readonly string[]): Options {
  const value = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args[index + 1];
  };
  return { json: value("--json"), only: value("--only"), jobs: Number(value("--jobs") ?? "4"), timeoutMs: Number(value("--timeout") ?? "30000") };
}

async function seededSession(files: Readonly<Record<string, Uint8Array>>): Promise<Session> {
  const session = await openSession();
  await session.plumber.writeFiles(files);
  return session;
}

async function runAll(options: Options): Promise<TestResult[]> {
  const all = listTree(vendoredTest);
  const files = Object.fromEntries(all.map((rel) => [`${GUEST_ROOT}/${rel}`, new Uint8Array(fs.readFileSync(path.join(vendoredTest, rel)))]));
  const queue: { name: string; area: Area }[] = [];
  const results: TestResult[] = [];
  for (const rel of all.filter((file) => file.startsWith("parallel/")).sort()) {
    const name = rel.slice("parallel/".length);
    const area = areaOf(name);
    if (area === undefined || (options.only !== undefined && !name.includes(options.only))) continue;
    const reason = prefilter(fs.readFileSync(path.join(vendoredTest, rel), "utf8"), area);
    if (reason !== undefined) results.push({ name, area, outcome: { kind: "skip", by: "prefilter", reason }, ms: 0, missing: {}, stderr: "" });
    else queue.push({ name, area });
  }
  const total = queue.length;
  let done = 0;
  async function lane(): Promise<void> {
    let session = await seededSession(files);
    try {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        const { name, area } = next;
        const started = performance.now();
        let result: TestResult;
        try {
          // Node's runner gives each concurrent test its own tmpdir through TEST_THREAD_ID; a test that leaves an undeletable tmpdir then fails alone.
          const env = { ...DEFAULT_ENV, TEST_THREAD_ID: String(total - queue.length) };
          const run = await session.run({ argv: [`${GUEST_ROOT}/parallel/${name}`], cwd: "/workspace/node", env, timeoutMs: options.timeoutMs });
          result = { name, area, outcome: classify(run), ms: performance.now() - started, missing: run.missing, stderr: run.stderr.slice(0, 4000) };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          const how = /timed? ?out/i.test(text) ? "timeout" : "crash";
          result = { name, area, outcome: { kind: "fail", how, code: null, firstLine: text, errorLine: text }, ms: performance.now() - started, missing: {}, stderr: "" };
          // A guest that never exited can leave the plumber pumping its pipes; a fresh kernel isolates the next test.
          await session.close().catch(() => undefined);
          session = await seededSession(files);
        }
        results.push(result);
        done += 1;
        const label = result.outcome.kind === "fail" ? `FAIL ${result.outcome.errorLine.slice(0, 120)}` : result.outcome.kind;
        console.log(`[${done}/${total}] ${name} ${label} (${Math.round(result.ms)}ms)`);
      }
    } finally {
      await session.close().catch(() => undefined);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, options.jobs) }, () => lane()));
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

function report(results: readonly TestResult[], wallMs: number): void {
  const rows = AREAS.map(({ area }) => {
    const mine = results.filter((result) => result.area === area);
    const count = (predicate: (outcome: Outcome) => boolean): number => mine.filter((result) => predicate(result.outcome)).length;
    return {
      area,
      vendored: mine.length,
      pass: count((o) => o.kind === "pass"),
      fail: count((o) => o.kind === "fail"),
      "skip(test)": count((o) => o.kind === "skip" && o.by === "test"),
      "skip(prefilter)": count((o) => o.kind === "skip" && o.by === "prefilter")
    };
  });
  const sum = (key: "vendored" | "pass" | "fail" | "skip(test)" | "skip(prefilter)"): number => rows.reduce((total, row) => total + row[key], 0);
  console.table([...rows, { area: "total", vendored: sum("vendored"), pass: sum("pass"), fail: sum("fail"), "skip(test)": sum("skip(test)"), "skip(prefilter)": sum("skip(prefilter)") }]);

  const reasons = new Map<string, number>();
  for (const { outcome } of results) if (outcome.kind === "skip") reasons.set(`${outcome.by}: ${outcome.reason}`, (reasons.get(`${outcome.by}: ${outcome.reason}`) ?? 0) + 1);
  console.log("skip reasons:");
  for (const [reason, count] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(`  ${count}  ${reason}`);

  const missing = new Map<string, Set<string>>();
  for (const result of results) {
    for (const [binding, members] of Object.entries(result.missing)) {
      for (const member of members) {
        const key = `${binding}.${member}`;
        missing.set(key, (missing.get(key) ?? new Set()).add(result.name));
      }
    }
  }
  const reported = results.filter((result) => Object.keys(result.missing).length > 0).length;
  const everywhere = [...missing].filter(([, tests]) => tests.size === reported).map(([member]) => member).sort();
  console.log(`binding members read but not provided by all ${reported} runs that reported (bootstrap and test/common): ${everywhere.join(", ")}`);
  console.log("binding members read but not provided by only some runs (runs reading each):");
  for (const [member, tests] of [...missing].filter(([, tests]) => tests.size < reported).sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))) {
    console.log(`  ${tests.size}  ${member}  e.g. ${[...tests].slice(0, 3).join(", ")}`);
  }

  console.log("failures:");
  for (const { name, outcome } of results) if (outcome.kind === "fail") console.log(`  ${name} [${outcome.how}${outcome.code === null ? "" : ` ${outcome.code}`}] ${outcome.errorLine.trim().slice(0, 200)}`);
  console.log(`ran ${results.filter((result) => !(result.outcome.kind === "skip" && result.outcome.by === "prefilter")).length} tests in ${(wallMs / 1000).toFixed(1)}s`);
}

const args = process.argv.slice(2);
const selectDir = args.includes("--select") ? args[args.indexOf("--select") + 1] : undefined;
if (selectDir !== undefined) {
  select(selectDir);
} else {
  const options = parseOptions(args);
  const started = performance.now();
  const results = await runAll(options);
  report(results, performance.now() - started);
  if (options.json !== undefined) fs.writeFileSync(options.json, `${JSON.stringify(results, null, 2)}\n`);
}
