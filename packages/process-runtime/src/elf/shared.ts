/**
 * Writable shared mappings of files. The guest's memory is the process's own, so a mapping
 * is a copy of the file, and what the program writes to it goes back to the file when the
 * kernel is asked: at `msync`, at `munmap`, when the process exits or executes another
 * program. Only the pages the program changed are written, found by comparing with a copy
 * kept from when the file was read; what others wrote to the rest of the file stays.
 *
 * What Linux does that this does not: another process's writes to the file never show in a
 * mapping already made, two processes that map a file see each other's changes only through
 * the file, and a process killed by a signal writes nothing back.
 *
 * The table of mappings and the copies are in pages of the guest's memory that the program
 * was not told of, so every thread has them and a forked child gets its own. Each mapping
 * holds a descriptor of its file, a duplicate the program does not know: one that closes
 * every descriptor it has closes these, and then nothing is written back.
 *
 * A System V shared memory segment is such a mapping of the file the kernel keeps for it
 * (`shmat`), so it has the same limits: processes attached to one segment see each other's
 * changes only once they are written back. A segment attached read-only is in the table
 * too, with no descriptor and no copy, so that `shmdt` finds it.
 *
 * Memory mapped shared with no file is not here: processes see one another's stores to it
 * at once (elf/window.ts).
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./space.ts";

const { fcntl: F, open: O } = SYSCALL_FLAGS;

/** The table: a lock, then entries of the address, length, descriptor, copy, file offset and segment. */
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
    const read = (at: number): Entry => ({
      at,
      addr: view.getUint32(at, true),
      length: view.getUint32(at + 4, true),
      fd: view.getInt32(at + 8, true),
      copy: view.getUint32(at + 12, true),
      offset: Number(view.getBigUint64(at + 16, true)),
      segment: view.getInt32(at + 24, true) - 1
    });
    const all = Array.from({ length: ENTRIES }, (_, index) => read(table + FIRST + index * ENTRY));
    const result = work(
      all.filter((entry) => entry.length !== 0),
      () => all.find((entry) => entry.length === 0)
    );
    for (const entry of all) {
      view.setUint32(entry.at, entry.addr, true);
      view.setUint32(entry.at + 4, entry.length, true);
      view.setInt32(entry.at + 8, entry.fd, true);
      view.setUint32(entry.at + 12, entry.copy, true);
      view.setBigUint64(entry.at + 16, BigInt(entry.offset), true);
      view.setInt32(entry.at + 24, entry.segment + 1, true);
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
  const { bytes } = host;
  const size = quiet(() => host.sys.fstat(entry.fd).st_size);
  if (size === undefined) return;
  for (let page = start; page < end; page += PAGE) {
    const delta = page - entry.addr;
    const length = Math.min(PAGE, end - page, size - (entry.offset + delta));
    if (length <= 0) return;
    const [now, was] = [
      bytes.subarray(page, page + length),
      bytes.subarray(entry.copy + delta, entry.copy + delta + length)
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
      Object.assign(entry, { addr, length: size, fd: kept, copy, offset, segment });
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

/** The System V segment attached at `addr` and the length of the attachment, for `shmdt`. */
export function segmentAt(host: ElfHost, addr: number): { readonly id: number; readonly length: number } | undefined {
  return withTable(host, false, (entries) => {
    const entry = entries.find((other) => other.addr === addr && other.segment >= 0);
    return entry === undefined ? undefined : { id: entry.segment, length: entry.length };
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
      const kept = entry.copy !== 0;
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
          copy: kept ? entry.copy + cut : 0,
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
