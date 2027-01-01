/** The `mmap` arena over a wasm memory stand-in: placement, reuse, zeroing, and growth. */
import assert from "node:assert/strict";

import { Arena, PAGE } from "../src/wali/arena.ts";
import type { ArenaMemory } from "../src/wali/arena.ts";
import { Wali } from "../src/wali/host.ts";
import type { WaliProcess } from "../src/wali/host.ts";

const WASM_PAGE = 65_536;

/** A memory of `pages` wasm pages that may grow to `limit`; `foreign` grows it behind the arena's back. */
function memory(pages: number, limit: number): ArenaMemory & { bytes: Uint8Array; foreign(pages: number): void } {
  const resize = (bytes: Uint8Array, extra: number): Uint8Array<ArrayBuffer> => {
    const grown = new Uint8Array(bytes.byteLength + extra * WASM_PAGE);
    grown.set(bytes);
    return grown;
  };
  const state = {
    bytes: new Uint8Array(pages * WASM_PAGE),
    size: () => state.bytes.byteLength,
    grow(extra: number): boolean {
      if (state.bytes.byteLength + extra * WASM_PAGE > limit * WASM_PAGE) return false;
      state.bytes = resize(state.bytes, extra);
      return true;
    },
    zero: (start: number, end: number) => void state.bytes.fill(0, start, end),
    move: (to: number, from: number, length: number) => void state.bytes.copyWithin(to, from, from + length),
    foreign(extra: number): void {
      state.bytes = resize(state.bytes, extra).fill(0xee, state.bytes.byteLength);
    }
  };
  return state;
}

const isZero = (bytes: Uint8Array, start: number, length: number): boolean =>
  bytes.subarray(start, start + length).every((byte) => byte === 0);

{
  const mem = memory(1, 4);
  const arena = new Arena(mem);
  assert.equal(arena.base, WASM_PAGE);
  const a = arena.map(1);
  const b = arena.map(PAGE + 1);
  assert.equal(a, WASM_PAGE);
  assert.equal(b, WASM_PAGE + PAGE);
  assert.equal(mem.size(), 2 * WASM_PAGE);
  assert.equal(arena.map(0), undefined);
  assert.ok(arena.owns(WASM_PAGE, 3 * PAGE));
  assert.ok(!arena.owns(WASM_PAGE, 4 * PAGE));
  assert.ok(!arena.owns(WASM_PAGE + 1, PAGE));
  assert.ok(!arena.owns(0, PAGE));
  console.log("  ok mappings are whole pages placed one after another, growing the memory");
}

{
  const mem = memory(1, 4);
  const arena = new Arena(mem);
  const a = arena.map(2 * PAGE) ?? 0;
  const b = arena.map(PAGE) ?? 0;
  mem.bytes.fill(0xaa, a, a + 3 * PAGE);
  assert.ok(arena.unmap(a, 2 * PAGE));
  assert.ok(!arena.unmap(a + 1, PAGE));
  const c = arena.map(PAGE);
  assert.equal(c, a);
  assert.ok(isZero(mem.bytes, a, PAGE));
  assert.equal(mem.bytes[a + PAGE], 0xaa);
  assert.equal(arena.map(2 * PAGE), b + PAGE);
  assert.equal(arena.map(PAGE), a + PAGE);
  assert.ok(isZero(mem.bytes, a + PAGE, PAGE));
  console.log("  ok unmapped pages are handed out again as zeros, first fit");
}

{
  const mem = memory(1, 4);
  const arena = new Arena(mem);
  const a = arena.map(4 * PAGE) ?? 0;
  mem.bytes.fill(0xbb, a, a + 4 * PAGE);
  // The last mapping gives its pages back to the top, and the next one starts there, zeroed.
  assert.ok(arena.unmap(a + PAGE, 3 * PAGE));
  assert.ok(!arena.owns(a, 2 * PAGE));
  assert.equal(arena.map(2 * PAGE), a + PAGE);
  assert.ok(isZero(mem.bytes, a + PAGE, 2 * PAGE));
  // Unmapping what was never mapped, or is already free, is not an error.
  assert.ok(arena.unmap(a + 40 * PAGE, PAGE));
  assert.ok(arena.unmap(0, PAGE));
  console.log("  ok unmapping the last pages lowers the top");
}

{
  const mem = memory(1, 4);
  const arena = new Arena(mem);
  const a = arena.map(2 * PAGE) ?? 0;
  const hole = arena.map(PAGE) ?? 0;
  const tail = arena.map(PAGE) ?? 0;
  assert.ok(!arena.mapAt(tail + PAGE, PAGE));
  assert.ok(!arena.mapAt(0, PAGE));
  arena.unmap(hole, PAGE);
  mem.bytes.fill(0xcc, a, tail + PAGE);
  assert.ok(arena.mapAt(hole, PAGE));
  assert.ok(isZero(mem.bytes, hole, PAGE));
  assert.equal(arena.map(PAGE), tail + PAGE);
  assert.ok(arena.mapAt(a, PAGE));
  assert.ok(isZero(mem.bytes, a, PAGE));
  assert.equal(mem.bytes[a + PAGE], 0xcc);
  console.log("  ok a fixed mapping replaces pages the arena owns and no others");
}

{
  const mem = memory(1, 4);
  const arena = new Arena(mem);
  const a = arena.map(2 * PAGE) ?? 0;
  mem.bytes.fill(0xdd, a, a + 2 * PAGE);
  // The last mapping grows in place.
  assert.equal(arena.remap(a, 2 * PAGE, 5 * PAGE, false), a);
  assert.equal(mem.bytes[a + 2 * PAGE - 1], 0xdd);
  assert.ok(isZero(mem.bytes, a + 2 * PAGE, 3 * PAGE));
  const wall = arena.map(PAGE) ?? 0;
  assert.equal(wall, a + 5 * PAGE);
  assert.equal(arena.remap(a, 5 * PAGE, 6 * PAGE, false), undefined);
  // Shrinking frees the tail, and growing back into it stays in place.
  assert.equal(arena.remap(a, 5 * PAGE, 2 * PAGE, false), a);
  mem.bytes.fill(0xdd, a + 2 * PAGE, a + 5 * PAGE);
  assert.equal(arena.remap(a, 2 * PAGE, 4 * PAGE, false), a);
  assert.ok(isZero(mem.bytes, a + 2 * PAGE, 2 * PAGE));
  // Past the wall it has to move, and takes its bytes along.
  mem.bytes.fill(0x11, a, a + 4 * PAGE);
  const moved = arena.remap(a, 4 * PAGE, 8 * PAGE, true) ?? 0;
  assert.equal(moved, wall + PAGE);
  assert.ok(mem.bytes.subarray(moved, moved + 4 * PAGE).every((byte) => byte === 0x11));
  assert.ok(isZero(mem.bytes, moved + 4 * PAGE, 4 * PAGE));
  assert.equal(arena.map(4 * PAGE), a);
  assert.equal(arena.remap(a + 100 * PAGE, PAGE, 2 * PAGE, true), undefined);
  assert.equal(arena.remap(a, PAGE, 0, true), undefined);
  console.log("  ok mremap grows in place into free pages, shrinks, and moves only when it may");
}

{
  const mem = memory(1, 2);
  const arena = new Arena(mem);
  const a = arena.map(8 * PAGE) ?? 0;
  assert.equal(arena.map(16 * PAGE + 1), undefined);
  assert.equal(arena.remap(a, 8 * PAGE, 32 * PAGE, true), undefined);
  assert.equal(arena.map(8 * PAGE), a + 8 * PAGE);
  assert.equal(mem.size(), 2 * WASM_PAGE);
  console.log("  ok a memory at its limit refuses the mapping and keeps the others");
}

{
  const mem = memory(1, 8);
  const arena = new Arena(mem);
  const a = arena.map(PAGE) ?? 0;
  // The program grows the memory itself: those pages are its own.
  mem.foreign(1);
  const b = arena.map(PAGE) ?? 0;
  assert.equal(b, 3 * WASM_PAGE);
  assert.ok(mem.bytes.subarray(2 * WASM_PAGE, 3 * WASM_PAGE).every((byte) => byte === 0xee));
  // What the arena had grown below them is still its to hand out.
  assert.equal(arena.map(PAGE), a + PAGE);
  assert.equal(arena.remap(b, PAGE, 2 * PAGE, false), b);
  console.log("  ok pages the program grew itself are left alone");
}

{
  // Two threads over one shared memory. The engine tells a thread of another's growth a moment
  // after it, and until then the thread's `buffer` has the old length; growing by nothing asks.
  const shared = new WebAssembly.Memory({ initial: 1, maximum: 16, shared: true });
  const before = shared.buffer;
  let told = false;
  const late = {
    get buffer() {
      return told ? shared.buffer : before;
    },
    grow(pages: number): number {
      told = true;
      return shared.grow(pages);
    }
  };
  const process = { sys: {}, argv: [], envp: [] } as unknown as WaliProcess;
  const [first, second] = [new Wali(process), new Wali(process)];
  first.attach(shared, undefined);
  second.attach(late as unknown as WebAssembly.Memory, undefined, first.arena.state);
  const a = first.arena.map(PAGE) ?? 0;
  const b = first.arena.map(2 * WASM_PAGE) ?? 0;
  first.bytes().fill(0xcc, a, b + 2 * WASM_PAGE);
  told = false;
  assert.equal(second.span(b, 2 * WASM_PAGE)[2 * WASM_PAGE - 1], 0xcc);
  told = false;
  assert.ok((second.words(b + 4)?.length ?? 0) * 4 > b);
  assert.ok(first.arena.unmap(b, 2 * WASM_PAGE));
  told = false;
  assert.equal(second.arena.map(WASM_PAGE), b);
  assert.ok(isZero(first.bytes(), b, WASM_PAGE));
  assert.equal(first.bytes()[b - 1], 0xcc);
  console.log("  ok a thread the engine has not told of another's growth neither takes its pages nor misses them");
}

console.log("wali arena ok");
