/**
 * What a program may do with each page of its memory.
 *
 * The emulator's memory has no page protection of its own, so there is a byte for every page,
 * outside the program's address space, and every load, store and instruction fetch looks at the
 * byte of its page before it does anything: the interpreter (crates/rv64-emu, `access`) and
 * translated code (elf/jit.ts) in the same way, and a system call that is given memory too
 * (`ElfHost.span`). The byte of a page that is not mapped is 0, so one look tells that an
 * address is in the memory at all.
 *
 * An access may run on into the next page, and would have to look at two bytes. A page
 * therefore also says whether the same is allowed on it and the page after it both.
 *
 * Beside that is what the program asked for, the page's kind: `PROT_*` as `mmap` and `mprotect`
 * were given them, which is what `/proc/<pid>/maps` shows, and marks the access does not go by.
 *
 * The process's own pages and those of the memory processes share (elf/window.ts) have such
 * tables each. They are in the memory every thread of the process has. `mprotect` in one thread
 * is seen by the others at their next look: an access another thread is in the middle of, its
 * look done, still goes through.
 */
import { PAGE } from "./page.ts";

/** `PROT_*`. */
export const PROT = { read: 1, write: 2, exec: 4, all: 7 } as const;
/** Marks of a page's kind beside its `PROT_*`. */
export const KIND = {
  /** The mapping grows to an address right below it that the program touches (`MAP_GROWSDOWN`). */
  growsDown: 8,
  /** It is past the end of the file that is mapped: any access is a `SIGBUS`. */
  pastEnd: 16,
  /** The process holds the page: of the memory processes share, where nothing else says so. */
  held: 32,
  /** And of a process's own memory: a forked child finds zeros there (`MADV_WIPEONFORK`). */
  wiped: 32,
  /** It is of a file that is shared and was opened only to be read: `mprotect` does not make it writable. */
  readOnly: 64,
  /** It was mapped with `MAP_SHARED`; said of a process's own memory, as the other is all shared. */
  shared: 128
} as const;
/** The bits the interpreter and system calls look for, the same numbers as in `crates/rv64-emu`'s `access`. */
export const RIGHT = { read: 1, write: 2, exec: 4, readOn: 8, writeOn: 16 } as const;
/** From a right on one page to the same on it and the next. */
const ON = 3;

/**
 * Where the tables of some pages are, a byte for each page in each:
 *
 * - `all` has every right as bits (`RIGHT`), for the interpreter and for system calls;
 * - `read` and `write` have one of them each, as 1 or 0, for translated code, which compares the
 *   byte with the high half of the address and so looks at both at once;
 * - `readRun` and `writeRun` say how many pages from this one on have it, up to two, for its
 *   accesses of more bytes than one;
 * - `kinds` has the kinds.
 */
export type Tables = Readonly<Record<(typeof TABLES)[number], number>>;
export const TABLES = ["all", "read", "write", "readRun", "writeRun", "kinds"] as const;

/** The tables of `pages` pages, one after another from `at`. */
export function tablesAt(at: number, pages: number): Tables {
  return Object.fromEntries(TABLES.map((name, index) => [name, at + index * pages])) as Tables;
}

/**
 * What the machine lets a program do with a page of `kind`, as riscv64 Linux sets it up: there is
 * no page that is written and not read, so `PROT_WRITE` gives both, and one that is only run
 * (`PROT_EXEC`) is not read, where x86-64 without protection keys lets it be.
 */
function rightsOf(kind: number): number {
  if ((kind & KIND.pastEnd) !== 0) return 0;
  const reads = (kind & (PROT.read | PROT.write)) !== 0 ? RIGHT.read : 0;
  return reads | (kind & (PROT.write | PROT.exec));
}

export class Rights {
  readonly #table: Uint8Array;
  readonly #kinds: Uint8Array;
  /** Of each right: its bits in `all`, and the two tables of it alone. */
  readonly #single: readonly (readonly [right: number, table: Uint8Array, run: Uint8Array])[];

  /** The rights of `pages` pages whose tables are at `tables` in `buffer`, which is zeros at first: no right to anything. */
  constructor(buffer: ArrayBufferLike, tables: Tables, pages: number) {
    const table = (name: keyof Tables): Uint8Array => new Uint8Array(buffer, tables[name], pages);
    this.#table = table("all");
    this.#kinds = table("kinds");
    this.#single = [
      [RIGHT.read, table("read"), table("readRun")],
      [RIGHT.write, table("write"), table("writeRun")]
    ];
  }

  /** The number of pages there can be. */
  get pages(): number {
    return this.#table.length;
  }

  /** The kind of `page`, 0 for one with no access and no mark. */
  kind(page: number): number {
    return this.#kinds[page] ?? 0;
  }

  /** Makes every page from `first` to `end` of `kind`. */
  set(first: number, end: number, kind: number): void {
    if (first >= end) return;
    this.#kinds.fill(kind, first, end);
    this.#derive(first, end, kind);
  }

  /** Makes the `PROT_*` of the pages from `first` to `end` `prot`, and leaves their marks. */
  protect(first: number, end: number, prot: number): void {
    for (const [from, to, kind] of this.runs(first, end)) this.set(from, to, (kind & ~PROT.all) | prot);
  }

  /** Puts `mark` of `KIND` on the pages from `first` to `end`, or with `on` false takes it off. */
  mark(first: number, end: number, mark: number, on: boolean): void {
    for (const [from, to, kind] of this.runs(first, end)) this.set(from, to, on ? kind | mark : kind & ~mark);
  }

  /** Writes what accesses look at for pages that are all of `kind`. */
  #derive(first: number, end: number, kind: number): void {
    const rights = rightsOf(kind);
    const both = (RIGHT.read | RIGHT.write) & rights;
    if (end - first > 1) this.#write(first, end - 1, rights | (both << ON));
    this.#write(end - 1, end, rights | ((both & (this.#table[end] ?? 0)) << ON));
    if (first === 0) return;
    const before = (this.#table[first - 1] ?? 0) & (RIGHT.read | RIGHT.write | RIGHT.exec);
    this.#write(first - 1, first, before | ((both & before) << ON));
  }

  /** No page is for a moment less than it was and will be: another thread may be using it. */
  #write(first: number, end: number, rights: number): void {
    this.#table.fill(rights, first, end);
    for (const [right, table, run] of this.#single) {
      const has = (rights & right) === 0 ? 0 : 1;
      table.fill(has, first, end);
      run.fill((rights & (right << ON)) === 0 ? has : 2, first, end);
    }
  }

  /**
   * The first page of the `length` bytes from `addr`, counted from the table's start, that does
   * not give `right`, or undefined when all of them do.
   */
  lacking(addr: number, length: number, right: number): number | undefined {
    if (length <= 0) return undefined;
    const table = this.#table;
    for (let page = Math.floor(addr / PAGE), last = Math.floor((addr + length - 1) / PAGE); page <= last; page += 1) {
      if (((table[page] ?? 0) & right) === 0) return page;
    }
    return undefined;
  }

  /** The pages from `first` to `end` in runs of one kind. */
  runs(first: number, end: number): (readonly [first: number, end: number, kind: number])[] {
    const kinds = this.#kinds;
    const found: (readonly [number, number, number])[] = [];
    for (let from = first; from < end;) {
      const kind = kinds[from] ?? 0;
      let to = from + 1;
      while (to < end && kinds[to] === kind) to += 1;
      found.push([from, to, kind]);
      from = to;
    }
    return found;
  }
}
