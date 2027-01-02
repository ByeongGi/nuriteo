/**
 * The instructions past RV64GC (crates/rv64-emu): Zba, Zbb, Zbs, Zicond and the others.
 *
 * - tests/fixtures/elf/extensions.c, which runs each on edge values and pseudo-random ones, and
 *   tries which encodings around them are instructions, by the interpreter alone and with the
 *   translator. Both must print what QEMU 10.0.0 did, in extensions.expected.txt. To write
 *   that file again, which takes podman and fetches QEMU from Alpine Linux:
 *
 *     node packages/process-runtime/test/elf-extensions.test.ts --write
 *
 * - The probe and the threads program built for a processor with all of them, and so their C
 *   library too, print what the plain builds do.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait } from "./harness.ts";

const EXPECTED = fileURLToPath(new URL("../../../tests/fixtures/elf/extensions.expected.txt", import.meta.url));
/** The last tries each encoding once, which no translator takes up: it is the interpreter's alone. */
const MODES = ["int", "float", "quiet", "memory", "decode"];
const title = (mode: string): string => `== ${mode}\n`;
const fixtures = requireElfFixtures();

/** QEMU's name for the processor: what of `riscv_hwprobe` there is for instructions, and nothing else. */
const QEMU_CPU = `rv64i,${[
  ..."mafdc",
  ...["zicsr", "zifencei", "zicbom", "zicbop", "zicboz", "zicond", "zihintntl", "zihintpause", "zimop", "zawrs"],
  ...["zfa", "zfh", "zfhmin", "zca", "zcb", "zcd", "zcmop", "zba", "zbb", "zbc", "zbkb", "zbkc", "zbs"]
]
  .map((name) => `${name}=on`)
  .join(",")}`;

if (process.argv.includes("--write")) {
  const script = [
    "apk add --no-cache qemu-riscv64 >&2",
    "qemu-riscv64 --version >&2",
    ...MODES.map((mode) => `echo "== ${mode}"; qemu-riscv64 -cpu ${QEMU_CPU} /fixtures/extensions ${mode}`)
  ].join(" && ");
  const mount = `${path.dirname(fixtures.extensions)}:/fixtures:ro`;
  const ran = spawnSync("podman", ["run", "--rm", "-v", mount, "docker.io/library/alpine:3.22", "sh", "-c", script], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"]
  });
  assert.equal(ran.status, 0, "QEMU did not run the program");
  fs.writeFileSync(EXPECTED, ran.stdout);
  process.exit(0);
}

const PROGRAMS = {
  extensions: fixtures.extensions,
  probe: fixtures.probe,
  "probe-extended": fixtures.extendedProbe,
  threads: fixtures.threads,
  "threads-extended": fixtures.extendedThreads
};
/** What a program prints that says nothing of the time or of its process id. */
const SAME: readonly (readonly [program: "probe" | "threads", args: readonly string[]])[] = [
  ["probe", ["args", "one", "two words", "한글"]],
  ["probe", ["files"]],
  ["probe", ["mem"]],
  ["probe", ["signal"]],
  ["probe", ["jump"]],
  ["probe", ["threads"]],
  ["probe", ["format"]],
  ["threads", ["fork"]],
  ["threads", ["many"]]
];

/** The extensions of `PROBED` in extensions.c that are there; an instruction of each runs, and none of the others'. */
const THERE = new Set([
  ...["zba", "zbb", "zbs", "zicboz", "zbc", "zbkb", "zbkc", "zfh", "zfhmin", "zfa", "zicond", "zimop", "zca", "zcb"],
  ...["zcd", "zcmop", "zawrs", "zicbom", "zaamo", "zalrsc", "v", "zvbb"]
]);
/**
 * Bits of hwprobe that extensions.c has no instruction for: F and D, C, Zihintntl and Zihintpause;
 * and those of vectors, which are elf-vectors.test.ts's: Zvbc, Zvkb, Zvfh, Zvfhmin and the five Zve*.
 */
const HINTS = [0n, 1n, 29n, 36n, 18n, 19n, 30n, 31n, 37n, 38n, 39n, 40n, 41n]
  .reduce((bits, bit) => bits | (1n << bit), 0n)
  .toString(16);

const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
for (const translate of [false, true]) {
  const machine = await bootMachine(undefined, [], { rv64: { ...rv64, translate } });
  const run = async (program: string, args: readonly string[]): Promise<string> => {
    const child = await spawn(machine, [program, ...args], { path: `/home/user/${program}`, env: ["GREETING=hi"] });
    const output = await drain(machine, child.stdoutFd);
    return `${output}${JSON.stringify(await wait(machine, child.pid))}\n`;
  };
  try {
    await installRoot(
      (await asRoot(machine)).shell,
      Object.entries(PROGRAMS).map(([name, file]) => ({
        kind: "file",
        path: `home/user/${name}`,
        mode: 0o755,
        bytes: new Uint8Array(fs.readFileSync(file))
      }))
    );
    await machine.shell.chdir("/workspace");
    const by = translate ? "translated" : "interpreted";
    const modes = translate ? MODES.slice(0, -1) : MODES;
    const whole = fs.readFileSync(EXPECTED, "utf8");
    const expected = translate ? whole.slice(0, whole.indexOf(title("decode"))) : whole;
    let printed = "";
    for (const mode of modes) {
      const output = await run("extensions", [mode]);
      assert.ok(output.endsWith('{"kind":"exited","code":0}\n'), `${mode} ended with ${output.slice(-200)}`);
      printed += title(mode) + output.slice(0, output.lastIndexOf("{"));
    }
    assert.deepEqual(printed.split("\n"), expected.split("\n"), `${by}, an instruction does not do what QEMU's does`);
    console.log(`  ok ${by}: ${expected.trimEnd().split("\n").length - modes.length} lines of results are QEMU's`);
    const [probed, rest] = (await run("extensions", ["probe"])).split("and of hints, and F, D and C: ");
    const told = (probed ?? "").trimEnd().split("\n");
    assert.ok(told.length > THERE.size);
    for (const line of told) {
      const name = line.slice(0, line.indexOf(":"));
      assert.equal(line, `${name}: ${THERE.has(name) ? "told, runs" : "not told, does not run"}`);
    }
    assert.equal(
      rest,
      `${HINTS}
blocks of 64 and 64 bytes, accesses across a boundary: 3
cbo.zero zeroed 64 bytes
AT_HWCAP: 20112d
PR_RISCV_SET_ICACHE_FLUSH_CTX: 0, of a thing there is not: 1
PR_RISCV_V_GET_CONTROL: 0
{"kind":"exited","code":0}
`
    );
    console.log(`  ok ${by}: riscv_hwprobe tells of ${THERE.size} extensions, and an instruction of just those runs`);
    for (const [program, args] of SAME)
      assert.equal(await run(`${program}-extended`, args), await run(program, args), `${program} ${args.join(" ")}`);
    console.log(`  ok ${by}: ${SAME.length} runs of programs built for all extensions print what the plain builds do`);
  } catch (failure) {
    throw await explain(machine, failure);
  } finally {
    await shutdown(machine);
  }
}
console.log("the extensions past RV64GC");
