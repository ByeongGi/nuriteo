// Where `mmap` puts its pages: the part of a wasm memory above its initial size. A wasm memory
// has no holes and never shrinks, so unmapped pages go to a free list and are handed out again.

/** The page size wali-musl is built with (`PAGESIZE`). */
export const PAGE = 4096;
const WASM_PAGE = 65_536;

/** The wasm memory the arena lives in; lengths and addresses are in bytes. */
export type ArenaMemory = {
  /** The size now, what other threads grew it by included; the other methods reach that far from then on. */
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

/** Words of the shared state: a lock, then the fields, then the free list as pairs. */
const LOCK = 0;
const BASE = 1;
const TOP = 2;
const HIGH = 3;
const SEEN = 4;
const FREE_COUNT = 5;
const FREE = 6;
/** Ranges the free list can hold; a program reaches it only by freeing every other page. */
const FREE_LIMIT = 8192;

/**
 * The fields below are a working copy. The arena's state is in a shared buffer, because every
 * thread of a process has its own instance of this class over the one memory: each public
 * method takes the lock, loads the copy, works on it and stores it back.
 */
export class Arena {
  readonly #memory: ArenaMemory;
  readonly #state: Int32Array;
  readonly #words: Uint32Array;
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

  /** A new arena over `memory`, or with `state` the arena another thread made over it. */
  constructor(memory: ArenaMemory, state?: SharedArrayBuffer) {
    this.#memory = memory;
    const buffer = state ?? new SharedArrayBuffer((FREE + FREE_LIMIT * 2) * 4);
    this.#state = new Int32Array(buffer);
    this.#words = new Uint32Array(buffer);
    if (state === undefined) {
      this.#words[BASE] = pageUp(memory.size());
      this.#words[TOP] = this.#words[BASE];
      this.#words[HIGH] = this.#words[BASE];
      this.#words[SEEN] = memory.size();
    }
    this.base = this.#words[BASE] ?? 0;
    this.#top = this.base;
    this.#high = this.base;
    this.#seen = memory.size();
  }

  /** What a thread's arena is made with. */
  get state(): SharedArrayBuffer {
    return this.#state.buffer as SharedArrayBuffer;
  }

  /** Runs `work` on the shared state with the lock held. */
  #locked<T>(work: () => T): T {
    while (Atomics.compareExchange(this.#state, LOCK, 0, 1) !== 0) Atomics.wait(this.#state, LOCK, 1, 10);
    try {
      const words = this.#words;
      // Pages that other threads grew the memory by may be zeroed or moved below.
      this.#memory.size();
      this.#top = words[TOP] ?? 0;
      this.#high = words[HIGH] ?? 0;
      this.#seen = words[SEEN] ?? 0;
      this.#free = Array.from({ length: words[FREE_COUNT] ?? 0 }, (_, index): Range => [
        words[FREE + index * 2] ?? 0,
        words[FREE + index * 2 + 1] ?? 0
      ]);
      const result = work();
      if (this.#free.length > FREE_LIMIT) throw new RangeError("the arena's free list is full");
      words[TOP] = this.#top;
      words[HIGH] = this.#high;
      words[SEEN] = this.#seen;
      words[FREE_COUNT] = this.#free.length;
      this.#free.forEach(([start, end], index) => {
        words[FREE + index * 2] = start;
        words[FREE + index * 2 + 1] = end;
      });
      return result;
    } finally {
      Atomics.store(this.#state, LOCK, 0);
      Atomics.notify(this.#state, LOCK, 1);
    }
  }

  /** Whether `[addr, addr + length)` lies in pages the arena has handed out or freed. */
  owns(addr: number, length: number): boolean {
    return this.#locked(() => this.#owns(addr, length));
  }

  /** Maps `length` bytes of zeros anywhere; undefined when the memory cannot grow that far. */
  map(length: number): number | undefined {
    return this.#locked(() => this.#map(length));
  }

  /** Maps zeros over pages the arena already owns, as `MAP_FIXED` does; false for any other address. */
  mapAt(addr: number, length: number): boolean {
    return this.#locked(() => this.#mapAt(addr, length));
  }

  /** Unmaps the pages of `[addr, addr + length)` the arena owns; false when `addr` is not on a page. */
  unmap(addr: number, length: number): boolean {
    return this.#locked(() => this.#unmap(addr, length));
  }

  /**
   * `mremap`: resizes the mapping at `addr` in place when the pages after it are free, and
   * otherwise moves it if `mayMove`. Returns the new address, or undefined when it cannot.
   */
  remap(addr: number, oldLength: number, newLength: number, mayMove: boolean): number | undefined {
    return this.#locked(() => this.#remap(addr, oldLength, newLength, mayMove));
  }

  #owns(addr: number, length: number): boolean {
    return addr % PAGE === 0 && addr >= this.base && addr + pageUp(length) <= this.#top;
  }

  #map(length: number): number | undefined {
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

  #mapAt(addr: number, length: number): boolean {
    if (!this.#owns(addr, length)) return false;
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

  #unmap(addr: number, length: number): boolean {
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

  #remap(addr: number, oldLength: number, newLength: number, mayMove: boolean): number | undefined {
    const oldSize = pageUp(oldLength);
    const newSize = pageUp(newLength);
    if (newSize === 0 || !this.#owns(addr, oldSize)) return undefined;
    if (newSize <= oldSize) {
      this.#unmap(addr + newSize, oldSize - newSize);
      return addr;
    }
    const tail = addr + oldSize;
    if (tail === this.#top) {
      const grown = this.#extend(newSize - oldSize);
      if (grown === tail) return addr;
      if (grown === undefined && !mayMove) return undefined;
      // The program's own pages came in between; what was taken past them goes back.
      if (grown !== undefined) this.#unmap(grown, newSize - oldSize);
    }
    const next = this.#free.find(([start, end]) => start <= tail && end >= addr + newSize);
    if (next !== undefined && this.#mapAt(tail, newSize - oldSize)) return addr;
    if (!mayMove) return undefined;
    const moved = this.#map(newSize);
    if (moved === undefined) return undefined;
    this.#memory.move(moved, addr, oldSize);
    this.#unmap(addr, oldSize);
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
