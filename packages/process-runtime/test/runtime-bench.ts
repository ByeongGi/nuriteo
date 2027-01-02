/**
 * How long programs of language runtimes compute, in CPU time of the guest's process.
 *
 * `node packages/process-runtime/test/runtime-bench.ts [name...]` prints a line of JSON for each:
 * the median of the rounds the program did after warming up, in milliseconds, and how long the
 * whole program took from the start of its runtime. To compare two versions of the translator,
 * run the two checkouts' copies in turn, several times each, and take the medians: one run says
 * more about the machine's load than about the translator.
 *
 * `GUEST_JIT=0` turns the runtime's own compiler off: V8's with `--jitless`, HotSpot's with
 * `-Xint`, PCRE2's with `pcre.jit=0`. `INTERPRET=1` has the emulator translate nothing. Needs
 * `pnpm build:elf-fixtures`.
 */
import fs from "node:fs";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, RUNTIME_ROOT, TCC_PACKAGES, type RootPackage } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, installRoot, shutdown, spawn, wait } from "./harness.ts";

const encoder = new TextEncoder();
const guestJit = process.env["GUEST_JIT"] !== "0";

/** A program for a runtime: it prints the milliseconds a round takes. */
type Work = { readonly file: string; readonly text: string; readonly run: readonly string[] };

/** Times `work` of numpy, whose operations look at the exception flags. */
function numpy(setup: string, work: string): Work {
  const text = `import time
import numpy as np
${setup}
took = []
for turn in range(25):
    start = time.process_time()
    ${work}
    took.append((time.process_time() - start) * 1000)
print(sorted(took[10:])[7])
`;
  return { file: "work.py", text, run: ["/usr/bin/python3", "work.py"] };
}

/**
 * Times `work()` of JavaScript for some seconds of CPU time, so that a busy machine does not leave it
 * with less compiled: the last quarter of its rounds.
 */
function script(work: string): Work {
  const text = `${work}
const took = [];
const spent = () => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };
while (spent() < 12000 || took.length < 8) {
  const before = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(before);
  took.push((user + system) / 1000);
}
const last = took.slice(-(took.length >> 2)).sort((a, b) => a - b);
console.log(last[last.length >> 1]);
`;
  return { file: "work.js", text, run: ["/usr/bin/node", ...(guestJit ? [] : ["--jitless"]), "work.js"] };
}

/** Times `work()` of Java likewise, by the mean of the last rounds: the clock of its CPU time is coarse. */
function java(work: string): Work {
  const text = `import java.util.*;
public class Work {
  ${work}
  public static void main(String[] args) {
    var process = (com.sun.management.OperatingSystemMXBean) java.lang.management.ManagementFactory.getOperatingSystemMXBean();
    var ends = new ArrayList<Long>();
    ends.add(process.getProcessCpuTime());
    for (long from = System.nanoTime(); System.nanoTime() - from < 10_000_000_000L || ends.size() < 9;) {
      work();
      ends.add(process.getProcessCpuTime());
    }
    int late = (ends.size() - 1) / 4;
    System.out.println((ends.get(ends.size() - 1) - ends.get(ends.size() - 1 - late)) / 1e6 / late);
  }
}
`;
  const home = "/usr/lib/jvm/java-21-openjdk/bin/java";
  return { file: "Work.java", text, run: [home, ...(guestJit ? [] : ["-Xint"]), "Work.java"] };
}

const WORKS: Readonly<Record<string, Work>> = {
  matmul: numpy("a = np.random.default_rng(7).random((200, 200))", "a @ a"),
  matmul32: numpy("a = np.random.default_rng(7).random((200, 200)).astype(np.float32)", "a @ a"),
  add: numpy("a = np.random.default_rng(7).random(200000)", "a + a * 0.5"),
  divide: numpy("a = np.random.default_rng(7).random(200000) + 1", "np.sqrt(1 / a)"),
  exp: numpy("a = np.random.default_rng(7).random(100000)", "np.exp(a)"),
  sum: numpy("a = np.random.default_rng(7).random(200000)", "a.sum()"),
  "js-fib": script("const fib = (n) => (n < 2 ? n : fib(n - 1) + fib(n - 2)); const work = () => fib(24);"),
  "js-floats": script(
    "function work() { let [x, s] = [0.5, 0]; for (let i = 0; i < 200000; i++) { x = x * 3.7 * (1 - x); s += x; } return s; }"
  ),
  // Which allocates all the time and has the collector run.
  "js-lists": script(
    "function work() { let sum = 0; for (let k = 0; k < 2000; k++) { let l = null; for (let i = 0; i < 100; i++) l = { v: i ^ k, n: l }; for (; l; l = l.n) sum = (sum + l.v) | 0; } return sum; }"
  ),
  "js-strings": script(
    "function work() { const m = new Map(); for (let i = 0; i < 30000; i++) { const k = `k${i % 997}`; m.set(k, (m.get(k) ?? 0) + i); } return m.size; }"
  ),
  "js-sort": script(
    "function work() { let s = 42; const a = Array.from({ length: 20000 }, () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff)); return a.sort((x, y) => x - y)[0]; }"
  ),
  "java-start": {
    ...java("static void work() {}"),
    text: "public class Work { public static void main(String[] a) { System.out.println(0); } }"
  },
  "java-fib": java(
    "static int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); } static int out; static void work() { out += fib(24); }"
  ),
  "java-maps": java(
    "static int out; static void work() { var m = new HashMap<Integer, Integer>(); for (int i = 0; i < 30000; i++) m.merge(i * 31 % 997, i, Integer::sum); out += m.size(); }"
  ),
  "java-sort": java(
    "static int out; static void work() { int[] a = new int[20000]; int s = 42; for (int i = 0; i < a.length; i++) a[i] = s = s * 1103515245 + 12345; Arrays.sort(a); out += a[0]; }"
  ),
  "java-strings": java(
    "static int out; static void work() { var b = new StringBuilder(); for (int i = 0; i < 30000; i++) { b.append(i); if (b.length() > 1000) b.setLength(0); } out += b.length(); }"
  ),
  // PHP's own compiler has no riscv64, that of its regular expressions does.
  pcre: {
    file: "work.php",
    text: `<?php
$text = str_repeat("the quick brown fox, 2024-05-17, jumps over user@example.com and 10.0.0.1; ", 2000);
$took = [];
for ($turn = 0; $turn < 12; $turn++) {
  $start = getrusage();
  preg_match_all('/[a-z.]+@[a-z]+\\.(?:com|org)|\\d{4}-\\d\\d-\\d\\d|(?:\\d{1,3}\\.){3}\\d{1,3}/', $text, $found);
  $end = getrusage();
  $took[] = ($end["ru_utime.tv_sec"] - $start["ru_utime.tv_sec"]) * 1e3 + ($end["ru_utime.tv_usec"] - $start["ru_utime.tv_usec"]) / 1e3;
}
$last = array_slice($took, 6);
sort($last);
echo count($found[0]) === 6000 ? $last[3] : "wrong", "\\n";
`,
    run: ["/usr/bin/php83", "-d", `pcre.jit=${guestJit ? 1 : 0}`, "-d", "pcre.backtrack_limit=100000000", "work.php"]
  },
  // A compiler that runs what it compiled where it wrote it.
  tcc: {
    file: "work.c",
    text: `#include <stdio.h>
#include <time.h>
int main(void) {
  unsigned x = 1, sum = 0;
  clock_t start = clock();
  for (int i = 0; i < 20000000; i++) { x = x * 1103515245 + 12345; sum += x >> 16; }
  clock_t end = clock();
  if (sum != 2570125989u) printf("wrong: %u\\n", sum);
  else printf("%f\\n", (end - start) * 1000.0 / CLOCKS_PER_SEC);
  return 0;
}
`,
    run: ["/usr/bin/tcc", "-run", "work.c"]
  }
};

const asked = process.argv.slice(2);
const names = asked.length === 0 ? Object.keys(WORKS) : asked;
const unknown = names.find((name) => WORKS[name] === undefined);
if (unknown !== undefined) throw new Error(`no work is called ${unknown}: ${Object.keys(WORKS).join(", ")}`);
const rv64 = await compileEmulator(fs.readFileSync(requireElfFixtures().emulator), {
  translate: process.env["INTERPRET"] === undefined
});
const machine = await bootMachine(undefined, [], { rv64 });
try {
  const root = await asRoot(machine);
  const has = (start: string): boolean => names.some((name) => name.startsWith(start));
  const packages: RootPackage[] = [
    ...RUNTIME_ROOT.filter(
      (name) => (name !== "openjdk21-jre-headless" || has("java-")) && (name !== "nodejs" || has("js-"))
    ),
    ...(has("tcc") ? TCC_PACKAGES : [])
  ];
  await installRoot(root.shell, [
    ...alpineRoot(packages),
    ...names.flatMap(
      (name) =>
        [
          { kind: "dir", path: `home/user/${name}`, mode: 0o755 },
          {
            kind: "file",
            path: `home/user/${name}/${WORKS[name]?.file}`,
            mode: 0o644,
            bytes: encoder.encode(WORKS[name]?.text)
          }
        ] as const
    )
  ]);
  for (const name of names) {
    const started = performance.now();
    const child = await spawn(
      machine,
      ["sh", "-c", `cd /home/user/${name} && exec "$@"`, "sh", ...(WORKS[name]?.run ?? [])],
      {
        path: "/bin/busybox",
        env: ["PATH=/usr/bin:/bin", "HOME=/home/user", "OPENBLAS_NUM_THREADS=1"]
      }
    );
    const output = await drain(machine, child.stdoutFd);
    const status = await wait(machine, child.pid);
    // After what the runtime warns of.
    const ms = Number.parseFloat(output.trim().split("\n").at(-1) ?? "");
    if (status.kind !== "exited" || status.code !== 0 || Number.isNaN(ms))
      console.error(`${name}: ${JSON.stringify(status)} ${output}`);
    console.log(JSON.stringify({ name, ms, whole: Math.round(performance.now() - started) }));
  }
} finally {
  await shutdown(machine);
}
