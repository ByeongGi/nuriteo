/**
 * Which files the program's memory was read from: what `/proc/<pid>/maps` names, and what a core
 * dump leaves out because a debugger finds it in the file (elf/core.ts). Nothing the program does
 * depends on it. A mapping is a copy of its file here, so this is noted when one is made and
 * followed when it is unmapped, mapped over, moved, protected or changed.
 *
 * The kernel keeps its own account of the files mapped (`nuriteo_mapped`), to which it holds on
 * while they are. This table also says when there is anything to tell it of memory that is
 * unmapped, which mostly is no file's.
 *
 * The table is in pages of the guest's memory that the program was not told of, so every thread
 * has it and a forked child gets its own.
 */
import type { Sys } from "../../../protocol/src/sys/index.ts";
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./space.ts";
import { inWindow } from "./window.ts";

const { at: AT } = SYSCALL_FLAGS;
const PATH_MAX = 4096;

/** Pages read from a file. */
export type FileMapping = {
  readonly start: number;
  readonly end: number;
  /** The path of the file when it was mapped, as `readlink` gave it. */
  readonly path: Uint8Array;
  /** Where in the file `start` is. */
  readonly offset: number;
  /** `MAP_SHARED`. */
  readonly shared: boolean;
  /** The program or a tracer may have changed it: it is no longer what the file holds. */
  readonly changed: boolean;
};

/** The table: a lock, how many mappings and bytes of paths, the lowest and highest address, the mappings, the paths. */
const TABLE = 16 * PAGE;
const LOCK = 0;
const COUNT = 4;
const USED = 8;
const LOW = 12;
const HIGH = 16;
const FIRST = 32;
/** More than any program here maps; one past them has no name. */
const ENTRIES = 1024;
/** Of a mapping: its two addresses, the offset in the file, where its path is and how long, and flags; each starts a multiple of 8. */
const ENTRY = 32;
const PATHS = FIRST + ENTRIES * ENTRY;
const SHARED = 1;
const CHANGED = 2;

/** The path of what `fd` is open on, or undefined when the kernel does not say. */
export function pathOf(sys: Sys, fd: number): Uint8Array | undefined {
  try {
    return sys.readlinkat(AT.AT_FDCWD, `/proc/self/fd/${fd}`, PATH_MAX);
  } catch (error) {
    if (error instanceof SyscallError && error.constructor === SyscallError) return undefined;
    throw error;
  }
}

function read(host: ElfHost, table: number, index: number): FileMapping {
  const { view, bytes } = host;
  const at = table + FIRST + index * ENTRY;
  const path = table + PATHS + view.getUint32(at + 16, true);
  const flags = view.getUint32(at + 24, true);
  return {
    start: view.getUint32(at, true),
    end: view.getUint32(at + 4, true),
    offset: view.getFloat64(at + 8, true),
    path: bytes.slice(path, path + view.getUint32(at + 20, true)),
    shared: (flags & SHARED) !== 0,
    changed: (flags & CHANGED) !== 0
  };
}

/** Where `path` is among the paths: that of another mapping when it is the same one. */
function place(host: ElfHost, table: number, path: Uint8Array): number | undefined {
  const { view, bytes } = host;
  for (let at = table + FIRST; at < table + FIRST + view.getUint32(table + COUNT, true) * ENTRY; at += ENTRY) {
    if (view.getUint32(at + 20, true) !== path.byteLength) continue;
    const held = view.getUint32(at + 16, true);
    if (path.every((byte, index) => bytes[table + PATHS + held + index] === byte)) return held;
  }
  const used = view.getUint32(table + USED, true);
  if (PATHS + used + path.byteLength > TABLE) return undefined;
  bytes.set(path, table + PATHS + used);
  view.setUint32(table + USED, used + path.byteLength, true);
  return used;
}

/** Puts a mapping after the others; false when there is no room. */
function append(host: ElfHost, table: number, mapping: FileMapping): boolean {
  const { view } = host;
  const count = view.getUint32(table + COUNT, true);
  if (count === ENTRIES) return false;
  const path = place(host, table, mapping.path);
  if (path === undefined) return false;
  const at = table + FIRST + count * ENTRY;
  view.setUint32(at, mapping.start, true);
  view.setUint32(at + 4, mapping.end, true);
  view.setFloat64(at + 8, mapping.offset, true);
  view.setUint32(at + 16, path, true);
  view.setUint32(at + 20, mapping.path.byteLength, true);
  view.setUint32(at + 24, (mapping.shared ? SHARED : 0) | (mapping.changed ? CHANGED : 0), true);
  const [low, high] =
    count === 0 ? [mapping.start, mapping.end] : [LOW, HIGH].map((it) => view.getUint32(table + it, true));
  view.setUint32(table + LOW, Math.min(low ?? 0, mapping.start), true);
  view.setUint32(table + HIGH, Math.max(high ?? 0, mapping.end), true);
  view.setUint32(table + COUNT, count + 1, true);
  return true;
}

function all(host: ElfHost, table: number): FileMapping[] {
  return Array.from({ length: host.view.getUint32(table + COUNT, true) }, (_, index) => read(host, table, index));
}

/** Writes the table anew, which leaves out the paths nothing has any more. */
function write(host: ElfHost, table: number, mappings: readonly FileMapping[]): void {
  host.view.setUint32(table + COUNT, 0, true);
  host.view.setUint32(table + USED, 0, true);
  for (const mapping of mappings) append(host, table, mapping);
}

/** Does `work` with the table while no other thread does; nothing while there is none. */
function locked(host: ElfHost, work: (table: number) => void): void {
  const table = host.space.fileTable;
  if (table === 0) return;
  const { words } = host.machine;
  const lock = (table + LOCK) / 4;
  while (Atomics.compareExchange(words, lock, 0, 1) !== 0) Atomics.wait(words, lock, 1, 10);
  try {
    work(table);
  } finally {
    Atomics.store(words, lock, 0);
    Atomics.notify(words, lock, 1);
  }
}

/** Every mapping of a file, by address. */
export function filesOf(host: ElfHost): readonly FileMapping[] {
  let found: FileMapping[] = [];
  locked(host, (table) => {
    found = all(host, table);
  });
  return found.sort((a, b) => a.start - b.start);
}

/** The program has `file` mapped from now on. */
export function noteFile(host: ElfHost, mapping: FileMapping): void {
  if (host.space.fileTable === 0) {
    const pages = host.space.map(TABLE);
    // With no room for the table the mapping has no name, and that is all.
    if (pages === undefined) {
      host.space.noteFilesLost();
      return;
    }
    if (host.space.adoptFileTable(pages) !== pages) host.space.unmap(pages, TABLE);
  }
  locked(host, (table) => {
    if (append(host, table, mapping)) return;
    write(host, table, all(host, table));
    if (!append(host, table, mapping)) host.space.noteFilesLost();
  });
}

/** Puts what `replace` returns, or nothing, in the place of the parts of mappings in a range; whether there were any. */
function change(
  host: ElfHost,
  addr: number,
  length: number,
  replace: (part: FileMapping) => FileMapping | undefined
): boolean {
  let found = false;
  const table = host.space.fileTable;
  if (table === 0 || length <= 0 || inWindow(addr)) return found;
  const end = pageUp(addr + length);
  const { view } = host;
  locked(host, (table) => {
    const count = view.getUint32(table + COUNT, true);
    // Most of what a program unmaps is no file's.
    if (count === 0 || end <= view.getUint32(table + LOW, true) || addr >= view.getUint32(table + HIGH, true)) return;
    const meets = (_: unknown, index: number): boolean => {
      const at = table + FIRST + index * ENTRY;
      return view.getUint32(at, true) < end && view.getUint32(at + 4, true) > addr;
    };
    const met = Array.from({ length: count }, (_, index) => index).filter(meets);
    if (met.length === 0) return;
    found = true;
    const pieces = met.flatMap((index) => {
      const mapping = read(host, table, index);
      const [from, to] = [Math.max(addr, mapping.start), Math.min(end, mapping.end)];
      const cut = (start: number, stop: number): FileMapping => ({
        ...mapping,
        start,
        end: stop,
        offset: mapping.offset + start - mapping.start
      });
      const middle = replace(cut(from, to));
      return [
        ...(mapping.start < from ? [cut(mapping.start, from)] : []),
        ...(middle === undefined ? [] : [middle]),
        ...(to < mapping.end ? [cut(to, mapping.end)] : [])
      ];
    });
    // The last mappings go into the places of those that were met.
    let left = count;
    for (const index of met.reverse()) {
      left -= 1;
      const last = table + FIRST + left * ENTRY;
      host.bytes.copyWithin(table + FIRST + index * ENTRY, last, last + ENTRY);
    }
    view.setUint32(table + COUNT, left, true);
    if (left === 0) view.setUint32(table + USED, 0, true);
    const lost = pieces.filter((piece) => !append(host, table, piece));
    if (lost.length === 0) return;
    const wanted = [...all(host, table), ...lost];
    write(host, table, wanted);
    if (all(host, table).length < wanted.length) host.space.noteFilesLost();
  });
  return found;
}

/** What is mapped in a range, if anything, is no file's any more. */
export function forgetFiles(host: ElfHost, addr: number, length: number): void {
  const had = change(host, addr, length, () => undefined);
  if ((had || host.space.filesLost || host.space.records || host.space.packets) && length > 0)
    host.sys.nuriteo_mapped(-1, addr, pageUp(length), 0, MAPPED.nothing, 0);
}

/** What the kernel is told of a mapping of a file: whether the program writes to the file through it. */
export const MAPPED = { nothing: 0, private: 1, readOnly: 2, writable: 3, runs: 256 } as const;

/**
 * Tells the kernel that the file `fd`, or the one mapped at `behind`, is mapped from `offset` at
 * `addr`. Returns how many bytes of the mapping the file has, a negative errno, or undefined for
 * what is no regular file, which the kernel does not follow.
 */
export function tellMapped(
  host: ElfHost,
  fd: number,
  offset: number,
  addr: number,
  length: number,
  kind: number,
  behind = 0
): number | undefined {
  try {
    return host.sys.nuriteo_mapped(fd, addr, pageUp(length), offset, kind, behind);
  } catch (error) {
    if (!(error instanceof SyscallError) || error.constructor !== SyscallError) throw error;
    return error.errno === ERRNO.ENODEV ? undefined : -error.errno;
  }
}

/** The program may write to a range from now on, or a tracer did, whatever its protection. */
export function changedFiles(host: ElfHost, addr: number, length: number): void {
  change(host, addr - (addr % PAGE), length + (addr % PAGE), (part) => ({ ...part, changed: true }));
}
