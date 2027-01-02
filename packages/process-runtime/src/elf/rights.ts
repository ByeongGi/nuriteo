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
 * And beside both are the page's guards: what else holds back from it, whatever its kind allows.
 * `mprotect` leaves them, and a page that is mapped anew has none.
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
/** What holds back from a page besides its kind. */
export const GUARD = {
  /** `mseal`: the mapping stays as it is until the program ends. */
  sealed: 1,
  /** A userfaultfd is told when the page is missing (elf/userfault.ts), */
  watched: 2,
  /** and it is: no access goes through. */
  absent: 4,
  /** A userfaultfd is told when the page is written. */
  protected: 8,
  /** Any access is a `SIGBUS` (`UFFDIO_POISON`). */
  poisoned: 16,
  /** What the page holds is being taken elsewhere: an access waits. */
  moving: 32,
  /** It is the parent's, who is given what is written there (elf/vfork.ts). */
  lent: 64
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
 * - `kinds` has the kinds;
 * - `guards` has the guards. That of page 0, which nothing is ever mapped at, says whether there
 *   is any.
 */
export type Tables = Readonly<Record<(typeof TABLES)[number], number>>;
export const TABLES = ["all", "read", "write", "readRun", "writeRun", "kinds", "guards"] as const;

/** The tables of `pages` pages, one after another from `at`. */
export function tablesAt(at: number, pages: number): Tables {
  return Object.fromEntries(TABLES.map((name, index) => [name, at + index * pages])) as Tables;
}

/**
 * What the machine lets a program do with a page of `kind`, as riscv64 Linux sets it up: there is
 * no page that is written and not read, so `PROT_WRITE` gives both, and one that is only run
 * (`PROT_EXEC`) is not read, where x86-64 without protection keys lets it be.
 */
function rightsOf(kind: number, guards: number): number {
  if ((kind & KIND.pastEnd) !== 0 || (guards & (GUARD.absent | GUARD.poisoned | GUARD.moving)) !== 0) return 0;
  const reads = (kind & (PROT.read | PROT.write)) !== 0 ? RIGHT.read : 0;
  const rights = reads | (kind & (PROT.write | PROT.exec));
  return (guards & (GUARD.protected | GUARD.lent)) === 0 ? rights : rights & ~RIGHT.write;
}

export class Rights {
  readonly #table: Uint8Array;
  readonly #kinds: Uint8Array;
  readonly #guards: Uint8Array;
  /** Of each right: its bits in `all`, and the two tables of it alone. */
  readonly #single: readonly (readonly [right: number, table: Uint8Array, run: Uint8Array])[];

  /** The rights of `pages` pages whose tables are at `tables` in `buffer`, which is zeros at first: no right to anything. */
  constructor(buffer: ArrayBufferLike, tables: Tables, pages: number) {
    const table = (name: keyof Tables): Uint8Array => new Uint8Array(buffer, tables[name], pages);
    this.#table = table("all");
    this.#kinds = table("kinds");
    this.#guards = table("guards");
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

  /** Makes every page from `first` to `end` of `kind`, with no guard. */
  set(first: number, end: number, kind: number): void {
    if (first >= end) return;
    if (this.guarded) this.#guards.fill(0, Math.max(first, 1), end);
    this.#change(first, end, kind);
  }

  /** Makes every page from `first` to `end` of `kind`, and leaves their guards. */
  #change(first: number, end: number, kind: number): void {
    this.#kinds.fill(kind, first, end);
    if (!this.guarded) this.#derive(first, end, kind, 0);
    else for (const [from, to, guards] of this.guardRuns(first, end)) this.#derive(from, to, kind, guards);
  }

  /** Whether any page has, or had, a guard. */
  get guarded(): boolean {
    return this.#guards[0] !== 0;
  }

  /** The guards of `page`. */
  guards(page: number): number {
    return page === 0 ? 0 : (this.#guards[page] ?? 0);
  }

  /** Puts `guard` of `GUARD` on the pages from `first` to `end`, or with `on` false takes it off. */
  guard(first: number, end: number, guard: number, on: boolean): void {
    if (!on && !this.guarded) return;
    this.#guards[0] = 1;
    for (const [from, to, guards] of this.guardRuns(Math.max(first, 1), end)) {
      const now = on ? guards | guard : guards & ~guard;
      if (now === guards) continue;
      this.#guards.fill(now, from, to);
      for (const [low, high, kind] of this.runs(from, to)) this.#derive(low, high, kind, now);
    }
  }

  /** The pages from `first` to `end` in runs of the same guards. */
  guardRuns(first: number, end: number): (readonly [first: number, end: number, guards: number])[] {
    return runsOf(this.#guards, first, end);
  }

  /** Makes the `PROT_*` of the pages from `first` to `end` `prot`, and leaves their marks. */
  protect(first: number, end: number, prot: number): void {
    for (const [from, to, kind] of this.runs(first, end)) this.#change(from, to, (kind & ~PROT.all) | prot);
  }

  /** Puts `mark` of `KIND` on the pages from `first` to `end`, or with `on` false takes it off. */
  mark(first: number, end: number, mark: number, on: boolean): void {
    for (const [from, to, kind] of this.runs(first, end)) this.#change(from, to, on ? kind | mark : kind & ~mark);
  }

  /** Writes what accesses look at for pages that are all of `kind` and have the same `guards`. */
  #derive(first: number, end: number, kind: number, guards: number): void {
    const rights = rightsOf(kind, guards);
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
    return runsOf(this.#kinds, first, end);
  }
}

/** The entries of `table` from `first` to `end` in runs of one value. */
function runsOf(table: Uint8Array, first: number, end: number): (readonly [number, number, number])[] {
  const found: (readonly [number, number, number])[] = [];
  for (let from = first; from < end;) {
    const value = table[from] ?? 0;
    let to = from + 1;
    while (to < end && table[to] === value) to += 1;
    found.push([from, to, value]);
    from = to;
  }
  return found;
}
