/**
 * How long programs of language runtimes compute, in CPU time of the guest's process.
 *
 * `node packages/process-runtime/test/runtime-bench.ts [name...]` prints a line of JSON for each:
 * the median of the rounds the program did after warming up, in milliseconds. To compare two
 * versions of the translator, run the two checkouts' copies in turn, several times each, and take
 * the medians: one run says more about the machine's load than about the translator.
 *
 * `INTERPRET=1` translates nothing. Needs `pnpm build:elf-fixtures`.
 */
import fs from "node:fs";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, RUNTIME_ROOT } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, installRoot, shutdown, spawn, wait } from "./harness.ts";

const encoder = new TextEncoder();

/** Times `work` of numpy, whose operations look at the exception flags. */
const numpy = (setup: string, work: string): string => `import time
import numpy as np
${setup}
took = []
for turn in range(25):
    start = time.process_time()
    ${work}
    took.append((time.process_time() - start) * 1000)
print(sorted(took[10:])[7])
`;

const WORKS: Readonly<Record<string, string>> = {
  matmul: numpy("a = np.random.default_rng(7).random((200, 200))", "a @ a"),
  matmul32: numpy("a = np.random.default_rng(7).random((200, 200)).astype(np.float32)", "a @ a"),
  add: numpy("a = np.random.default_rng(7).random(200000)", "a + a * 0.5"),
  divide: numpy("a = np.random.default_rng(7).random(200000) + 1", "np.sqrt(1 / a)"),
  exp: numpy("a = np.random.default_rng(7).random(100000)", "np.exp(a)"),
  sum: numpy("a = np.random.default_rng(7).random(200000)", "a.sum()")
};

const asked = process.argv.slice(2);
const names = asked.length === 0 ? Object.keys(WORKS) : asked;
const rv64 = await compileEmulator(fs.readFileSync(requireElfFixtures().emulator), {
  translate: process.env["INTERPRET"] === undefined
});
const machine = await bootMachine(undefined, [], { rv64 });
try {
  const root = await asRoot(machine);
  const packages = RUNTIME_ROOT.filter((name) => name !== "openjdk21-jre-headless" && name !== "nodejs");
  await installRoot(root.shell, [
    ...alpineRoot(packages),
    ...names.map(
      (name) =>
        ({
          kind: "file",
          path: `home/user/${name}.py`,
          mode: 0o644,
          bytes: encoder.encode(WORKS[name] ?? "")
        }) as const
    )
  ]);
  for (const name of names) {
    const child = await spawn(machine, ["python3", `/home/user/${name}.py`], {
      path: "/usr/bin/python3",
      env: ["PATH=/usr/bin:/bin", "HOME=/home/user", "OPENBLAS_NUM_THREADS=1"]
    });
    const output = await drain(machine, child.stdoutFd);
    await wait(machine, child.pid);
    console.log(JSON.stringify({ name, ms: Number(output) }));
  }
} finally {
  await shutdown(machine);
}
