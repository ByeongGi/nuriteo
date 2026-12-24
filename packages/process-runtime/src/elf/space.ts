/**
 * Which pages of the guest's address space are mapped. The emulator's memory is one flat span
 * with no page protection, so this decides only where `mmap` and `brk` put things and what an
 * unmapped page reads as once it is mapped again: zero.
 */

export const PAGE = 4096;

export function pageDown(value: number): number {
  return value - (value % PAGE);
}

export function pageUp(value: number): number {
  return pageDown(value + PAGE - 1);
}

/** Disjoint half-open ranges, sorted. */
class Ranges {
  readonly #spans: [start: number, end: number][] = [];

  add(start: number, end: number): void {
    if (start >= end) return;
    const spans = this.#spans;
    let at = 0;
    while (at < spans.length && (spans[at] as [number, number])[1] < start) at += 1;
    let [from, to] = [start, end];
    let last = at;
    while (last < spans.length && (spans[last] as [number, number])[0] <= end) {
      const [spanStart, spanEnd] = spans[last] as [number, number];
      from = Math.min(from, spanStart);
      to = Math.max(to, spanEnd);
      last += 1;
    }
    spans.splice(at, last - at, [from, to]);
  }

  remove(start: number, end: number): void {
    if (start >= end) return;
    const kept: [number, number][] = [];
    for (const [spanStart, spanEnd] of this.#spans) {
      if (spanEnd <= start || spanStart >= end) kept.push([spanStart, spanEnd]);
      else {
        if (spanStart < start) kept.push([spanStart, start]);
        if (spanEnd > end) kept.push([end, spanEnd]);
      }
    }
    this.#spans.splice(0, this.#spans.length, ...kept);
  }

  /** The parts of `[start, end)` that are in the set. */
  within(start: number, end: number): [number, number][] {
    const parts: [number, number][] = [];
    for (const [spanStart, spanEnd] of this.#spans) {
      if (spanEnd <= start) continue;
      if (spanStart >= end) break;
      parts.push([Math.max(spanStart, start), Math.min(spanEnd, end)]);
    }
    return parts;
  }

  /** Whether all of `[start, end)` is outside the set. */
  free(start: number, end: number): boolean {
    return this.within(start, end).length === 0;
  }

  /** Whether all of `[start, end)` is in the set. */
  covers(start: number, end: number): boolean {
    const parts = this.within(start, end);
    return (
      parts.length === 1 && (parts[0] as [number, number])[0] === start && (parts[0] as [number, number])[1] === end
    );
  }

  /** The lowest gap of `length` bytes inside `[from, to)`. */
  gap(length: number, from: number, to: number): number | undefined {
    let at = from;
    for (const [spanStart, spanEnd] of this.#spans) {
      if (spanEnd <= at) continue;
      if (spanStart - at >= length) break;
      at = Math.max(at, spanEnd);
    }
    return at + length <= to ? at : undefined;
  }

  get spans(): readonly (readonly [number, number])[] {
    return this.#spans;
  }
}

export class Space {
  readonly #zero: (start: number, end: number) => void;
  readonly #limit: number;
  readonly #mapped = new Ranges();
  /** Pages that were ever mapped: only they can hold anything but zeros. */
  readonly #used = new Ranges();
  #heapStart = 0;
  #heapEnd = 0;
  #heapLimit = 0;
  #arena = 0;

  constructor(limit: number, zero: (start: number, end: number) => void) {
    this.#limit = limit;
    this.#zero = zero;
  }

  /** The mapped ranges, for a fork to copy. */
  get mapped(): readonly (readonly [number, number])[] {
    return this.#mapped.spans;
  }

  /** Marks the pages of `[start, end)` mapped without touching their bytes: an image the loader wrote. */
  claim(start: number, end: number): void {
    this.#mapped.add(pageDown(start), pageUp(end));
    this.#used.add(pageDown(start), pageUp(end));
  }

  /** Where the heap starts and how far it may grow; `mmap` places mappings from `arena` up. */
  layout(heap: number, heapLimit: number, arena: number): void {
    this.#heapStart = this.#heapEnd = pageUp(heap);
    this.#heapLimit = heapLimit;
    this.#arena = arena;
  }

  /** The state a fork's child restores besides the mapped ranges. */
  get breaks(): readonly [number, number, number, number] {
    return [this.#heapStart, this.#heapEnd, this.#heapLimit, this.#arena];
  }

  restore([heapStart, heapEnd, heapLimit, arena]: readonly [number, number, number, number]): void {
    this.#heapStart = heapStart;
    this.#heapEnd = heapEnd;
    this.#heapLimit = heapLimit;
    this.#arena = arena;
  }

  /** `brk`: moves the end of the heap to `to` when it can, and returns where it is. */
  brk(to: number): number {
    if (to < this.#heapStart || to > this.#heapLimit) return this.#heapEnd;
    const [from, target] = [pageUp(this.#heapEnd), pageUp(to)];
    if (target > from) {
      if (!this.#mapped.free(from, target)) return this.#heapEnd;
      this.#fresh(from, target);
    } else if (target < from) this.#mapped.remove(target, from);
    this.#heapEnd = to;
    return to;
  }

  #fresh(start: number, end: number): void {
    for (const [from, to] of this.#used.within(start, end)) this.#zero(from, to);
    this.#mapped.add(start, end);
    this.#used.add(start, end);
  }

  /** Maps `length` zeroed bytes wherever there is room; undefined when there is none. */
  map(length: number): number | undefined {
    const size = pageUp(length);
    const at = this.#mapped.gap(size, this.#arena, this.#limit);
    if (at === undefined) return undefined;
    this.#fresh(at, at + size);
    return at;
  }

  /** Maps `length` zeroed bytes at `addr`, over whatever was there; false when outside the space. */
  mapAt(addr: number, length: number): boolean {
    const end = addr + pageUp(length);
    if (addr % PAGE !== 0 || addr < PAGE || end > this.#limit) return false;
    this.#fresh(addr, end);
    return true;
  }

  unmap(addr: number, length: number): void {
    this.#mapped.remove(addr, addr + pageUp(length));
  }

  /** Whether nothing is mapped in `[start, end)` and it lies inside the space. */
  free(start: number, end: number): boolean {
    return end <= this.#limit && this.#mapped.free(start, end);
  }

  /** Whether every page of `[addr, addr + length)` is mapped. */
  has(addr: number, length: number): boolean {
    return this.#mapped.covers(pageDown(addr), pageUp(addr + length));
  }
}
