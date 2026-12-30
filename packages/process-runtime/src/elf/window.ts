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
 * process holds is also in a page set of its own memory, a bit for each page, which the
 * emulator reads before it touches the arena and a fork copies with the rest: a program that
 * makes up an address in the window reaches nothing it was not given.
 *
 * The emulator reaches the arena through the functions of elf/far.ts. Translated code has it
 * as a second memory once the process holds any shared page, and reads the same page set for
 * an address outside the process's own space; on an engine whose functions have one memory it
 * asks the emulator. A system call reads and writes the arena in place, as it does the
 * process's memory, and a futex in it is a word of the arena, so a wake in one process ends a
 * wait in another.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./space.ts";

/** The guest address of the arena's first byte, and the bytes of it: crates/rv64-emu's `WINDOW`. */
export const WINDOW = 2 ** 36;
export const WINDOW_SIZE = 2 ** 30;
/** The high half of every address in the window. */
export const WINDOW_HIGH = WINDOW / 2 ** 32;
/** Bytes of the set of pages held: a bit for each page of the window. */
const HELD_BYTES = WINDOW_SIZE / PAGE / 8;
const WASM_PAGE = 65_536;
/** The arena's first page is the runners': counts of futex wakes, as `Space.noteWake` keeps for the process. */
const WAKE_COUNTS = PAGE / 4;

/** Whether `addr` is in the window. */
export const inWindow = (addr: number): boolean => addr >= WINDOW && addr < WINDOW + WINDOW_SIZE;

export class Window {
  readonly #arena: WebAssembly.Memory | undefined;
  readonly #host: ElfHost;
  #bytes: Uint8Array | undefined;
  #words: Int32Array | undefined;

  constructor(arena: WebAssembly.Memory | undefined, host: ElfHost) {
    this.#arena = arena;
    this.#host = host;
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

  /** Whether the process holds every page of the `length` bytes at `addr`. */
  holds(addr: number, length: number): boolean {
    const held = this.#host.space.held;
    if (held === 0 || !inWindow(addr) || length < 0 || addr - WINDOW + length > WINDOW_SIZE) return false;
    const { bytes } = this.#host.machine;
    const [first, last] = [
      Math.floor((addr - WINDOW) / PAGE),
      Math.floor((addr - WINDOW + Math.max(length, 1) - 1) / PAGE)
    ];
    for (let page = first; page <= last; page += 1) {
      if (((bytes[held + (page >>> 3)] ?? 0) & (1 << (page & 7))) === 0) return false;
    }
    return true;
  }

  /** The `length` bytes at `addr`, when the process holds them all. */
  span(addr: number, length: number): Uint8Array | undefined {
    if (!this.holds(addr, length)) return undefined;
    const { bytes } = this;
    const at = addr - WINDOW;
    return at + length > bytes.byteLength ? undefined : bytes.subarray(at, at + length);
  }

  #mark(page: number, pages: number, held: boolean): void {
    const { bytes } = this.#host.machine;
    const set = this.#host.space.held;
    for (let at = page; at < page + pages; at += 1) {
      if (held) Atomics.or(bytes, set + (at >>> 3), 1 << (at & 7));
      else Atomics.and(bytes, set + (at >>> 3), ~(1 << (at & 7)) & 0xff);
    }
  }

  /** The set of pages held, made at the first mapping; false when there is no room for it. */
  #prepare(): boolean {
    const { space, machine } = this.#host;
    if (space.held !== 0) return true;
    const set = space.map(HELD_BYTES);
    if (set === undefined) return false;
    if (space.adoptHeld(set) !== set) space.unmap(set, HELD_BYTES);
    else {
      machine.share(set);
      // What is translated from now on reaches the window without the interpreter.
      space.invalidateCode();
    }
    return true;
  }

  /**
   * Asks the kernel for `pages` pages, of the file `fd` from `offset` or with `fd` -1 of no
   * file, and makes them the program's. Returns their address and whether the caller must fill
   * them from the file, or a negative errno.
   */
  #take(fd: number, offset: number, pages: number): { readonly addr: number; readonly fill: boolean } | number {
    const arena = this.#arena;
    if (arena === undefined || pages > WINDOW_SIZE / PAGE || !this.#prepare()) return -ERRNO.ENOMEM;
    let got: number;
    try {
      got = this.#host.invoke(NR.nuriteo_shared_map, [fd, offset, pages]);
    } catch (error) {
      if (error instanceof SyscallError && error.constructor === SyscallError) return -error.errno;
      throw error;
    }
    const [page, clear, fill] = [Math.floor(got / 4), (got & 1) !== 0, (got & 2) !== 0];
    // A file's pages are followed by as many for what the file held (elf/shared.ts).
    const end = (page + (fd < 0 ? pages : pages * 2)) * PAGE;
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
    if (clear) this.bytes.fill(0, page * PAGE, end);
    this.#mark(page, pages, true);
    return { addr: WINDOW + page * PAGE, fill };
  }

  /** `mmap` of `length` shared bytes with no file: their address, or a negative errno. */
  map(length: number): number {
    const got = this.#take(-1, 0, pageUp(length) / PAGE);
    return typeof got === "number" ? got : got.addr;
  }

  /**
   * The pages every process that maps `length` bytes of the file `fd` from `offset` shares:
   * their address, and whether the caller must fill them from the file and then call `ready`;
   * or a negative errno, `EBUSY` when the file's pages cannot be this process's too.
   */
  mapFile(fd: number, offset: number, length: number): { readonly addr: number; readonly fill: boolean } | number {
    return this.#take(fd, offset, pageUp(length) / PAGE);
  }

  /** The pages at `addr`, which `mapFile` said to fill, hold the file: others may map them. */
  ready(addr: number): void {
    this.#host.invoke(NR.nuriteo_shared_ready, [(addr - WINDOW) / PAGE]);
  }

  /** `munmap` of pages of the window: the process no longer holds them. */
  unmap(addr: number, length: number): number {
    if (addr % PAGE !== 0 || !inWindow(addr)) return -ERRNO.EINVAL;
    const page = (addr - WINDOW) / PAGE;
    const pages = Math.min(pageUp(length) / PAGE, WINDOW_SIZE / PAGE - page);
    if (this.#host.space.held === 0 || pages === 0 || page === 0) return 0;
    // The program loses the pages before they can be anyone else's.
    this.#mark(page, pages, false);
    this.#host.invoke(NR.nuriteo_shared_unmap, [page, pages]);
    return 0;
  }

  /** How many wakes the futex at `addr`, or one that shares its count, has had: any process's. */
  wakes(addr: number): number {
    return Atomics.load(this.words, ((addr - WINDOW) / 4) % WAKE_COUNTS);
  }

  noteWake(addr: number): void {
    Atomics.add(this.words, ((addr - WINDOW) / 4) % WAKE_COUNTS, 1);
  }
}
