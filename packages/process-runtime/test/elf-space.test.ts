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
import { KIND, PROT, RIGHT } from "../src/elf/rights.ts";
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
  const space = new Space(machine.limit - PAGE, {
    rights: machine.rights,
    zero: (start, end) => machine.bytes.fill(0, start, end),
    grow: (end) => machine.grow(end)
  });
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

// What the program may do with each page, and with it and the next together.
{
  const { machine, space } = make(64 * MIB);
  const { rights } = machine;
  const at = space.map(8 * PAGE) ?? assert.fail("room");
  const page = at / PAGE;
  const lacks = (addr: number, length: number, right: number): number | undefined => {
    const found = rights.lacking(addr, length, right);
    return found === undefined ? undefined : found - page;
  };
  const kinds = (): (readonly [number, number, number])[] =>
    space.kinds(at, at + 8 * PAGE).map(([from, to, kind]) => [from / PAGE - page, to / PAGE - page, kind]);
  const tables = (): number[][] =>
    (["read", "readRun", "write", "writeRun"] as const).map((name) => [
      ...new Uint8Array(machine.memory.buffer, machine.tables.own[name] + page, 8)
    ]);
  assert.equal(lacks(at, 1, RIGHT.read), 0, "a page is mapped with no access");
  space.protect(at, 8 * PAGE, PROT.read | PROT.write);
  space.protect(at + 2 * PAGE, 2 * PAGE, PROT.read);
  space.protect(at + 5 * PAGE, PAGE, 0);
  assert.deepEqual(kinds(), [
    [0, 2, 3],
    [2, 4, 1],
    [4, 5, 3],
    [5, 6, 0],
    [6, 8, 3]
  ]);
  assert.deepEqual(tables(), [
    [1, 1, 1, 1, 1, 0, 1, 1],
    [2, 2, 2, 2, 1, 0, 2, 1],
    [1, 1, 0, 0, 1, 0, 1, 1],
    [2, 1, 0, 0, 1, 0, 2, 1]
  ]);
  assert.equal(lacks(at + 2 * PAGE - 1, 1, RIGHT.write), undefined);
  assert.equal(lacks(at + 2 * PAGE - 1, 2, RIGHT.write), 2, "the first page that lacks it");
  assert.equal(lacks(at, 5 * PAGE, RIGHT.read), undefined);
  assert.equal(lacks(at, 5 * PAGE + 1, RIGHT.read), 5);
  space.protect(at, PAGE, PROT.write);
  assert.equal(lacks(at, 1, RIGHT.read), undefined, "what may be written may be read");
  space.protect(at, PAGE, PROT.exec);
  assert.equal(lacks(at, 1, RIGHT.read), 0, "what may only be run may not");
  assert.equal(lacks(at, 1, RIGHT.exec), undefined);
  space.mark(at, 2 * PAGE, KIND.pastEnd, true);
  assert.equal(lacks(at + PAGE, 1, RIGHT.read), 1, "past the end of a file is nothing");
  space.protect(at, 2 * PAGE, PROT.read);
  assert.equal(lacks(at + PAGE, 1, RIGHT.read), 1, "whatever the program asks for");
  space.mark(at, 2 * PAGE, KIND.pastEnd, false);
  assert.equal(lacks(at, 2 * PAGE, RIGHT.read), undefined);
  space.unmap(at, 3 * PAGE);
  assert.equal(lacks(at, 1, RIGHT.read), 0);
  assert.equal(rights.kind(page + 3), PROT.read, "and the pages after stay as they are");

  // A mapping that grows down to what is touched below it, and leaves a gap to what is there.
  const stack = at + 64 * PAGE;
  assert.ok(space.mapAt(stack, PAGE));
  space.assign(stack, stack + PAGE, PROT.read | PROT.write | KIND.growsDown);
  assert.ok(!space.growDown(stack - 20 * PAGE, MIB, 64 * PAGE), "too near to the mapping below");
  assert.ok(space.growDown(stack - 20 * PAGE, MIB, 16 * PAGE));
  assert.equal(lacks(stack - 20 * PAGE, 21 * PAGE, RIGHT.write), undefined);
  assert.equal(space.growsFrom(stack), stack - 20 * PAGE);
  assert.ok(!space.growDown(stack - 30 * PAGE, 24 * PAGE, 0), "longer than it may get");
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

{
  // Two threads of a process, each with its own copy of the ranges, against a plain set of pages.
  const PAGES = 64;
  const BASE = 16 * MIB;
  const { machine, space: first } = make(LIMIT);
  const memory = { rights: machine.rights, zero: () => undefined, grow: () => true };
  const threads = [first, new Space(machine.limit - PAGE, memory, first.state)] as const;
  const model = new Map<number, boolean>();
  let seed = 7;
  const below = (most: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return (seed >>> 8) % most;
  };
  for (let round = 0; round < 4000; round += 1) {
    const space = threads[below(2)] ?? first;
    const from = below(PAGES);
    const count = 1 + below(Math.min(6, PAGES - from));
    const [addr, length] = [BASE + from * PAGE, count * PAGE];
    const pages = Array.from({ length: count }, (_, index) => from + index);
    const reserved = below(2) === 0;
    switch (below(3)) {
      case 0:
        assert.equal(
          space.free(addr, addr + length),
          pages.every((page) => !model.has(page))
        );
        assert.ok(space.mapAt(addr, length, reserved));
        for (const page of pages) model.set(page, reserved);
        break;
      case 1:
        assert.ok(space.unmap(addr, length));
        for (const page of pages) model.delete(page);
        break;
      default:
        assert.equal(
          space.has(addr, length),
          pages.every((page) => model.has(page))
        );
        assert.ok(space.access(addr, length));
        for (const page of pages) if (model.has(page)) model.set(page, false);
    }
    const seen = (threads[below(2)] ?? first).mapped.flatMap(([start, end, kept]) =>
      Array.from({ length: (end - start) / PAGE }, (_, index) => `${(start - BASE) / PAGE + index} ${kept}`)
    );
    assert.deepEqual(
      seen,
      [...model].sort(([a], [b]) => a - b).map(([page, kept]) => `${page} ${kept}`),
      `round ${round}`
    );
  }
  console.log("threads that map and unmap by turns see one address space");
}

{
  // As many regions as there may be: a hole in one is refused and changes nothing.
  const { space } = make(LIMIT);
  const at = (region: number): number => 64 * MIB + region * 4 * PAGE;
  let regions = 0;
  while (space.mapAt(at(regions), 3 * PAGE, true)) regions += 1;
  assert.equal(space.mapped.length, regions);
  assert.ok(!space.unmap(at(2) + PAGE, PAGE));
  assert.ok(space.has(at(2), 3 * PAGE));
  assert.ok(space.unmap(at(2), 3 * PAGE));
  assert.ok(space.mapAt(at(2), 3 * PAGE, true));
  assert.equal(space.mapped.length, regions);
  console.log(`a space holds ${regions} regions, and what would make one more is undone`);
}

console.log("a program's memory grows as it maps, and an engine that refuses some of it leaves the program less");
