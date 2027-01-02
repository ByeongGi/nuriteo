/**
 * Writable shared mappings of files. No memory is the file's own pages, so a mapping holds
 * what was read from the file, and what the program writes to it goes back to the file when
 * the kernel is asked: at `msync`, at `munmap`, when the process exits or executes another
 * program. Only the pages that changed are written, found by comparing with a copy kept from
 * when the file was read; what others wrote to the rest of the file stays.
 *
 * Where the runner chooses the address, the mapping is in the memory processes share
 * (elf/window.ts), with its copy in step: every process that maps the same part of the file has
 * the same pages, and sees at once what the others store; a process that maps another part with
 * some of them has those at one address. A part that is open only for reading is there when
 * somebody has it there already. At an address the program chose, when the part is not inside
 * of the pages set apart for the file, and for the very same part once more, the mapping is in
 * the process's own memory, and then two processes see each other's changes only through the
 * file.
 *
 * What a program writes to the file with `write` shows in its mappings before the call returns,
 * and in those of other processes the next time they ask the kernel for something, or are
 * interrupted for it (`nuriteo_map_fresh`).
 *
 * What Linux does that this does not: a process killed by a signal writes nothing back, so what
 * was stored to a mapping is lost when every process that had it was killed.
 *
 * The table of mappings is in a page of the guest's memory that the program was not told of,
 * so every thread has it and a forked child gets its own. The kernel has the file of each
 * (`nuriteo_mapped`), and reads and writes it by the address it is mapped at, so a mapping
 * outlasts the descriptor it was made from.
 *
 * A System V shared memory segment is such a mapping of the file the kernel keeps for it
 * (`shmat`). A segment attached read-only is in the table too, with no copy, so that `shmdt`
 * finds it.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { input } from "../../../protocol/src/kernel-channel/frame.ts";
import { ERRNO, SYSCALL_FLAGS, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import { MAPPED, filesOf, tellMapped } from "./files.ts";
import type { ElfHost } from "./host.ts";
import { KIND } from "./rights.ts";
import { PAGE, pageUp } from "./space.ts";
import { FILE_BEHIND, WINDOW, inWindow } from "./window.ts";

const { fcntl: F, open: O } = SYSCALL_FLAGS;

/**
 * The table: a lock, then entries of the address, length, whether it is written back, copy, file offset,
 * segment, and whether the two addresses are of the memory processes share, counted from its
 * start.
 */
const LOCK = 0;
const FIRST = 32;
const ENTRY = 32;
const ENTRIES = (PAGE - FIRST) / ENTRY;
/** What is read of a file at a time to look for what changed. */
const CHUNK = 64 * PAGE;

type Entry = {
  readonly at: number;
  addr: number;
  length: number;
  /** Whether what the program stores goes back to the file. */
  writable: boolean;
  /** Where the copy is, or 0 when there is none: in the process's own memory of one that is not written back. */
  copy: number;
  offset: number;
  /** The id of the System V segment attached here, or -1. */
  segment: number;
  /** Whether the mapping and its copy are in the memory processes share. */
  far: boolean;
};

function quiet<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch (error) {
    if (error instanceof SyscallError) return undefined;
    throw error;
  }
}

/** Runs `work` on the entries in use, with the table locked; does nothing while there is no table. */
function withTable<T>(
  host: ElfHost,
  create: boolean,
  work: (entries: Entry[], free: () => Entry | undefined) => T
): T | undefined {
  let table = host.space.sharedTable;
  if (table === 0) {
    if (!create) return undefined;
    const page = host.space.map(PAGE);
    if (page === undefined) return undefined;
    table = host.space.adoptSharedTable(page);
    if (table !== page) host.space.unmap(page, PAGE);
  }
  const { words, view } = host.machine;
  const lock = table / 4 + LOCK;
  while (Atomics.compareExchange(words, lock, 0, 1) !== 0) Atomics.wait(words, lock, 1, 10);
  try {
    const read = (at: number): Entry => {
      const far = view.getUint32(at + 28, true) !== 0;
      const copy = view.getUint32(at + 12, true);
      return {
        at,
        addr: view.getUint32(at, true) + (far ? WINDOW : 0),
        length: view.getUint32(at + 4, true),
        writable: view.getUint32(at + 8, true) !== 0,
        copy: far && copy !== 0 ? copy + WINDOW : copy,
        offset: Number(view.getBigUint64(at + 16, true)),
        segment: view.getInt32(at + 24, true) - 1,
        far
      };
    };
    const all = Array.from({ length: ENTRIES }, (_, index) => read(table + FIRST + index * ENTRY));
    const result = work(
      all.filter((entry) => entry.length !== 0),
      () => all.find((entry) => entry.length === 0)
    );
    for (const entry of all) {
      const base = entry.far && entry.length !== 0 ? WINDOW : 0;
      view.setUint32(entry.at, entry.addr - base, true);
      view.setUint32(entry.at + 4, entry.length, true);
      view.setUint32(entry.at + 8, entry.writable ? 1 : 0, true);
      view.setUint32(entry.at + 12, entry.copy === 0 ? 0 : entry.copy - base, true);
      view.setBigUint64(entry.at + 16, BigInt(entry.offset), true);
      view.setInt32(entry.at + 24, entry.segment + 1, true);
      view.setUint32(entry.at + 28, base === 0 ? 0 : 1, true);
    }
    return result;
  } finally {
    Atomics.store(words, lock, 0);
    Atomics.notify(words, lock, 1);
  }
}

/** Whether the page at `addr` is past the end of the file it maps, as far as this process was told. */
function lost(host: ElfHost, addr: number): boolean {
  const { machine } = host;
  const kind = inWindow(addr) ? machine.windowRights.kind((addr - WINDOW) / PAGE) : machine.rights.kind(addr / PAGE);
  return (kind & KIND.pastEnd) !== 0;
}

/** The page at `page` of the mapping and its copy, in the process's memory or in the one processes share. */
function pagesOf(host: ElfHost, entry: Entry, page: number): readonly [now: Uint8Array, was: Uint8Array] {
  const [bytes, base] = entry.far ? [host.window.bytes, WINDOW] : [host.bytes, 0];
  const [now, was] = [page - base, entry.copy - base + page - entry.addr];
  return [bytes.subarray(now, now + PAGE), bytes.subarray(was, was + PAGE)];
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.every((byte, index) => byte === b[index]);

/**
 * Has the page `now` show what its file holds, `data`, where nothing was stored to it since
 * `was` was read. Word by word, so that what another thread or process stores meanwhile stays.
 */
function merge(now: Uint8Array, was: Uint8Array, data: Uint8Array): void {
  const [mine, old, next] = [now, was, data].map(
    ({ buffer, byteOffset }) => new BigInt64Array(buffer, byteOffset, PAGE / 8)
  ) as [BigInt64Array, BigInt64Array, BigInt64Array];
  next.forEach((word, index) => {
    const before = old[index] ?? 0n;
    if (word === before) return;
    Atomics.compareExchange(mine, index, before, word);
    old[index] = word;
  });
}

/** Writes the pages of `[start, end)` that changed since they were read or last written, up to the file's end. */
function write(host: ElfHost, entry: Entry, start: number, end: number): void {
  if (!entry.writable) return;
  for (let page = start; page < end; page += PAGE) {
    const [now, was] = pagesOf(host, entry, page);
    if (same(now, was) || lost(host, page)) continue;
    // A copy: the kernel is given bytes that no thread changes meanwhile.
    const data = now.slice();
    const args = [page, input(data), data.byteLength];
    const wrote = quiet(() => host.process.raw.invoke(NR.nuriteo_map_write, args, (result) => result.value));
    if (wrote === undefined) return;
    // What is past the end of the file was not written, and is when the file has grown.
    was.set(data.subarray(0, wrote));
    if (wrote < PAGE) return;
  }
}

/** What a shared mapping is besides its file and where it is. */
export type SharedKind = {
  /** The id of the System V segment the file is. */
  readonly segment?: number;
  /** Whether what the program stores goes back to the file; a segment attached read-only is only recorded. */
  readonly writable?: boolean;
  /** An address the file is mapped at, to have that one in place of a descriptor. */
  readonly behind?: number;
  /** Where in the memory processes share it is to be. */
  readonly at?: number;
  /** Only the pages other mappings of the file have already. */
  readonly join?: boolean;
};

/** A mapping in the memory processes share. */
export type Far = {
  readonly addr: number;
  /** How many bytes of it the file has. */
  readonly there: number;
  /** The pages were there; those past what others had mapped are not filled yet. */
  readonly joined: boolean;
  /** What the process had of the pages before, by their addresses, lengths and kinds (elf/rights.ts). */
  readonly had: readonly (readonly [addr: number, length: number, kind: number])[];
};

/** `munmap` in the memory processes share, after the table was told: what other entries of it have stays. */
export function unmapFar(host: ElfHost, addr: number, length: number): number {
  const end = addr + pageUp(length);
  const kept = withTable(host, false, (entries) =>
    entries
      .filter((entry) => entry.far && entry.addr < end && entry.addr + entry.length > addr)
      .map((entry) => [Math.max(entry.addr, addr), Math.min(entry.addr + entry.length, end)] as const)
  );
  return host.window.unmap(addr, length, kept ?? []);
}

/** Puts a mapping in the table; false when there is no room. */
function record(host: ElfHost, entry: Omit<Entry, "at">): boolean {
  return (
    withTable(host, true, (_entries, free) => {
      const found = free();
      if (found === undefined) return false;
      Object.assign(found, entry);
      return true;
    }) === true
  );
}

/** Whether `fd` may be mapped shared for writing: as on Linux, when it is open for reading and writing. */
const writes = (host: ElfHost, fd: number): boolean => (host.sys.fcntl(fd, F.F_GETFL, 0) & O.O_ACCMODE) === O.O_RDWR;

/**
 * Makes the `length` bytes at `addr`, just mapped in the process's own memory, a shared mapping
 * of `fd` from `offset`, and has `fill` read the file there. Returns how many bytes of it the
 * file has, or the negative errno `mmap` fails with.
 */
export function mapShared(
  host: ElfHost,
  fd: number,
  offset: number,
  addr: number,
  length: number,
  fill: (addr: number) => void,
  { segment = -1, writable = true, behind }: SharedKind = {}
): number {
  const size = pageUp(length);
  if (writable && behind === undefined && !writes(host, fd)) return -ERRNO.EACCES;
  const copy = writable ? host.space.map(size) : 0;
  if (copy === undefined) return -ERRNO.ENOMEM;
  const source = behind === undefined ? fd : FILE_BEHIND;
  const kind = writable ? MAPPED.writable : MAPPED.readOnly;
  const there = tellMapped(host, source, offset, addr, size, kind, behind) ?? -ERRNO.ENODEV;
  if (there >= 0) {
    fill(addr);
    if (copy !== 0) host.bytes.copyWithin(copy, addr, addr + size);
    if (record(host, { addr, length: size, writable, copy, offset, segment, far: false })) return there;
    host.sys.nuriteo_mapped(-1, addr, size, 0, MAPPED.nothing, 0);
  }
  if (copy !== 0) host.space.unmap(copy, size);
  return there < 0 ? there : -ERRNO.ENOMEM;
}

/**
 * Maps `length` bytes of `fd` from `offset` in the memory processes share, where every process
 * that maps them finds the same pages: their address and how many bytes of them the file has, a
 * negative errno, or undefined when they cannot be there and the caller maps them in the
 * process's own memory. `fill` reads the file to an address, for the first process to map it.
 */
export function mapFar(
  host: ElfHost,
  fd: number,
  offset: number,
  length: number,
  fill: (addr: number) => void,
  { segment = -1, writable = true, behind, at, join = false }: SharedKind = {}
): Far | number | undefined {
  if (!host.window.available) return undefined;
  if (writable && behind === undefined && !writes(host, fd)) return -ERRNO.EACCES;
  const size = pageUp(length);
  const got = join
    ? host.window.joinFile(fd, offset, size)
    : host.window.mapFile(fd, offset, size, {
        ...(at === undefined ? {} : { at }),
        ...(behind === undefined ? {} : { behind })
      });
  if (typeof got === "number") return undefined;
  const { addr, copy, had } = got;
  // A process that can write to the pages through another mapping of its own would be able to
  // through this one: it is a copy then.
  if (join && had.some(([, , kind]) => (kind & KIND.readOnly) === 0)) {
    unmapFar(host, addr, size);
    for (const [at, bytes, kind] of had) host.window.adopt(at - WINDOW, at - WINDOW + bytes, kind);
    return undefined;
  }
  let failed = -ERRNO.ENOMEM;
  try {
    const source = behind === undefined ? fd : FILE_BEHIND;
    const kind = writable ? MAPPED.writable : MAPPED.readOnly;
    const there = tellMapped(host, source, offset, addr, size, kind, behind) ?? -ERRNO.ENODEV;
    if (there >= 0) {
      if (got.fill) {
        fill(addr);
        host.window.bytes.copyWithin(copy - WINDOW, addr - WINDOW, addr - WINDOW + size);
        host.window.ready(addr);
      }
      const entry = { addr, length: size, writable, copy, offset, segment, far: true };
      if (record(host, entry)) return { addr, there, joined: !got.fill, had };
    } else failed = there;
  } catch (error) {
    unmapFar(host, addr, size);
    throw error;
  }
  unmapFar(host, addr, size);
  return failed;
}

/** The System V segment attached at `addr` and the length of the attachment, for `shmdt`. */
export function segmentAt(host: ElfHost, addr: number): { readonly id: number; readonly length: number } | undefined {
  return withTable(host, false, (entries) => {
    const entry = entries.find((other) => other.addr === addr && other.segment >= 0);
    return entry === undefined ? undefined : { id: entry.segment, length: entry.length };
  });
}

/**
 * The shared mapping around `addr` that is written back to its file: its addresses, where in
 * the file it starts, and where the copy of what was read is. Undefined when there is none.
 */
export function fileBehind(
  host: ElfHost,
  addr: number
): { start: number; end: number; offset: number; copy: number; segment: number } | undefined {
  return withTable(host, false, (entries) => {
    const entry = entries.find((other) => addr >= other.addr && addr < other.addr + other.length && other.writable);
    if (entry === undefined) return undefined;
    const { addr: start, length, offset, copy, segment } = entry;
    return { start, end: start + length, offset, copy, segment };
  });
}

/** Where what the file held is kept of the page at `page`, in the memory processes share; undefined when it is not there. */
export function copyBehind(host: ElfHost, page: number): number | undefined {
  return withTable(host, false, (entries) => {
    const entry = entries.find((other) => other.far && page >= other.addr && page < other.addr + other.length);
    return entry === undefined || entry.copy === 0 ? undefined : entry.copy + page - entry.addr;
  });
}

/** `msync` with `MS_INVALIDATE`: what the file holds now shows in the mappings in `[addr, addr + length)`. */
export function refreshShared(host: ElfHost, addr: number, length: number): void {
  const end = addr + pageUp(length);
  /** Calls `put` with each page of the file mapped in `[from, to)`, filled up with zeros. */
  const each = (from: number, to: number, put: (page: number, data: Uint8Array) => void): void => {
    for (let at = from; at < to; at += CHUNK) {
      const held = quiet(() => host.sys.nuriteo_map_read(at, Math.min(CHUNK, to - at)));
      if (held === undefined || held.byteLength === 0) return;
      const pages = new Uint8Array(pageUp(held.byteLength));
      pages.set(held);
      for (let done = 0; done < pages.byteLength; done += PAGE) {
        if (!lost(host, at + done)) put(at + done, pages.subarray(done, done + PAGE));
      }
    }
  };
  withTable(host, false, (entries) => {
    for (const entry of entries) {
      if (!entry.writable) continue;
      const [from, to] = [Math.max(addr, entry.addr), Math.min(end, entry.addr + entry.length)];
      each(from, to, (page, data) => {
        const [now, was] = pagesOf(host, entry, page);
        if (!same(data, was)) merge(now, was, data);
      });
    }
  });
  if (inWindow(addr)) return;
  for (const { start, end: last, shared, changed } of filesOf(host)) {
    // One that may be written is in the table above.
    if (!shared || changed) continue;
    each(Math.max(addr, start), Math.min(end, last), (page, data) => host.held(page, PAGE).set(data));
  }
}

/**
 * The calling thread wrote the bytes of a file that are mapped from `start` to `end`: they are
 * there now, whatever the program had stored there before. Only those, since what is next to
 * them may have been stored since and not be in the file yet.
 */
export function showOwn(host: ElfHost, start: number, end: number): void {
  for (let at = start; at < end;) {
    const held = quiet(() => host.sys.nuriteo_map_read(at, Math.min(CHUNK, end - at)));
    if (held === undefined || held.byteLength === 0) return;
    const last = at + held.byteLength;
    // A page that was past the end of the file is read whole when it is touched.
    while (at < last) {
      const to = Math.min(last, at - (at % PAGE) + PAGE);
      if (!lost(host, at)) put(host, at, held.subarray(held.byteLength - (last - at), held.byteLength - (last - to)));
      at = to;
    }
  }
}

/** Puts `data` in the page of a shared mapping it is in, and in the copy of what the file holds. */
function put(host: ElfHost, addr: number, data: Uint8Array): void {
  const page = addr - (addr % PAGE);
  const written = withTable(host, false, (entries) => {
    const entry = entries.find((other) => page >= other.addr && page < other.addr + other.length && other.copy !== 0);
    if (entry === undefined) return false;
    // The copy first: whoever compares the two meanwhile finds a change, and writes what is there.
    for (const bytes of [...pagesOf(host, entry, page)].reverse()) bytes.set(data, addr - page);
    return true;
  });
  if (written !== true) host.held(addr, data.byteLength).set(data);
}

/**
 * Has the page at `page` of a shared mapping show what is in its file, with what the process
 * stored to other mappings of that part of it.
 */
export function refreshPage(host: ElfHost, page: number): void {
  withTable(host, false, (entries) => {
    const here = entries.find((entry) => page >= entry.addr && page < entry.addr + entry.length);
    if (here === undefined) return;
    const offset = here.offset + page - here.addr;
    for (const entry of entries) {
      const at = entry.addr + offset - entry.offset;
      // One of another file may be met too, which is written back a little early.
      if (entry !== here && at >= entry.addr && at < entry.addr + entry.length) write(host, entry, at, at + PAGE);
    }
  });
  refreshShared(host, page, PAGE);
}

/** `msync`: writes back what changed in `[addr, addr + length)`. */
export function syncShared(host: ElfHost, addr: number, length: number): void {
  const end = addr + pageUp(length);
  withTable(host, false, (entries) => {
    for (const entry of entries) {
      const [from, to] = [Math.max(addr, entry.addr), Math.min(end, entry.addr + entry.length)];
      if (from < to) write(host, entry, from, to);
    }
  });
}

/** Every shared mapping written back: the process is about to end or to become another program. */
export function syncAllShared(host: ElfHost): void {
  withTable(host, false, (entries) => {
    for (const entry of entries) write(host, entry, entry.addr, entry.addr + entry.length);
  });
}

/**
 * `[addr, addr + length)` is about to be unmapped or mapped over: what changed there is
 * written back, and the mappings lose that part. Of one cut in two both ends stay, unless the
 * table has no room for another. Of two in the same place, one that is just there goes alone.
 */
export function releaseShared(host: ElfHost, addr: number, length: number): void {
  const end = addr + pageUp(length);
  const freed: [number, number][] = [];
  withTable(host, false, (entries, free) => {
    const here = entries.filter((entry) => entry.far && entry.addr === addr && entry.addr + entry.length === end);
    const one = here.find((entry) => !entry.writable) ?? here[0];
    for (const entry of one === undefined ? entries : [one]) {
      const last = entry.addr + entry.length;
      const [from, to] = [Math.max(addr, entry.addr), Math.min(end, last)];
      if (from >= to) continue;
      const other = from > entry.addr && to < last ? free() : undefined;
      const gone = from > entry.addr && to < last && other === undefined;
      write(host, entry, gone ? entry.addr : from, gone ? last : to);
      // A copy in the memory processes share goes with the pages, which the kernel takes back.
      const lose = (start: number, stop: number): void => {
        if (entry.copy !== 0 && !entry.far) freed.push([entry.copy + start - entry.addr, stop - start]);
      };
      const tail = {
        ...entry,
        addr: to,
        length: last - to,
        copy: entry.copy === 0 ? 0 : entry.copy + to - entry.addr,
        offset: entry.offset + to - entry.addr
      };
      if (gone || (from === entry.addr && to === last)) {
        lose(entry.addr, last);
        entry.length = 0;
      } else if (from === entry.addr) {
        lose(from, to);
        Object.assign(entry, tail);
      } else {
        lose(from, to);
        entry.length = from - entry.addr;
        if (other !== undefined) Object.assign(other, { ...tail, at: other.at });
      }
    }
  });
  for (const [copy, size] of freed) host.space.unmap(copy, size);
}
