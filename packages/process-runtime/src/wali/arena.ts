// Where `mmap` puts its pages: the part of a wasm memory above its initial size. A wasm memory
// has no holes and never shrinks, so unmapped pages go to a free list and are handed out again.

/** The page size wali-musl is built with (`PAGESIZE`). */
export const PAGE = 4096;
const WASM_PAGE = 65_536;

/** The wasm memory the arena lives in; lengths and addresses are in bytes. */
export type ArenaMemory = {
  size(): number;
  /** Grows by `pages` wasm pages; false when the memory is at its limit. */
  grow(pages: number): boolean;
  zero(start: number, end: number): void;
  move(to: number, from: number, length: number): void;
};

type Range = readonly [start: number, end: number];

export function pageUp(length: number): number {
  return Math.ceil(length / PAGE) * PAGE;
}

export class Arena {
  readonly #memory: ArenaMemory;
  /** The first address the arena may hand out: the end of the memory the module started with. */
  readonly base: number;
  /** Every page in `[base, top)` is mapped or on the free list. */
  #top: number;
  /** The highest `top` so far: pages below it may hold old data, pages above it are fresh zeros. */
  #high: number;
  /** The memory's size after the arena last grew it; a larger size means the program grew it itself. */
  #seen: number;
  /** Unmapped ranges inside `[base, top)`: sorted, disjoint, never touching each other or `top`. */
  #free: Range[] = [];

  constructor(memory: ArenaMemory) {
    this.#memory = memory;
    this.base = pageUp(memory.size());
    this.#top = this.base;
    this.#high = this.base;
    this.#seen = memory.size();
  }

  /** Whether `[addr, addr + length)` lies in pages the arena has handed out or freed. */
  owns(addr: number, length: number): boolean {
    return addr % PAGE === 0 && addr >= this.base && addr + pageUp(length) <= this.#top;
  }

  /** Maps `length` bytes of zeros anywhere; undefined when the memory cannot grow that far. */
  map(length: number): number | undefined {
    const size = pageUp(length);
    if (size === 0) return undefined;
    const index = this.#free.findIndex(([start, end]) => end - start >= size);
    const found = this.#free[index];
    if (found !== undefined) {
      const [start, end] = found;
      if (end - start === size) this.#free.splice(index, 1);
      else this.#free[index] = [start + size, end];
      this.#memory.zero(start, start + size);
      return start;
    }
    return this.#extend(size);
  }

  /** Maps zeros over pages the arena already owns, as `MAP_FIXED` does; false for any other address. */
  mapAt(addr: number, length: number): boolean {
    if (!this.owns(addr, length)) return false;
    const end = addr + pageUp(length);
    this.#free = this.#free.flatMap(([start, stop]): Range[] => {
      if (stop <= addr || start >= end) return [[start, stop]];
      const kept: Range[] = [];
      if (start < addr) kept.push([start, addr]);
      if (stop > end) kept.push([end, stop]);
      return kept;
    });
    this.#memory.zero(addr, end);
    return true;
  }

  /** Unmaps the pages of `[addr, addr + length)` the arena owns; false when `addr` is not on a page. */
  unmap(addr: number, length: number): boolean {
    if (addr % PAGE !== 0) return false;
    const start = Math.max(addr, this.base);
    const end = Math.min(addr + pageUp(length), this.#top);
    if (start >= end) return true;
    const merged: Range[] = [];
    let range: Range = [start, end];
    for (const other of this.#free) {
      if (other[1] < range[0]) merged.push(other);
      else if (other[0] > range[1]) {
        merged.push(range);
        range = other;
      } else range = [Math.min(range[0], other[0]), Math.max(range[1], other[1])];
    }
    merged.push(range);
    const last = merged.at(-1);
    if (last !== undefined && last[1] === this.#top) {
      merged.pop();
      this.#top = last[0];
    }
    this.#free = merged;
    return true;
  }

  /**
   * `mremap`: resizes the mapping at `addr` in place when the pages after it are free, and
   * otherwise moves it if `mayMove`. Returns the new address, or undefined when it cannot.
   */
  remap(addr: number, oldLength: number, newLength: number, mayMove: boolean): number | undefined {
    const oldSize = pageUp(oldLength);
    const newSize = pageUp(newLength);
    if (newSize === 0 || !this.owns(addr, oldSize)) return undefined;
    if (newSize <= oldSize) {
      this.unmap(addr + newSize, oldSize - newSize);
      return addr;
    }
    const tail = addr + oldSize;
    if (tail === this.#top) {
      const grown = this.#extend(newSize - oldSize);
      if (grown === tail) return addr;
      if (grown === undefined && !mayMove) return undefined;
      // The program's own pages came in between; what was taken past them goes back.
      if (grown !== undefined) this.unmap(grown, newSize - oldSize);
    }
    const next = this.#free.find(([start, end]) => start <= tail && end >= addr + newSize);
    if (next !== undefined && this.mapAt(tail, newSize - oldSize)) return addr;
    if (!mayMove) return undefined;
    const moved = this.map(newSize);
    if (moved === undefined) return undefined;
    this.#memory.move(moved, addr, oldSize);
    this.unmap(addr, oldSize);
    return moved;
  }

  /** Takes `size` bytes at `top`, growing the memory to hold them. */
  #extend(size: number): number | undefined {
    const actual = this.#memory.size();
    if (actual !== this.#seen) {
      // The program grew the memory itself. Its pages are not the arena's to hand out, so the
      // arena goes on above them and keeps what it had grown below them as free pages.
      const grownEnd = Math.floor(this.#seen / PAGE) * PAGE;
      if (grownEnd > this.#top) this.#free.push([this.#top, grownEnd]);
      this.#top = pageUp(actual);
      this.#high = this.#top;
      this.#seen = actual;
    }
    const start = this.#top;
    const end = start + size;
    if (end > actual) {
      if (!this.#memory.grow(Math.ceil((end - actual) / WASM_PAGE))) return undefined;
      this.#seen = this.#memory.size();
    }
    if (start < this.#high) this.#memory.zero(start, Math.min(end, this.#high));
    this.#top = end;
    this.#high = Math.max(this.#high, end);
    return start;
  }
}
