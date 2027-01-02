/**
 * Memory that processes share. A process's memory is its own, in no other process's reach,
 * so what a program maps as shared (`mmap` with `MAP_SHARED`, of no file or for writing to a
 * file, and a System V segment) is not in it: it is in the arena, one memory every runner of
 * the machine has, and the program sees it at guest addresses from `WINDOW` on, past the end
 * of its own space. A forked child sees the same bytes at the same addresses, processes that
 * map the same part of a file are given the same pages, and a store by one process is what
 * the other loads next, as on Linux. How a file's pages get to the file is in elf/shared.ts.
 *
 * The kernel says which pages of the arena are whose (`nuriteo_shared_map`); it gives a forked
 * child what its parent held and takes back what a process that ended held. Which pages this
 * process holds, and what the program may do with each, is also in a table of its own memory
 * (elf/rights.ts), which the emulator reads before it touches the arena: a program that makes
 * up an address in the window reaches nothing it was not given.
 *
 * The emulator reaches the arena through the functions of elf/far.ts. Translated code has it
 * as a second memory once the process holds any shared page, and reads the same table for an
 * address outside the process's own space; on an engine whose functions have one memory it
 * asks the emulator. A system call reads and writes the arena in place, as it does the
 * process's memory, and a futex in it is a word of the arena, so a wake in one process ends a
 * wait in another.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./page.ts";
import { KIND, PROT } from "./rights.ts";
import { Waiters } from "./waiters.ts";

/** The guest address of the arena's first byte, and the bytes of it: crates/rv64-emu's `WINDOW`. */
export const WINDOW = 2 ** 36;
export const WINDOW_SIZE = 2 ** 30;
/** The high half of every address in the window. */
export const WINDOW_HIGH = WINDOW / 2 ** 32;
const WASM_PAGE = 65_536;
/** The arena's first page is the runners': who waits on the futexes of the window. */
const WAITERS_SIZE = PAGE / 4;

/** What it takes for `behind` to give only the pages a file has already. */
const JOIN = 1;
/** What `nuriteo_shared_map` returns has the first page of the copy from this bit on. */
const COPY_UNIT = 2 ** 20;
/** The descriptor that means the file mapped at an address. */
export const FILE_BEHIND = -2;
/** How long to wait, in all a little over the time pages rest, for those a process that ended had. */
const RESTING_MS = 50;
const RESTING_TRIES = 60;
const NOBODY = new Int32Array(new SharedArrayBuffer(4));

/** Where a mapping is to be, and the address of the one it takes the place of. */
export type Placed = { readonly at?: number; readonly behind?: number };
/** Pages the process was given: where they are, and for a file where what it held is kept. */
export type Taken = {
  readonly addr: number;
  readonly copy: number;
  /** The caller is to fill them from the file, and then to call `ready`. */
  readonly fill: boolean;
  /** What the process had of them before, by their addresses, lengths and kinds (elf/rights.ts). */
  readonly had: readonly (readonly [addr: number, length: number, kind: number])[];
};

/** Whether `addr` is in the window. */
export const inWindow = (addr: number): boolean => addr >= WINDOW && addr < WINDOW + WINDOW_SIZE;

export class Window {
  readonly #arena: WebAssembly.Memory | undefined;
  readonly #host: ElfHost;
  #bytes: Uint8Array | undefined;
  #words: Int32Array | undefined;
  /** Who waits on the futexes of the window, of any process. */
  readonly waiters: Waiters;

  constructor(arena: WebAssembly.Memory | undefined, host: ElfHost) {
    this.#arena = arena;
    this.#host = host;
    this.waiters = new Waiters(
      () => this.words,
      0,
      WAITERS_SIZE,
      (task) => host.lives(task)
    );
  }

  /** False on a host that gave no arena: nothing is shared there. */
  get available(): boolean {
    return this.#arena !== undefined;
  }

  /** The arena's bytes; a memory that grew, in any process, has a new buffer. */
  get bytes(): Uint8Array {
    const buffer = this.#arena?.buffer;
    if (buffer === undefined) return new Uint8Array(0);
    if (this.#bytes?.buffer !== buffer) {
      this.#bytes = new Uint8Array(buffer);
      this.#words = new Int32Array(buffer);
    }
    return this.#bytes;
  }

  /** The arena as 32-bit words, for futexes. */
  get words(): Int32Array {
    void this.bytes;
    return this.#words ?? new Int32Array(0);
  }

  /** The pages `[first, end)` the `length` bytes at `addr` are on; undefined when they are not all in the window. */
  #pages(addr: number, length: number): readonly [number, number] | undefined {
    if (!inWindow(addr) || length < 0 || addr - WINDOW + length > WINDOW_SIZE) return undefined;
    const at = addr - WINDOW;
    return [Math.floor(at / PAGE), Math.floor((at + Math.max(length, 1) - 1) / PAGE) + 1];
  }

  /** Whether the process holds every page of the `length` bytes at `addr`, whatever it may do with them. */
  holds(addr: number, length: number): boolean {
    const pages = this.#pages(addr, length);
    if (pages === undefined) return false;
    return this.#host.machine.windowRights.runs(...pages).every(([, , kind]) => (kind & KIND.held) !== 0);
  }

  /** Whether the process holds none of the pages of the `length` bytes at `addr`, which are all in the window. */
  vacant(addr: number, length: number): boolean {
    const pages = this.#pages(addr, length);
    return pages !== undefined && this.#host.machine.windowRights.runs(...pages).every(([, , kind]) => kind === 0);
  }

  /** Whether any of the pages has `mark` of `KIND`. */
  has(addr: number, length: number, mark: number): boolean {
    const pages = this.#pages(addr, length);
    if (pages === undefined) return false;
    return this.#host.machine.windowRights.runs(...pages).some(([, , kind]) => (kind & mark) !== 0);
  }

  /** The kind (elf/rights.ts) of the page at `addr`. */
  kindAt(addr: number): number {
    return this.#host.machine.windowRights.kind((addr - WINDOW) / PAGE);
  }

  /** The `length` bytes at `addr`, when the process holds them all; the program need not have any right to them. */
  held(addr: number, length: number): Uint8Array | undefined {
    if (!this.holds(addr, length)) return undefined;
    const { bytes } = this;
    const at = addr - WINDOW;
    return at + length > bytes.byteLength ? undefined : bytes.subarray(at, at + length);
  }

  /** `mprotect` of pages the process holds. */
  protect(addr: number, length: number, prot: number): void {
    const pages = this.#pages(addr, length);
    if (pages === undefined) return;
    this.#host.space.exclusive(() => this.#host.machine.windowRights.protect(...pages, prot));
  }

  /** Puts `mark` of `KIND` on those of the pages that the process holds, or with `on` false takes it off. */
  mark(addr: number, length: number, mark: number, on: boolean): void {
    const pages = this.#pages(addr, length);
    if (pages === undefined || length <= 0) return;
    const { windowRights } = this.#host.machine;
    this.#host.space.exclusive(() => {
      for (const [from, to, kind] of windowRights.runs(...pages)) {
        if ((kind & KIND.held) !== 0) windowRights.mark(from, to, mark, on);
      }
    });
  }

  /** Puts `guard` of `GUARD` on the pages, which the process holds, or with `on` false takes it off. */
  guard(addr: number, length: number, guard: number, on: boolean): void {
    const pages = this.#pages(addr, length);
    if (pages === undefined || length <= 0) return;
    this.#host.space.exclusive(() => this.#host.machine.windowRights.guard(...pages, guard, on));
  }

  /** The pages the process holds, in runs of one kind (elf/rights.ts), by their offsets in the window. */
  get kinds(): readonly (readonly [start: number, end: number, kind: number])[] {
    if (!this.#host.space.shares) return [];
    const { windowRights } = this.#host.machine;
    return windowRights
      .runs(0, windowRights.pages)
      .filter(([, , kind]) => kind !== 0)
      .map(([from, to, kind]) => [from * PAGE, to * PAGE, kind] as const);
  }

  /** The process holds the pages from `start` to `end` of the window, as its parent did. */
  adopt(start: number, end: number, kind: number): void {
    const { space, machine } = this.#host;
    space.exclusive(() => machine.windowRights.set(start / PAGE, end / PAGE, kind));
    space.noteShares();
  }

  /** The program holds the pages and may read and write them, or holds them no more. */
  #give(page: number, pages: number, held: boolean): void {
    const { space, machine } = this.#host;
    const kind = held ? KIND.held | PROT.read | PROT.write : 0;
    space.exclusive(() => machine.windowRights.set(page, page + pages, kind));
    // What is translated from now on reaches the window without the interpreter.
    if (held) space.noteShares();
  }

  /**
   * Asks the kernel for `length` bytes, of the file `fd` from `offset` or with `fd` -1 of no
   * file, and makes them the program's; or a negative errno.
   */
  #take(fd: number, offset: number, length: number, { at = 0, behind = 0 }: Placed): Taken | number {
    const arena = this.#arena;
    const pages = pageUp(length) / PAGE;
    if (arena === undefined || pages > WINDOW_SIZE / PAGE) return -ERRNO.ENOMEM;
    if (at !== 0 && !inWindow(at)) return -ERRNO.ENOMEM;
    const chosen = at === 0 ? 0 : (at - WINDOW) / PAGE;
    let got = 0;
    for (let tries = RESTING_TRIES; ; tries -= 1) {
      try {
        got = this.#host.invoke(NR.nuriteo_shared_map, [fd, offset, pages, chosen, behind]);
        break;
      } catch (error) {
        if (!(error instanceof SyscallError) || error.constructor !== SyscallError) throw error;
        // The runner of a process that ended may still store there, for a moment.
        if (error.errno !== ERRNO.EAGAIN || tries === 0) return -error.errno;
        Atomics.wait(NOBODY, 0, 0, RESTING_MS);
      }
    }
    const [clear, fill] = [(got & 1) !== 0, (got & 2) !== 0];
    const [page, copy] = [Math.floor((got % COPY_UNIT) / 4), Math.floor(got / COPY_UNIT)];
    const end = (Math.max(page, copy) + pages) * PAGE;
    try {
      // Another process may grow it at the same time: each asks for what is still missing.
      for (let size = arena.buffer.byteLength; size < end; size = arena.buffer.byteLength) {
        arena.grow(Math.ceil((end - size) / WASM_PAGE));
      }
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      this.#host.invoke(NR.nuriteo_shared_unmap, [page, pages]);
      return -ERRNO.ENOMEM;
    }
    if (clear) {
      for (const first of copy === 0 ? [page] : [page, copy]) this.bytes.fill(0, first * PAGE, (first + pages) * PAGE);
    }
    // What the program has already of them, by another mapping of the same part of the file.
    const had = this.#host.machine.windowRights
      .runs(page, page + pages)
      .filter(([, , kind]) => kind !== 0)
      .map(([from, to, kind]) => [WINDOW + from * PAGE, (to - from) * PAGE, kind] as const);
    this.#give(page, pages, true);
    return { addr: WINDOW + page * PAGE, copy: copy === 0 ? 0 : WINDOW + copy * PAGE, fill, had };
  }

  /**
   * `mmap` of `length` shared bytes with no file: their address, or a negative errno. With
   * `at` they are to be there, and with `behind` they take the place of those at that address,
   * which no other process may have.
   */
  map(length: number, placed: Placed = {}): number {
    const got = this.#take(-1, 0, length, placed);
    return typeof got === "number" ? got : got.addr;
  }

  /**
   * The pages every process that maps `length` bytes of the file `fd` from `offset` shares;
   * the caller fills them from the file when it is told to, and then calls `ready`. Or a
   * negative errno, `EBUSY` when the file's pages cannot be this process's too. With `behind`
   * the file is the one mapped at that address, which the caller is about to unmap.
   */
  mapFile(fd: number, offset: number, length: number, placed: Placed = {}): Taken | number {
    return this.#take(placed.behind === undefined ? fd : FILE_BEHIND, offset, length, placed);
  }

  /** `mapFile` of pages that are there already for another mapping; `ENOENT` when there are none. */
  joinFile(fd: number, offset: number, length: number): Taken | number {
    return this.#take(fd, offset, length, { behind: JOIN });
  }

  /**
   * The program reached for the page at `addr`, which was past the end of the file it maps. Up
   * to where the file has pages now, and from which one on the caller must fill them and then
   * call `ready` with it; undefined when the page is still past the end.
   */
  refill(addr: number): { readonly end: number; readonly from: number | undefined } | undefined {
    const got = this.#host.invoke(NR.nuriteo_shared_refill, [(addr - WINDOW) / PAGE]);
    if (got === 0) return undefined;
    const [end, from] = [got % COPY_UNIT, Math.floor(got / COPY_UNIT)];
    return { end: WINDOW + end * PAGE, from: from === 0 ? undefined : WINDOW + from * PAGE };
  }

  /** The pages at `addr`, which `mapFile` or `refill` said to fill, hold the file: others may map them. */
  ready(addr: number): void {
    this.#host.invoke(NR.nuriteo_shared_ready, [(addr - WINDOW) / PAGE]);
  }

  /**
   * `munmap` of pages of the window: the process no longer holds them, but those in `kept`,
   * which another mapping of the same file has too.
   */
  unmap(addr: number, length: number, kept: readonly (readonly [start: number, end: number])[] = []): number {
    if (addr % PAGE !== 0 || !inWindow(addr)) return -ERRNO.EINVAL;
    const page = (addr - WINDOW) / PAGE;
    const pages = Math.min(pageUp(length) / PAGE, WINDOW_SIZE / PAGE - page);
    if (!this.#host.space.shares || pages === 0 || page === 0) return 0;
    // The program loses the pages before they can be anyone else's.
    let from = page;
    for (const [start, end] of [...kept].sort((a, b) => a[0] - b[0])) {
      const [first, next] = [start, end].map((at) => (at - WINDOW) / PAGE) as [number, number];
      if (first > from) this.#give(from, Math.min(first, page + pages) - from, false);
      from = Math.max(from, next);
    }
    if (from < page + pages) this.#give(from, page + pages - from, false);
    this.#host.invoke(NR.nuriteo_shared_unmap, [page, pages]);
    return 0;
  }
}
