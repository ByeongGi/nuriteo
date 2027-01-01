/**
 * Writable shared mappings of files. No memory is the file's own pages, so a mapping holds
 * what was read from the file, and what the program writes to it goes back to the file when
 * the kernel is asked: at `msync`, at `munmap`, when the process exits or executes another
 * program. Only the pages that changed are written, found by comparing with a copy kept from
 * when the file was read; what others wrote to the rest of the file stays.
 *
 * Where the runner chooses the address, the mapping is in the memory processes share
 * (elf/window.ts), with its copy after it: every process that maps the same part of the file
 * with the same length has the same pages, and sees at once what the others store. At an
 * address the program chose, when the file is already mapped with another length, and for a
 * second mapping of the same part in one process, the mapping is in the process's own memory,
 * and then two processes see each other's changes only through the file.
 *
 * What Linux does that this does not: what another process writes to the file with `write`
 * never shows in a mapping already made, and a process killed by a signal writes nothing
 * back, so what was stored to a mapping is lost when every process that had it was killed.
 *
 * The table of mappings is in a page of the guest's memory that the program was not told of,
 * so every thread has it and a forked child gets its own. Each mapping holds a descriptor of
 * its file, a duplicate the program does not know: one that closes every descriptor it has
 * closes these, and then nothing is written back.
 *
 * A System V shared memory segment is such a mapping of the file the kernel keeps for it
 * (`shmat`). A segment attached read-only is in the table too, with no descriptor, so that
 * `shmdt` finds it.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./space.ts";
import { WINDOW } from "./window.ts";

const { fcntl: F, open: O } = SYSCALL_FLAGS;

/**
 * The table: a lock, then entries of the address, length, descriptor, copy, file offset,
 * segment, and whether the two addresses are of the memory processes share, counted from its
 * start.
 */
const LOCK = 0;
const FIRST = 32;
const ENTRY = 32;
const ENTRIES = (PAGE - FIRST) / ENTRY;
/** Where the duplicates are put, away from the numbers a program expects to get. */
const DESCRIPTORS_FROM = 512;

type Entry = {
  readonly at: number;
  addr: number;
  length: number;
  /** The duplicate descriptor, or -1 for a mapping that is not written back. */
  fd: number;
  /** Where the copy is, or 0 with no descriptor. */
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
        fd: view.getInt32(at + 8, true),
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
      view.setInt32(entry.at + 8, entry.fd, true);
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

/** Writes the pages of `[start, end)` that changed since they were read or last written, up to the file's end. */
function write(host: ElfHost, entry: Entry, start: number, end: number): void {
  if (entry.fd < 0) return;
  // The mapping and its copy, in the process's memory or in the one processes share.
  const [bytes, base] = entry.far ? [host.window.bytes, WINDOW] : [host.bytes, 0];
  const size = quiet(() => host.sys.fstat(entry.fd).st_size);
  if (size === undefined) return;
  for (let page = start; page < end; page += PAGE) {
    const delta = page - entry.addr;
    const length = Math.min(PAGE, end - page, size - (entry.offset + delta));
    if (length <= 0) return;
    const [now, was] = [
      bytes.subarray(page - base, page - base + length),
      bytes.subarray(entry.copy - base + delta, entry.copy - base + delta + length)
    ];
    if (now.every((byte, index) => byte === was[index])) continue;
    // A copy: the kernel is given bytes that no thread changes meanwhile.
    const data = now.slice();
    if (quiet(() => host.sys.pwrite64(entry.fd, data, entry.offset + delta)) === undefined) return;
    was.set(data);
  }
}

/**
 * Makes the `length` bytes at `addr`, just read from `fd` at `offset`, a shared mapping of
 * that file; 0, or the error `mmap` fails with. `segment` is the id of the System V segment
 * the file is, and a segment attached read-only (`writable` false) is only recorded.
 */
export function mapShared(
  host: ElfHost,
  fd: number,
  offset: number,
  addr: number,
  length: number,
  segment = -1,
  writable = true
): number {
  const size = pageUp(length);
  const add = (kept: number, copy: number): boolean =>
    withTable(host, true, (_entries, free) => {
      const entry = free();
      if (entry === undefined) return false;
      Object.assign(entry, { addr, length: size, fd: kept, copy, offset, segment, far: false });
      return true;
    }) === true;
  if (!writable) return add(-1, 0) ? 0 : -ERRNO.ENOMEM;
  // As on Linux, the file must be open for reading and writing.
  if ((host.sys.fcntl(fd, F.F_GETFL, 0) & O.O_ACCMODE) !== O.O_RDWR) return -ERRNO.EACCES;
  const copy = host.space.map(size);
  if (copy === undefined) return -ERRNO.ENOMEM;
  const kept =
    quiet(() => host.sys.fcntl(fd, F.F_DUPFD_CLOEXEC, DESCRIPTORS_FROM)) ??
    quiet(() => host.sys.fcntl(fd, F.F_DUPFD_CLOEXEC, 0));
  if (kept === undefined || !add(kept, copy)) {
    if (kept !== undefined) quiet(() => host.sys.close(kept));
    host.space.unmap(copy, size);
    return -ERRNO.ENOMEM;
  }
  host.bytes.copyWithin(copy, addr, addr + size);
  return 0;
}

/**
 * Maps `length` bytes of `fd` from `offset` in the memory processes share, where every process
 * that maps them finds the same pages: their address, a negative errno, or undefined when
 * they cannot be there and the caller maps them in the process's own memory. `fill` reads the
 * file to an address, for the first process to map it. `segment` and `writable` are as for
 * `mapShared`.
 */
export function mapFar(
  host: ElfHost,
  fd: number,
  offset: number,
  length: number,
  fill: (addr: number) => void,
  segment = -1,
  writable = true
): number | undefined {
  if (!host.window.available) return undefined;
  if (writable && (host.sys.fcntl(fd, F.F_GETFL, 0) & O.O_ACCMODE) !== O.O_RDWR) return -ERRNO.EACCES;
  const size = pageUp(length);
  const got = host.window.mapFile(fd, offset, size);
  if (typeof got === "number") return undefined;
  const { addr } = got;
  // What the file held is after the mapping: pages the program was not given.
  const copy = addr + size;
  let kept: number | undefined;
  try {
    if (got.fill) {
      fill(addr);
      const bytes = host.window.bytes;
      bytes.copyWithin(copy - WINDOW, addr - WINDOW, addr - WINDOW + size);
      host.window.ready(addr);
    }
    if (writable) {
      kept =
        quiet(() => host.sys.fcntl(fd, F.F_DUPFD_CLOEXEC, DESCRIPTORS_FROM)) ??
        quiet(() => host.sys.fcntl(fd, F.F_DUPFD_CLOEXEC, 0));
    }
    const descriptor = kept ?? -1;
    const added =
      (!writable || kept !== undefined) &&
      withTable(host, true, (_entries, free) => {
        const entry = free();
        if (entry === undefined) return false;
        Object.assign(entry, { addr, length: size, fd: descriptor, copy, offset, segment, far: true });
        return true;
      }) === true;
    if (added) return addr;
  } catch (error) {
    host.window.unmap(addr, size);
    throw error;
  }
  if (kept !== undefined) quiet(() => host.sys.close(kept));
  host.window.unmap(addr, size);
  return -ERRNO.ENOMEM;
}

/** The System V segment attached at `addr` and the length of the attachment, for `shmdt`. */
export function segmentAt(host: ElfHost, addr: number): { readonly id: number; readonly length: number } | undefined {
  return withTable(host, false, (entries) => {
    const entry = entries.find((other) => other.addr === addr && other.segment >= 0);
    return entry === undefined ? undefined : { id: entry.segment, length: entry.length };
  });
}

/**
 * The file a shared mapping around `addr` goes back to: the addresses of the mapping, where in
 * the file it starts, the descriptor, and where the copy of what was read is, or 0. Undefined
 * when there is none the runner has a descriptor of.
 */
export function fileBehind(
  host: ElfHost,
  addr: number
): { start: number; end: number; offset: number; fd: number; copy: number } | undefined {
  return withTable(host, false, (entries) => {
    const entry = entries.find((other) => addr >= other.addr && addr < other.addr + other.length && other.fd >= 0);
    if (entry === undefined) return undefined;
    const { addr: start, length, offset, fd, copy } = entry;
    return { start, end: start + length, offset, fd, copy };
  });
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
 * written back, and the mappings lose that part. A mapping cut in two is given up whole.
 */
export function releaseShared(host: ElfHost, addr: number, length: number): void {
  const end = addr + pageUp(length);
  const freed: [number, number][] = [];
  withTable(host, false, (entries) => {
    for (const entry of entries) {
      const last = entry.addr + entry.length;
      const [from, to] = [Math.max(addr, entry.addr), Math.min(end, last)];
      if (from >= to) continue;
      const inside = from > entry.addr && to < last;
      write(host, entry, inside ? entry.addr : from, inside ? last : to);
      // A copy in the memory processes share goes with the pages, which the kernel takes back.
      const kept = entry.copy !== 0 && !entry.far;
      if (inside || (from === entry.addr && to === last)) {
        if (entry.fd >= 0) quiet(() => host.sys.close(entry.fd));
        if (kept) freed.push([entry.copy, entry.length]);
        entry.length = 0;
      } else if (from === entry.addr) {
        const cut = to - entry.addr;
        if (kept) freed.push([entry.copy, cut]);
        Object.assign(entry, {
          addr: to,
          length: entry.length - cut,
          copy: entry.copy === 0 ? 0 : entry.copy + cut,
          offset: entry.offset + cut
        });
      } else {
        if (kept) freed.push([entry.copy + (from - entry.addr), last - from]);
        entry.length = from - entry.addr;
      }
    }
  });
  for (const [copy, size] of freed) host.space.unmap(copy, size);
}
