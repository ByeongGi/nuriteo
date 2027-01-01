/**
 * How the memory under a riscv64 program's address space grows, and what a program gets on an
 * engine that refuses some of it (src/elf/machine.ts, src/elf/space.ts). `WebAssembly.Memory`
 * is replaced by one with limits, which this machine's engine does not have.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { Machine } from "../src/elf/machine.ts";
import { PAGE, Space } from "../src/elf/space.ts";

const MIB = 1 << 20;
const WASM_PAGE = 65_536;
const LIMIT = 4080 * MIB;
const emulator = await compileEmulator(fs.readFileSync(requireElfFixtures().emulator));
const Engine = WebAssembly.Memory;

/** Runs `work` on an engine that reserves at most `reserve` bytes for a memory and lets it have `commit`. */
function refusing(reserve: number, commit: number, work: () => void): void {
  class Refusing extends Engine {
    constructor(descriptor: WebAssembly.MemoryDescriptor) {
      if ((descriptor.maximum ?? 0) * WASM_PAGE > reserve) throw new RangeError("could not allocate memory");
      super(descriptor);
    }
    override grow(pages: number): number {
      if (this.buffer.byteLength + pages * WASM_PAGE > commit) throw new RangeError("unable to grow");
      return super.grow(pages);
    }
  }
  WebAssembly.Memory = Refusing;
  try {
    work();
  } finally {
    WebAssembly.Memory = Engine;
  }
}

function make(limit: number): { machine: Machine; space: Space } {
  const machine = Machine.create(emulator, limit);
  assert.ok(machine);
  const space = new Space(
    machine.limit - PAGE,
    (start, end) => machine.bytes.fill(0, start, end),
    undefined,
    (end) => machine.grow(end)
  );
  space.layout(PAGE, 16 * MIB, 16 * MIB, 0);
  return { machine, space };
}

{
  const { machine, space } = make(LIMIT);
  assert.equal(machine.limit, LIMIT);
  const first = machine.size;
  assert.ok(first <= 512 * MIB, "a program that maps little is given little");
  const reserved = space.map(2048 * MIB, 0, true) ?? assert.fail("a reservation");
  assert.equal(machine.size, first, "what is only reserved needs no memory");
  assert.equal(machine.bytes.byteLength, first);
  assert.ok(space.access(reserved + 1024 * MIB, PAGE));
  assert.ok(machine.size > reserved + 1024 * MIB, "what is made usable is there");
  machine.bytes[reserved + 1024 * MIB] = 1;
  const rest = space.map(LIMIT - reserved - 2048 * MIB - PAGE) ?? assert.fail("all that is left");
  assert.equal(machine.size, LIMIT);
  machine.view.setUint32(rest + 1024 * MIB, 7, true);
  assert.equal(machine.words[(rest + 1024 * MIB) / 4], 7);
  assert.equal(space.map(PAGE), undefined, "and no more");
}

// An engine that has not the room for the largest memory: the program may have less.
refusing(1536 * MIB, Number.MAX_SAFE_INTEGER, () => {
  const { machine, space } = make(LIMIT);
  assert.ok(machine.limit > 900 * MIB && machine.limit < 1024 * MIB);
  assert.equal(space.map(1024 * MIB), undefined);
  assert.ok(space.map(512 * MIB) !== undefined);
});

// One that refuses to let it grow: the mapping fails and what was there stays.
refusing(Number.MAX_SAFE_INTEGER, 700 * MIB, () => {
  const { machine, space } = make(LIMIT);
  const kept = space.map(16 * MIB) ?? assert.fail("a mapping");
  machine.bytes[kept] = 5;
  assert.equal(space.map(1024 * MIB), undefined);
  // Not twice what there was, which is refused, but what is needed.
  assert.ok(space.map(600 * MIB) !== undefined);
  assert.equal(machine.bytes[kept], 5);
  const reserved = space.map(512 * MIB, 0, true) ?? assert.fail("a reservation needs no memory");
  assert.equal(space.access(reserved + 256 * MIB, PAGE), false);
});

// One that refuses the size a program starts with: it grows from nothing by what it needs.
refusing(Number.MAX_SAFE_INTEGER, 100 * MIB, () => {
  const { machine, space } = make(LIMIT);
  assert.equal(machine.size, 0);
  assert.ok(space.map(32 * MIB) !== undefined);
  assert.equal(space.map(128 * MIB), undefined);
});

// And one that has no shared memory for it at all.
refusing(0, 0, () => assert.equal(Machine.create(emulator, LIMIT), undefined));

console.log("a program's memory grows as it maps, and an engine that refuses some of it leaves the program less");
