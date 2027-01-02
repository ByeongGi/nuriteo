/**
 * Which pages of the guest's address space are mapped, where `mmap` and `brk` put things, and
 * what the program may do with them (elf/rights.ts). A page is zeros when it is mapped, and the
 * program may do nothing with it until `protect`: what the runner keeps in pages of its own
 * there stays out of the program's reach.
 *
 * Every thread of a process has its own `Space` over the one memory, so the state is in a
 * shared buffer: each public method takes the lock, loads a working copy, works on it and
 * stores it back. The ranges, of which there may be thousands, are loaded only when another
 * thread changed them, and stored from the first that differs.
 *
 * It also keeps which pages a translator made code from (elf/jit.ts), and a count that moves
 * when one of them is mapped over, unmapped or made writable, or when the program says it
 * wrote code: every thread's translations are stale then.
 */
import { PAGE, pageDown, pageUp } from "./page.ts";
import { KIND, PROT } from "./rights.ts";
import type { Rights } from "./rights.ts";
import { Waiters, waitersSize } from "./waiters.ts";

export { PAGE, pageDown, pageUp } from "./page.ts";

type Span = readonly [start: number, end: number];

/** Disjoint half-open ranges, sorted, none touching the next. */
class Ranges {
  readonly #spans: Span[] = [];
  /** What the ranges cover together. */
  #size = 0;
  /** Whether the set is not what was loaded or stored last. */
  #changed = false;
  /** How many ranges that had, and how many of its first and of its last are still there. */
  #stored = 0;
  #first = 0;
  #last = 0;

  /** Replaces the set with the `count` ranges in `words` from `at`. */
  load(words: Uint32Array, at: number, count: number): void {
    this.#spans.length = 0;
    this.#size = 0;
    for (let index = 0; index < count; index += 1) {
      const [start, end] = [words[at + index * 2] ?? 0, words[at + index * 2 + 1] ?? 0];
      this.#spans.push([start, end]);
      this.#size += end - start;
    }
    this.#same();
  }

  /** Writes what changed to `words`, where the set is from `at`, and returns how many ranges there are. */
  store(words: Uint32Array, at: number): number {
    if (!this.#changed) return this.#stored;
    const count = this.#spans.length;
    const moved = count - this.#last;
    // The ranges past the change are all there, and only move.
    words.copyWithin(at + moved * 2, at + (this.#stored - this.#last) * 2, at + this.#stored * 2);
    for (let index = this.#first; index < moved; index += 1) {
      const [start, end] = this.#spans[index] as Span;
      words[at + index * 2] = start;
      words[at + index * 2 + 1] = end;
    }
    this.#same();
    return count;
  }

  #same(): void {
    this.#changed = false;
    this.#stored = this.#spans.length;
    this.#first = this.#stored;
    this.#last = this.#stored;
  }

  get changed(): boolean {
    return this.#changed;
  }

  /** What the ranges cover together. */
  get size(): number {
    return this.#size;
  }

  get length(): number {
    return this.#spans.length;
  }

  /** The index of the first range that ends at `addr` or past it. */
  #reaching(addr: number): number {
    let [low, high] = [0, this.#spans.length];
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((this.#spans[middle] as Span)[1] < addr) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  /** Puts `spans` in the place of `count` ranges from `at`. */
  #replace(at: number, count: number, ...spans: readonly Span[]): void {
    const past = this.#spans.length - at - count;
    for (const [start, end] of this.#spans.splice(at, count, ...spans)) this.#size -= end - start;
    for (const [start, end] of spans) this.#size += end - start;
    this.#changed = true;
    this.#first = Math.min(this.#first, at);
    this.#last = Math.min(this.#last, past);
  }

  add(start: number, end: number): void {
    if (start >= end) return;
    const at = this.#reaching(start);
    let [from, to] = [start, end];
    let last = at;
    for (let span = this.#spans[last]; span !== undefined && span[0] <= end; span = this.#spans[last]) {
      from = Math.min(from, span[0]);
      to = Math.max(to, span[1]);
      last += 1;
    }
    const only = last === at + 1 ? this.#spans[at] : undefined;
    if (only === undefined || only[0] !== from || only[1] !== to) this.#replace(at, last - at, [from, to]);
  }

  remove(start: number, end: number): void {
    if (start >= end) return;
    // One that ends at `start` has nothing to lose.
    const at = this.#reaching(start + 1);
    const kept: Span[] = [];
    let last = at;
    for (let span = this.#spans[last]; span !== undefined && span[0] < end; span = this.#spans[last]) {
      if (span[0] < start) kept.push([span[0], start]);
      if (span[1] > end) kept.push([end, span[1]]);
      last += 1;
    }
    if (last > at) this.#replace(at, last - at, ...kept);
  }

  /** The parts of `[start, end)` that are in the set. */
  within(start: number, end: number): [number, number][] {
    const parts: [number, number][] = [];
    let index = this.#reaching(start + 1);
    for (let span = this.#spans[index]; span !== undefined && span[0] < end; span = this.#spans[index]) {
      parts.push([Math.max(span[0], start), Math.min(span[1], end)]);
      index += 1;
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
    for (let index = this.#reaching(from + 1); index < this.#spans.length; index += 1) {
      const [spanStart, spanEnd] = this.#spans[index] as Span;
      if (spanStart - at >= length) break;
      at = spanEnd;
    }
    return at + length <= to ? at : undefined;
  }

  get spans(): readonly (readonly [number, number])[] {
    return this.#spans;
  }
}

/** Words of the shared state: the lock, the scalars, the two range counts, then the ranges. */
const LOCK = 0;
const HEAP_START = 1;
const HEAP_END = 2;
const HEAP_LIMIT = 3;
const ARENA = 4;
const THREADS = 5;
const MAPPED_COUNT = 6;
const USED_COUNT = 7;
const CODE_GENERATION = 8;
const MERGES = 9;
const REPORT = 10;
const REPORT_CALLS = 11;
/** The page of the table of shared file mappings (elf/shared.ts), or 0 before the first. */
const SHARED_TABLE = 12;
/**
 * `RLIMIT_AS` and `RLIMIT_DATA` in pages plus one, or 0 for no limit, and the pages mapped that
 * count toward neither: the room kept for the main stack, which Linux counts only as it grows.
 */
const AS_LIMIT = 13;
const DATA_LIMIT = 14;
const UNCOUNTED = 15;
const RESERVED_COUNT = 16;
/** Whether the process was ever given pages of the memory processes share (elf/window.ts). */
const SHARES = 17;
/** Whether a mapping of a file may be missing from the table of them (elf/files.ts). */
const FILES_LOST = 18;
/** Whether a thread of the process has a seccomp mode, so that calls are brought to it first. */
const SCREENED = 19;
/** The address past the main thread's stack. */
const STACK_TOP = 20;
/** How many ranges of pages are locked, how many pages they are, and whether new ones are too. */
const LOCKED_COUNT = 21;
const LOCKED_PAGES = 22;
const LOCK_NEW = 23;
/** Where the table of the files mapped is (elf/files.ts), or 0 before the first. */
const FILES = 24;
/** How many ranges are kept out of core dumps. */
const HIDDEN_COUNT = 25;
/** Moves when the mapped, the used or the reserved ranges change: a thread's copy of them is good until then. */
const VERSION = 26;
/** How often a userfaultfd had a page put in place, and whether one was ever told to watch any. */
const PAGES_PUT = 27;
const WATCHES = 28;
/** Whether the process ever had memory for the records of `perf_event_open` (elf/perf.ts). */
const RECORDS = 29;
/** Of those: of an event, and the frames of a socket (elf/packet.ts). */
const RECORDS_OF = { events: 1, packets: 2 } as const;
/** The `CODE_GENERATION` at which every translation was last wrong, and how many places of `TRANSLATORS` were ever taken. */
const CODE_GONE = 30;
const TRANSLATORS_USED = 31;
/** The latest monotonic time a thread was told, in two words (elf/clock.ts). */
const LATEST = 32;
/** Who waits on the futexes of the process's own memory (elf/waiters.ts). */
const WAITERS = 34;
/** More threads than a process has, and room for some that wait on many futexes at once. */
const WAITERS_SIZE = waitersSize(2048);
const RANGES = WAITERS + WAITERS_SIZE;
/**
 * Ranges each set can hold. A set this fragmented takes a program that maps thousands of
 * regions and frees every other one; `mmap` then fails with no room.
 */
const RANGE_LIMIT = 8192;
const USED = RANGES + RANGE_LIMIT * 2;
/**
 * Mapped with no access (`PROT_NONE`) and not made accessible since: address space a program
 * keeps for later. Nothing can have been written there, so a fork has nothing to look for.
 */
const RESERVED = USED + RANGE_LIMIT * 2;
/** Locked in memory (`mlock`), by page number: shared memory is past what a word can address. */
const LOCKED = RESERVED + RANGE_LIMIT * 2;
/** Kept out of core dumps (`MADV_DONTDUMP`). */
const HIDDEN = LOCKED + RANGE_LIMIT * 2;
/**
 * The last changes of code, after the ranges, for every thread's translator to catch up with:
 * for each the count it made `CODE_GENERATION`, and its first and last page. A translator that
 * is further behind takes it that all code changed.
 */
const CHANGES = HIDDEN + RANGE_LIMIT * 2;
const CHANGE_LIMIT = 256;
const CHANGE_WORDS = 3;
/**
 * For each thread that translates, a count that is odd while it is in translated code. One
 * thread more than there is room for translates nothing.
 */
const TRANSLATORS = CHANGES + CHANGE_LIMIT * CHANGE_WORDS;
const TRANSLATOR_LIMIT = 1024;
/** One bit a page: the pages code was translated from, ever. */
const CODE = TRANSLATORS + TRANSLATOR_LIMIT;

/** Pages of code that may have changed. With `gone` the translations are wrong whatever the code is now. */
export type CodeChange = { readonly first: number; readonly last: number; readonly gone: boolean };
/** The last page of a change that is of all code, and of one that leaves no translation right. */
const ALL = 0x7fff_ffff;
const GONE = -1;
const EVERYTHING: CodeChange = { first: 0, last: ALL, gone: false };

/** Thrown inside a locked method when the result would not fit the shared state. */
class Fragmented extends Error {}

/** Where the heap starts, ends and must end, where mappings start, and where the main stack ends. */
export type Breaks = readonly [heapStart: number, heapEnd: number, heapLimit: number, arena: number, stackTop: number];

/** The memory a space is over. */
export type SpaceMemory = {
  /** What the program may do with each page. */
  readonly rights: Rights;
  /** Clears what there is memory for; nothing else is asked. */
  zero(start: number, end: number): void;
  /** Sees to memory up to an address before anything there is used, and says whether there is any; what is only reserved needs none. */
  grow(end: number): boolean;
};

export class Space {
  readonly #memory: SpaceMemory;
  #limit: number;
  readonly #state: Int32Array;
  readonly #words: Uint32Array;
  readonly #latest: BigInt64Array;
  /** Who waits on the futexes of the process's own memory. */
  readonly waiters: Waiters;
  /** Where the bits of the code pages end. */
  readonly #codeEnd: number;
  readonly #mapped = new Ranges();
  /** Pages that were ever mapped: only they can hold anything but zeros. */
  readonly #used = new Ranges();
  readonly #reserved = new Ranges();
  readonly #lockedPages = new Ranges();
  readonly #hidden = new Ranges();
  /** The `VERSION` the three sets above are of; undefined when they are of none. */
  #version: number | undefined;
  #heapStart = 0;
  #heapEnd = 0;
  #heapLimit = 0;
  #arena = 0;

  /** A new space of at most `limit` bytes over `memory`, or with `state` the space another thread made. */
  constructor(limit: number, memory: SpaceMemory, state?: SharedArrayBuffer) {
    this.#limit = limit;
    this.#memory = memory;
    this.#codeEnd = CODE + Math.ceil((limit + PAGE) / PAGE / 32);
    const buffer = state ?? new SharedArrayBuffer(this.#codeEnd * 4);
    this.#state = new Int32Array(buffer);
    this.#words = new Uint32Array(buffer);
    this.#latest = new BigInt64Array(buffer, LATEST * 4, 1);
    this.waiters = new Waiters(() => this.#state, WAITERS, WAITERS_SIZE);
  }

  /** Times a translator of any thread made several translated units one. */
  get merges(): number {
    return Atomics.load(this.#state, MERGES);
  }

  noteMerge(): void {
    Atomics.add(this.#state, MERGES, 1);
  }

  /** Whether the process says what its translators did when it exits, which a test asks for. */
  get report(): boolean {
    return Atomics.load(this.#state, REPORT) !== 0;
  }

  set report(value: boolean) {
    Atomics.store(this.#state, REPORT, value ? 1 : 0);
  }

  /** Whether a thread says which system calls it made that the kernel lacks, as it makes them. */
  get reportCalls(): boolean {
    return Atomics.load(this.#state, REPORT_CALLS) !== 0;
  }

  set reportCalls(value: boolean) {
    Atomics.store(this.#state, REPORT_CALLS, value ? 1 : 0);
  }

  /**
   * Whether calls are brought to the kernel's seccomp before they are made. Set for the whole
   * process when one thread takes a mode: a thread without one is answered that it may go on.
   */
  get screened(): boolean {
    return Atomics.load(this.#state, SCREENED) !== 0;
  }

  set screened(value: boolean) {
    Atomics.store(this.#state, SCREENED, value ? 1 : 0);
  }

  /** Whether the kernel may have records of `perf_event_open` for memory of the process (elf/perf.ts). */
  get records(): boolean {
    return (Atomics.load(this.#state, RECORDS) & RECORDS_OF.events) !== 0;
  }

  set records(value: boolean) {
    this.#mark(RECORDS_OF.events, value);
  }

  /** Whether the kernel may have frames for memory of the process (elf/packet.ts). */
  get packets(): boolean {
    return (Atomics.load(this.#state, RECORDS) & RECORDS_OF.packets) !== 0;
  }

  set packets(value: boolean) {
    this.#mark(RECORDS_OF.packets, value);
  }

  #mark(bit: number, value: boolean): void {
    if (value) Atomics.or(this.#state, RECORDS, bit);
    else Atomics.and(this.#state, RECORDS, ~bit);
  }

  /** The page of the table of shared file mappings, or 0 when none was made. */
  get sharedTable(): number {
    return Atomics.load(this.#words, SHARED_TABLE);
  }

  /** Makes `page` the table unless a thread already made one, and returns the table. */
  adoptSharedTable(page: number): number {
    const had = Atomics.compareExchange(this.#words, SHARED_TABLE, 0, page);
    return had === 0 ? page : had;
  }

  /** Whether the process holds pages of the shared memory, or did. */
  get shares(): boolean {
    return Atomics.load(this.#words, SHARES) !== 0;
  }

  /** The process holds pages of the shared memory from now on: code that can reach them is translated anew. */
  noteShares(): void {
    if (Atomics.exchange(this.#words, SHARES, 1) === 0) this.dropCode();
  }

  /** Where the table of the files mapped is, or 0 when none is. */
  get fileTable(): number {
    return Atomics.load(this.#words, FILES);
  }

  /** Makes the pages at `table` the table unless a thread already made one, and returns the table. */
  adoptFileTable(table: number): number {
    const had = Atomics.compareExchange(this.#words, FILES, 0, table);
    return had === 0 ? table : had;
  }

  /** Whether the kernel may know of a mapped file that the table of them lacks, as it had no room. */
  get filesLost(): boolean {
    return Atomics.load(this.#words, FILES_LOST) !== 0;
  }

  noteFilesLost(): void {
    Atomics.store(this.#words, FILES_LOST, 1);
  }

  /** How often a page was put where a userfaultfd watches (elf/userfault.ts). */
  get pagesPut(): number {
    return Atomics.load(this.#words, PAGES_PUT);
  }

  /** One more was, and how often that makes it. */
  notePagesPut(): number {
    return Atomics.add(this.#words, PAGES_PUT, 1) + 1;
  }

  /** Whether a userfaultfd may watch any of the memory. */
  get watches(): boolean {
    return Atomics.load(this.#words, WATCHES) !== 0;
  }

  noteWatches(): void {
    Atomics.store(this.#words, WATCHES, 1);
  }

  /** A thread is about to be told the monotonic time `now`: what it is told, which is no less than any other was. */
  noteTime(now: bigint): bigint {
    const latest = this.#latest;
    let seen = Atomics.load(latest, 0);
    while (seen < now) {
      const was = Atomics.compareExchange(latest, 0, seen, now);
      if (was === seen) return now;
      seen = was;
    }
    return seen;
  }

  forgetTime(): void {
    Atomics.store(this.#latest, 0, 0n);
  }

  /** Moves when translated code may no longer be what the memory holds: `codeChanges` says where. */
  get codeGeneration(): number {
    return Atomics.load(this.#state, CODE_GENERATION);
  }

  /** What changed after the generation `since` and up to `now`. */
  codeChanges(since: number, now: number): readonly CodeChange[] {
    const state = this.#state;
    if (now - since > CHANGE_LIMIT) return this.#everything(since);
    const changes: CodeChange[] = [];
    for (let count = since + 1; count <= now; count += 1) {
      const at = CHANGES + (count % CHANGE_LIMIT) * CHANGE_WORDS;
      // The thread that made it so many is about to write what it was.
      while (Atomics.load(state, at) < count);
      const [first, last] = [Atomics.load(state, at + 1), Atomics.load(state, at + 2)];
      if (Atomics.load(state, at) !== count) return this.#everything(since);
      changes.push({ first, last: last === GONE ? ALL : last, gone: last === GONE });
    }
    return changes;
  }

  /** For a translator too far behind to know: any code changed. */
  #everything(since: number): readonly CodeChange[] {
    return [{ ...EVERYTHING, gone: since < Atomics.load(this.#state, CODE_GONE) }];
  }

  #changed(first: number, last: number): void {
    const state = this.#state;
    const count = Atomics.add(state, CODE_GENERATION, 1) + 1;
    const at = CHANGES + (count % CHANGE_LIMIT) * CHANGE_WORDS;
    if (last === GONE) Atomics.store(state, CODE_GONE, count);
    Atomics.store(state, at + 1, first);
    Atomics.store(state, at + 2, last);
    Atomics.store(state, at, count);
  }

  /** Records that code in `[start, end)` is about to be read to be translated: before, for a change that comes meanwhile to be noticed. */
  noteCode(start: number, end: number): void {
    for (let page = Math.floor(start / PAGE); page * PAGE < end; page += 1) {
      const word = CODE + (page >>> 5);
      const bit = 1 << (page & 31);
      if (word < this.#codeEnd && (Atomics.load(this.#state, word) & bit) === 0) Atomics.or(this.#state, word, bit);
    }
  }

  /** The program may have changed any of its code. */
  invalidateCode(): void {
    this.#changed(0, ALL);
  }

  /** Translations are no longer right, whether or not the code changed. */
  dropCode(): void {
    this.#changed(0, GONE);
  }

  /**
   * Has the translators look whether what they made from the pages of `[start, end)` is right
   * still, if any was made from one, and says whether one was. Called after the change: who looks sees it.
   */
  changing(start: number, end: number): boolean {
    if (start >= end) return false;
    // What the program wrote is there for who translates from now on, before looking who did:
    // its stores are plain ones, which a load may go ahead of.
    Atomics.add(this.#state, CODE_GENERATION, 0);
    const [first, last] = [Math.floor(start / PAGE), Math.ceil(end / PAGE) - 1];
    for (let word = first >>> 5; word <= last >>> 5 && CODE + word < this.#codeEnd; word += 1) {
      let bits = Atomics.load(this.#state, CODE + word);
      if (bits === 0) continue;
      // Only the pages of the range, in the first word and the last.
      if (word === first >>> 5) bits &= -1 << (first & 31);
      if (word === last >>> 5) bits &= -1 >>> (31 - (last & 31));
      if (bits !== 0) {
        this.#changed(first, last);
        return true;
      }
    }
    return false;
  }

  /** A place for the calling thread among those that translate, or undefined when all are taken. */
  joinTranslators(): number | undefined {
    for (let place = 0; place < TRANSLATOR_LIMIT; place += 1) {
      // Even and not zero: taken, and outside translated code.
      if (Atomics.compareExchange(this.#state, TRANSLATORS + place, 0, 2) !== 0) continue;
      for (let used = Atomics.load(this.#state, TRANSLATORS_USED); used <= place;) {
        const was = Atomics.compareExchange(this.#state, TRANSLATORS_USED, used, place + 1);
        if (was === used) break;
        used = was;
      }
      return place;
    }
    return undefined;
  }

  leaveTranslators(place: number): void {
    Atomics.store(this.#state, TRANSLATORS + place, 0);
  }

  /** The thread at `place` enters translated code, or leaves it. What changed before is to be looked for after this. */
  passTranslated(place: number): void {
    Atomics.add(this.#state, TRANSLATORS + place, 1);
  }

  /**
   * Waits until no thread is still in code translated before this call. A thread leaves it at
   * the end of its slice at the latest, and sees every change there was before it goes on, as
   * one of Linux does after `riscv_flush_icache` interrupted its processor.
   */
  outrunTranslated(): void {
    const state = this.#state;
    for (let place = TRANSLATORS; place < TRANSLATORS + Atomics.load(state, TRANSLATORS_USED); place += 1) {
      const count = Atomics.load(state, place);
      if ((count & 1) === 0) continue;
      while (Atomics.wait(state, place, count, 0.05) === "timed-out");
    }
  }

  /** What a thread's space is made with. */
  get state(): SharedArrayBuffer {
    return this.#state.buffer as SharedArrayBuffer;
  }

  /** Runs `work` while no other thread changes what is mapped or what the program may do with it. */
  exclusive<T>(work: () => T): T {
    while (Atomics.compareExchange(this.#state, LOCK, 0, 1) !== 0) Atomics.wait(this.#state, LOCK, 1, 10);
    try {
      return work();
    } finally {
      Atomics.store(this.#state, LOCK, 0);
      Atomics.notify(this.#state, LOCK, 1);
    }
  }

  /** Runs `work` on the shared state with the lock held; a result that does not fit is undone. */
  #locked<T>(work: () => T, full: T): T {
    return this.exclusive(() => this.#loaded(work, full));
  }

  #loaded<T>(work: () => T, full: T): T {
    try {
      const words = this.#words;
      this.#heapStart = words[HEAP_START] ?? 0;
      this.#heapEnd = words[HEAP_END] ?? 0;
      this.#heapLimit = words[HEAP_LIMIT] ?? 0;
      this.#arena = words[ARENA] ?? 0;
      const version = words[VERSION] ?? 0;
      if (this.#version !== version) {
        this.#mapped.load(words, RANGES, words[MAPPED_COUNT] ?? 0);
        this.#used.load(words, USED, words[USED_COUNT] ?? 0);
        this.#reserved.load(words, RESERVED, words[RESERVED_COUNT] ?? 0);
      }
      // Until the work is stored the copy is of no version: one that is undone is loaded again.
      this.#version = undefined;
      const result = work();
      if (Math.max(this.#mapped.length, this.#used.length, this.#reserved.length) > RANGE_LIMIT) {
        throw new Fragmented();
      }
      words[HEAP_START] = this.#heapStart;
      words[HEAP_END] = this.#heapEnd;
      words[HEAP_LIMIT] = this.#heapLimit;
      words[ARENA] = this.#arena;
      if (this.#mapped.changed || this.#used.changed || this.#reserved.changed) words[VERSION] = version + 1;
      words[MAPPED_COUNT] = this.#mapped.store(words, RANGES);
      words[USED_COUNT] = this.#used.store(words, USED);
      words[RESERVED_COUNT] = this.#reserved.store(words, RESERVED);
      this.#version = words[VERSION];
      return result;
    } catch (error) {
      if (error instanceof Fragmented) return full;
      throw error;
    }
  }

  /**
   * The limits of the process: bytes of address space and of heap, undefined for none, and the
   * bytes mapped that count toward neither.
   */
  limits(addressSpace: number | undefined, data: number | undefined, uncounted: number): void {
    const pages = (bytes: number | undefined): number => (bytes === undefined ? 0 : Math.floor(bytes / PAGE) + 1);
    Atomics.store(this.#state, AS_LIMIT, pages(addressSpace));
    Atomics.store(this.#state, DATA_LIMIT, pages(data));
    Atomics.store(this.#state, UNCOUNTED, Math.floor(uncounted / PAGE));
  }

  /** Whether `bytes` more may be mapped under `RLIMIT_AS`; called with the lock held. */
  #room(bytes: number): boolean {
    const limit = this.#words[AS_LIMIT] ?? 0;
    if (limit === 0 || bytes <= 0) return true;
    return this.#mapped.size / PAGE - (this.#words[UNCOUNTED] ?? 0) + bytes / PAGE <= limit - 1;
  }

  /** The bytes locked in memory. */
  get locked(): number {
    return Atomics.load(this.#words, LOCKED_PAGES) * PAGE;
  }

  /** Whether what is mapped from now on is locked (`MCL_FUTURE`). */
  get locksNew(): boolean {
    return Atomics.load(this.#words, LOCK_NEW) !== 0;
  }

  set locksNew(value: boolean) {
    Atomics.store(this.#words, LOCK_NEW, value ? 1 : 0);
  }

  /** Runs `work` on the set of locked pages. */
  #onLocked<T>(work: (pages: Ranges) => T, full: T): T {
    return this.#locked(() => {
      const [pages, words] = [this.#lockedPages, this.#words];
      pages.load(words, LOCKED, words[LOCKED_COUNT] ?? 0);
      const result = work(pages);
      if (pages.length > RANGE_LIMIT) throw new Fragmented();
      words[LOCKED_COUNT] = pages.store(words, LOCKED);
      words[LOCKED_PAGES] = pages.size;
      return result;
    }, full);
  }

  /** Locks the pages of `[addr, addr + length)`; false when the set would be too fragmented. */
  lock(addr: number, length: number): boolean {
    return this.#onLocked((pages) => {
      pages.add(pageDown(addr) / PAGE, pageUp(addr + length) / PAGE);
      return true;
    }, false);
  }

  /** The pages of `[addr, addr + length)` are not locked, if they were. */
  unlock(addr: number, length: number): void {
    if (this.locked === 0) return;
    this.#onLocked((pages) => pages.remove(pageDown(addr) / PAGE, pageUp(addr + length) / PAGE), undefined);
  }

  /** The locked parts of `[addr, addr + length)`. */
  lockedWithin(addr: number, length: number): readonly (readonly [number, number])[] {
    if (this.locked === 0) return [];
    return this.#onLocked(
      (pages) =>
        pages
          .within(pageDown(addr) / PAGE, pageUp(addr + length) / PAGE)
          .map(([start, end]) => [start * PAGE, end * PAGE] as const),
      []
    );
  }

  /** Changes the set of what is kept out of core dumps; called with the lock held. */
  #hiding(change: (ranges: Ranges) => void): void {
    const words = this.#words;
    this.#hidden.load(words, HIDDEN, words[HIDDEN_COUNT] ?? 0);
    change(this.#hidden);
    if (this.#hidden.length > RANGE_LIMIT) throw new Fragmented();
    words[HIDDEN_COUNT] = this.#hidden.store(words, HIDDEN);
  }

  /** What is mapped in `[start, end)` is no longer, and nothing of it is kept out of core dumps. */
  #forget(start: number, end: number): void {
    if (this.#words[HIDDEN_COUNT] !== 0) this.#hiding((ranges) => ranges.remove(start, end));
  }

  /** `MADV_DONTDUMP`, or `MADV_DODUMP` when not `hidden`; false when the set would be too fragmented. */
  hide(addr: number, length: number, hidden: boolean): boolean {
    const [start, end] = [pageDown(addr), pageUp(addr + length)];
    return this.#locked(() => {
      if (hidden) this.#hiding((ranges) => ranges.add(start, end));
      else this.#forget(start, end);
      return true;
    }, false);
  }

  /** The parts of `[addr, addr + length)` that are kept out of core dumps. */
  hiddenWithin(addr: number, length: number): readonly (readonly [number, number])[] {
    if (Atomics.load(this.#words, HIDDEN_COUNT) === 0) return [];
    return this.#locked(() => {
      this.#hidden.load(this.#words, HIDDEN, this.#words[HIDDEN_COUNT] ?? 0);
      return this.#hidden.within(pageDown(addr), pageUp(addr + length));
    }, []);
  }

  /** Counts a thread started besides the first, or one that ended; returns how many there are now. */
  threads(change: -1 | 0 | 1): number {
    return Atomics.add(this.#state, THREADS, change) + change;
  }

  /** The bytes mapped, and those of them that are not only reserved. */
  get usage(): readonly [number, number] {
    return this.#locked(() => [this.#mapped.size, Math.max(0, this.#mapped.size - this.#reserved.size)] as const, [
      0, 0
    ] as const);
  }

  /** The mapped ranges, for a fork to copy: each with whether it is only reserved. */
  get mapped(): readonly (readonly [number, number, boolean])[] {
    return this.#locked(() => {
      const pieces: [number, number, boolean][] = [];
      for (const [start, end] of this.#mapped.spans) {
        let at = start;
        for (const [from, to] of this.#reserved.within(start, end)) {
          if (from > at) pieces.push([at, from, false]);
          pieces.push([from, to, true]);
          at = to;
        }
        if (at < end) pieces.push([at, end, false]);
      }
      return pieces;
    }, []);
  }

  /** Nothing is mapped at `limit` or past it from now on: a fork's child has its parent's limit. */
  restrict(limit: number): void {
    this.#limit = Math.min(this.#limit, limit);
  }

  /** Makes the pages of `[start, end)` of `kind`, with the lock held. */
  #rights(start: number, end: number, kind: number): void {
    this.#memory.rights.set(pageDown(start) / PAGE, pageUp(end) / PAGE, kind);
  }

  /**
   * The program may do what `prot` (`PROT_*`) says with the pages of `[addr, addr + length)`,
   * which are mapped and, for it to say anything, not only reserved. What was translated from
   * them is looked at again: it may be written from now on, run no longer, or run once more.
   */
  protect(addr: number, length: number, prot: number): void {
    const [first, end] = [pageDown(addr) / PAGE, pageUp(addr + length) / PAGE];
    this.exclusive(() => this.#memory.rights.protect(first, end, prot));
    this.changing(addr, addr + length);
  }

  /** Puts `mark` of `KIND` on the pages of `[addr, addr + length)`, or with `on` false takes it off. */
  mark(addr: number, length: number, mark: number, on: boolean): void {
    const [first, end] = [pageDown(addr) / PAGE, pageUp(addr + length) / PAGE];
    this.exclusive(() => this.#memory.rights.mark(first, end, mark, on));
  }

  /** Puts `guard` of `GUARD` on the pages of `[addr, addr + length)`, or with `on` false takes it off. */
  guard(addr: number, length: number, guard: number, on: boolean): void {
    const [first, end] = [pageDown(addr) / PAGE, pageUp(addr + length) / PAGE];
    this.exclusive(() => this.#memory.rights.guard(first, end, guard, on));
    if (on) this.changing(addr, addr + length);
  }

  /** What is mapped of `[start, end)` lost its file, which was made shorter: it is past the end of it now. */
  losePages(start: number, end: number): void {
    this.#locked(() => {
      for (const [from, to] of this.#mapped.within(start, end)) {
        this.#memory.rights.mark(from / PAGE, to / PAGE, KIND.pastEnd, true);
      }
      this.changing(start, end);
    }, undefined);
  }

  /**
   * The page at `addr` was past the end of its file, and is not any more: `put` writes what the
   * file has there, unless another thread has seen to the page since.
   */
  gainPage(addr: number, put: () => void): void {
    const page = addr / PAGE;
    this.exclusive(() => {
      const { rights } = this.#memory;
      if ((rights.kind(page) & KIND.pastEnd) === 0) return;
      put();
      rights.mark(page, page + 1, KIND.pastEnd, false);
    });
  }

  /** Where the pages past the end of a file end that `addr`, one of them, is among. */
  lostFrom(addr: number): number {
    const { rights } = this.#memory;
    let page = addr / PAGE;
    while (page < rights.pages && (rights.kind(page) & KIND.pastEnd) !== 0) page += 1;
    return page * PAGE;
  }

  /** Makes the pages of `[start, end)`, which are mapped and new, of `kind`: `PROT_*` and marks of `KIND`. */
  assign(start: number, end: number, kind: number): void {
    if (start < end) this.exclusive(() => this.#rights(start, end, kind));
  }

  /** Where the mapping around `addr` that grows down starts, or undefined when it is not one. */
  growsFrom(addr: number): number | undefined {
    return this.exclusive(() => {
      const { rights } = this.#memory;
      const grows = (page: number): boolean => (rights.kind(page) & KIND.growsDown) !== 0;
      let page = pageDown(addr) / PAGE;
      if (!grows(page)) return undefined;
      while (grows(page - 1)) page -= 1;
      return page * PAGE;
    });
  }

  /** The pages of `[start, end)` in runs of one kind: what the program may do there, and marks of `KIND`. */
  kinds(start: number, end: number): (readonly [start: number, end: number, kind: number])[] {
    const { rights } = this.#memory;
    return rights.runs(start / PAGE, end / PAGE).map(([from, to, kind]) => [from * PAGE, to * PAGE, kind] as const);
  }

  /**
   * The program touched `addr`, where nothing is mapped. When the next mapping up is one that
   * grows down to what is touched, it does, and this is true: when what is below leaves it a gap
   * and it gets no larger than `most`.
   */
  growDown(addr: number, most: number, gap: number): boolean {
    const grown = this.#locked(() => {
      const start = pageDown(addr);
      const next = this.#mapped.spans.find(([from]) => from > start);
      if (next === undefined || start < PAGE) return undefined;
      const { rights } = this.#memory;
      const kind = rights.kind(next[0] / PAGE);
      if ((kind & KIND.growsDown) === 0) return undefined;
      let end = next[0];
      while (end < next[1] && end - start <= most && (rights.kind(end / PAGE) & KIND.growsDown) !== 0) end += PAGE;
      if (end - start > most || !this.#room(next[0] - start)) return undefined;
      // What is right below may be mapped with no access: that is a gap the program left itself.
      const below = this.#mapped.within(Math.max(0, start - gap), start).at(-1);
      const last = below === undefined ? 0 : rights.kind(below[1] / PAGE - 1);
      if ((last & PROT.all) !== 0 && (last & KIND.growsDown) === 0) return undefined;
      if (!this.#fresh(start, next[0])) return undefined;
      this.#rights(start, next[0], kind);
      return true;
    }, undefined);
    return grown === true;
  }

  /**
   * The program made `[addr, addr + length)` accessible: it may hold anything from now on. False
   * when it was only reserved and there is no memory for it.
   */
  access(addr: number, length: number): boolean {
    return this.#locked(() => {
      const [start, end] = [pageDown(addr), pageUp(addr + length)];
      const last = this.#reserved.within(start, end).at(-1);
      if (last === undefined) return true;
      if (!this.#memory.grow(last[1])) return false;
      this.#reserved.remove(start, end);
      return true;
    }, false);
  }

  /**
   * Marks the pages of `[start, end)` mapped without touching their bytes: an image the loader
   * writes, or what a fork's child is given, which may be only `reserved`. False when there is
   * no memory for them.
   */
  claim(start: number, end: number, reserved = false): boolean {
    return this.#locked(() => {
      const [from, to] = [pageDown(start), pageUp(end)];
      if (!reserved && !this.#memory.grow(to)) return false;
      this.#mapped.add(from, to);
      this.#used.add(from, to);
      if (reserved) this.#reserved.add(from, to);
      return true;
    }, false);
  }

  /**
   * Where the heap starts and how far it may grow; `mmap` places mappings from `arena` up. The
   * main thread's stack ends at `stackTop`.
   */
  layout(heap: number, heapLimit: number, arena: number, stackTop: number): void {
    const start = pageUp(heap);
    this.restore([start, start, heapLimit, arena, stackTop]);
  }

  /** The state a fork's child restores besides the mapped ranges. */
  get breaks(): Breaks {
    return this.#locked<Breaks>(
      () => [this.#heapStart, this.#heapEnd, this.#heapLimit, this.#arena, this.#words[STACK_TOP] ?? 0],
      [0, 0, 0, 0, 0]
    );
  }

  restore([heapStart, heapEnd, heapLimit, arena, stackTop]: Breaks): void {
    this.#locked(() => {
      this.#heapStart = heapStart;
      this.#heapEnd = heapEnd;
      this.#heapLimit = heapLimit;
      this.#arena = arena;
      this.#words[STACK_TOP] = stackTop;
    }, undefined);
  }

  /** `brk`: moves the end of the heap to `to` when it can, and returns where it is. */
  brk(to: number): number {
    const before = this.#words[HEAP_END] ?? 0;
    return this.#locked(() => {
      if (to < this.#heapStart || to > this.#heapLimit) return this.#heapEnd;
      const [from, target] = [pageUp(this.#heapEnd), pageUp(to)];
      if (target > from) {
        const data = this.#words[DATA_LIMIT] ?? 0;
        if (data !== 0 && (target - this.#heapStart) / PAGE > data - 1) return this.#heapEnd;
        if (!this.#mapped.free(from, target) || !this.#room(target - from)) return this.#heapEnd;
        if (!this.#fresh(from, target)) return this.#heapEnd;
        this.#rights(from, target, PROT.read | PROT.write);
      } else if (target < from) {
        this.#mapped.remove(target, from);
        this.#reserved.remove(target, from);
        this.#rights(target, from, 0);
        this.changing(target, from);
        this.#forget(target, from);
      }
      this.#heapEnd = to;
      return to;
    }, before);
  }

  /** Maps `[start, end)` as zeros the program may not touch yet; false, with nothing changed, when there is no memory for it. */
  #fresh(start: number, end: number, reserved = false): boolean {
    if (!reserved && !this.#memory.grow(end)) return false;
    for (const [from, to] of this.#used.within(start, end)) this.#memory.zero(from, to);
    this.#rights(start, end, 0);
    this.changing(start, end);
    this.#forget(start, end);
    this.#mapped.add(start, end);
    this.#used.add(start, end);
    if (reserved) this.#reserved.add(start, end);
    else this.#reserved.remove(start, end);
    return true;
  }

  /**
   * Maps `length` zeroed bytes wherever there is room; undefined when there is none or the
   * limit of the address space is reached. `replaces` bytes are about to be unmapped: a
   * mapping that moves counts once.
   */
  map(length: number, replaces = 0, reserved = false): number | undefined {
    return this.#locked(() => {
      const size = pageUp(length);
      const at = this.#mapped.gap(size, this.#arena, this.#limit);
      if (at === undefined || !this.#room(size - replaces)) return undefined;
      return this.#fresh(at, at + size, reserved) ? at : undefined;
    }, undefined);
  }

  /**
   * Maps `length` zeroed bytes at `addr`, over whatever was there; false when it cannot.
   * `reserved` when the mapping has no access.
   */
  mapAt(addr: number, length: number, reserved = false): boolean {
    const end = addr + pageUp(length);
    if (addr % PAGE !== 0 || addr < PAGE || end > this.#limit) return false;
    return this.#locked(() => {
      // What is mapped there already is replaced, and counts once.
      let covered = 0;
      for (const [from, to] of this.#mapped.within(addr, end)) covered += to - from;
      if (!this.#room(end - addr - covered)) return false;
      return this.#fresh(addr, end, reserved);
    }, false);
  }

  /** False when the hole would split the mapped ranges into more than the state holds. */
  unmap(addr: number, length: number): boolean {
    return this.#locked(() => {
      this.#mapped.remove(addr, addr + pageUp(length));
      this.#reserved.remove(addr, addr + pageUp(length));
      this.#rights(addr, Math.min(addr + pageUp(length), this.#limit), 0);
      this.changing(addr, addr + pageUp(length));
      this.#forget(addr, addr + pageUp(length));
      return true;
    }, false);
  }

  /** Whether nothing is mapped in `[start, end)` and it lies inside the space. */
  free(start: number, end: number): boolean {
    return end <= this.#limit && this.#locked(() => this.#mapped.free(start, end), false);
  }

  /** Whether every page of `[addr, addr + length)` is mapped. */
  has(addr: number, length: number): boolean {
    return this.#locked(() => this.#mapped.covers(pageDown(addr), pageUp(addr + length)), false);
  }
}
