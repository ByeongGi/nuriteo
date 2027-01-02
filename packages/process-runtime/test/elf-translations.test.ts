/**
 * Translations between processes. The machine holds the modules its processes made
 * (`CodeKeeper`), so a process has at once what the engine compiled for another that had the
 * same code, and only then:
 *
 * - what a keeper holds, and that it lets go of what was used longest ago;
 * - two translators give the same code the same module, whatever they translated before it;
 * - tests/fixtures/elf/translations.c: programs with other code at the same addresses, and
 *   programs that change theirs in each way there is, run what their memory has. They run one
 *   after another and twice, on one machine, so that each finds the others' modules held.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { CodeKeeper, RUNNER_KEEP } from "../../browser-host/src/kernel/code-keeper.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import type { ElfHost } from "../src/elf/host.ts";
import { Jit } from "../src/elf/jit.ts";
import { Machine } from "../src/elf/machine.ts";
import { PROT } from "../src/elf/rights.ts";
import { PAGE, Space } from "../src/elf/space.ts";
import { asRoot, bootMachine, drain, installRoot, shutdown, spawn, wait } from "./harness.ts";

const EMPTY = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));

{
  const keeper = new CodeKeeper(100);
  const keep = (name: string, bytes: number): boolean =>
    keeper.handle({ kind: RUNNER_KEEP, name, module: EMPTY, bytes });
  assert.ok(keep("a", 40) && keep("b", 40));
  assert.deepEqual([keeper.size, keeper.bytes], [2, 80]);
  // Again, so that it is the one used last, and counted once.
  assert.ok(keep("a", 40));
  assert.deepEqual([keeper.size, keeper.bytes], [2, 80]);
  assert.ok(keep("c", 40));
  assert.deepEqual(keeper.names, ["a", "c"]);
  // More than there is room for is not held, and takes nothing's place.
  assert.ok(keep("large", 101));
  assert.deepEqual(keeper.names, ["a", "c"]);
  for (const wrong of [
    { name: "d", module: {}, bytes: 1 },
    { name: 1, module: EMPTY, bytes: 1 },
    { name: "d", module: EMPTY, bytes: -50 },
    { name: "d", module: EMPTY, bytes: Number.NaN }
  ])
    assert.ok(keeper.handle({ kind: RUNNER_KEEP, ...wrong }));
  assert.deepEqual([keeper.names, keeper.bytes], [["a", "c"], 80]);
  assert.ok(!keeper.handle({ kind: "another message" }) && !keeper.handle(undefined));
  console.log("  ok a keeper holds so many bytes of modules and lets go of those used longest ago");
}

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(
  fs.readFileSync(new URL("../../../target/rv64-emu/wasm32-unknown-unknown/release/rv64_emu.wasm", import.meta.url))
);

{
  /** The names of the modules made when a fresh process runs the functions of `order`, which each loop, by function. */
  const namesOf = (order: readonly number[], value = 1): Map<number, string> => {
    const machine = Machine.create(rv64, 64 << 20);
    assert.ok(machine !== undefined);
    const space = new Space(machine.size - PAGE, {
      rights: machine.rights,
      zero: (from, to) => machine.bytes.fill(0, from, to),
      grow: (end) => machine.grow(end)
    });
    space.layout(16 << 20, 17 << 20, 18 << 20, 0);
    const code = space.map(PAGE);
    assert.ok(code !== undefined);
    space.protect(code, PAGE, PROT.read | PROT.write | PROT.exec);
    const names = new Map<number, string>();
    let running = -1;
    const jit = Jit.create({ machine, space, scratch: undefined } as unknown as ElfHost, rv64.maxPages, {
      keep: (name) => names.set(running, name)
    });
    assert.ok(jit !== undefined);
    for (const which of order) {
      running = which;
      const at = code + which * 64;
      // addi a0, a0, value + which; addi a1, a1, -1; bne a1, zero, -8; ecall
      [((value + which) << 20) | 0x50513, 0xfff5_8593, 0xfe05_9ce3, 0x73].forEach((word, index) =>
        machine.view.setUint32(at + index * 4, word, true)
      );
      machine.setNumber(10, 0);
      machine.setNumber(11, 1000);
      machine.pc = at;
      while (jit.run(1 << 16) === 0);
      assert.equal(machine.x(10), BigInt(1000 * (value + which)));
    }
    return names;
  };
  const [forward, backward, other] = [namesOf([0, 1, 2]), namesOf([2, 1, 0]), namesOf([0, 1, 2], 7)];
  assert.equal(new Set(forward.values()).size, 3);
  assert.deepEqual([...backward].sort(), [...forward].sort());
  assert.ok([...other.values()].every((name) => ![...forward.values()].includes(name)));
  console.log("  ok the same code at the same place is the same module, in whatever order it was translated");
}

const EXPECTED: readonly (readonly [args: readonly string[], output: string])[] = [
  [["code", "1"], "1\n"],
  [["code", "2"], "2\n"],
  [["rewrite"], "1 2 3 4 5 \n"],
  [["protect"], "before: 11\nchild, the same: 11\nchild, changed: 12\nchild: 0\nparent: 11\n"],
  [["trace"], "before: 21\npoked: 0\nchild: 21, then 22\nchild: 0\nparent: 21\n"],
  [["twice"], "one: 30000000, two: 30004000, one: 30000000\n"],
  [["remap"], "before: 31, after: 32\n"],
  [["beside"], "wrong: 0, sum: 2450\n"],
  [["toggles"], "wrong: 0\n"],
  [["patches"], "wrong: 0\n"],
  [["fence"], "wrong: 0\n"],
  [["threads"], "stale: 0\n"],
  [["order"], "amoswap: 0\nlr and sc: 0\n"]
];

const machine = await bootMachine(undefined, [], { rv64 });
try {
  const root = await asRoot(machine);
  const bytes = new Uint8Array(fs.readFileSync(fixtures.translations));
  await installRoot(root.shell, [{ kind: "file", path: "home/user/translations", mode: 0o755, bytes }]);
  for (let round = 0; round < 2; round += 1) {
    for (const [args, expected] of EXPECTED) {
      const child = await spawn(root, ["translations", ...args], { path: "/home/user/translations" });
      const output = await drain(root, child.stdoutFd);
      assert.deepEqual([output, await wait(root, child.pid)], [expected, { kind: "exited", code: 0 }], args.join(" "));
    }
  }
  console.log("  ok other code at the same address, and code changed in every way there is, runs as it is now");
} finally {
  await shutdown(machine);
}
console.log("translations between processes");
