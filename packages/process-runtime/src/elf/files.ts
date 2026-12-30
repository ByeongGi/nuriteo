/**
 * Which files the program's memory was read from: what `/proc/<pid>/maps` names, and what a core
 * dump leaves out because a debugger finds it in the file (elf/core.ts). Nothing the program does
 * depends on it. A mapping is a copy of its file here, so this is noted when one is made and
 * followed when it is unmapped, mapped over, protected or changed.
 *
 * The table is in pages of the guest's memory that the program was not told of, so every thread
 * has it and a forked child gets its own.
 */
import type { Sys } from "../../../protocol/src/sys/index.ts";
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./space.ts";
import { inWindow } from "./window.ts";

const { at: AT } = SYSCALL_FLAGS;
const PATH_MAX = 4096;
const PROT_WRITE = 2;

/** A file as a mapping of it shows it. */
export type Named = { readonly path: string; readonly dev: bigint; readonly ino: bigint };

export type FileMapping = Named & {
  readonly start: number;
  readonly end: number;
  /** Where in the file `start` is. */
  readonly offset: number;
  readonly prot: number;
  /** `MAP_SHARED`. */
  readonly shared: boolean;
  /** The program or a tracer may have changed it: it is no longer what the file holds. */
  readonly changed: boolean;
};

/** Bytes of the table: a lock, the count, the lowest and highest address, the entries, and then the paths. */
const TABLE = 16 * PAGE;
const LOCK = 0;
const COUNT = 4;
const LOW = 8;
const HIGH = 12;
const FIRST = 16;
const ENTRY = 48;
/** More than any program here maps; one past them has no name. */
const ENTRIES = 768;
const PATHS = FIRST + ENTRIES * ENTRY;
const SHARED = 1;
const CHANGED = 2;

/** What `fd` is open on, or undefined when the kernel does not say. */
export function named(sys: Sys, fd: number): Named | undefined {
  try {
    const { st_dev: dev, st_ino: ino } = sys.fstat(fd);
    const path = new TextDecoder().decode(sys.readlinkat(AT.AT_FDCWD, `/proc/self/fd/${fd}`, PATH_MAX));
    return { path, dev, ino };
  } catch (error) {
    if (error instanceof SyscallError && error.constructor === SyscallError) return undefined;
    throw error;
  }
}

function read(host: ElfHost, table: number): FileMapping[] {
  const { view, bytes } = host;
  const decoder = new TextDecoder();
  return Array.from({ length: view.getUint32(table + COUNT, true) }, (_, index) => {
    const at = table + FIRST + index * ENTRY;
    const path = table + PATHS + view.getUint32(at + 32, true);
    const flags = view.getUint32(at + 44, true);
    return {
      start: view.getUint32(at, true),
      end: view.getUint32(at + 4, true),
      offset: view.getFloat64(at + 8, true),
      dev: view.getBigUint64(at + 16, true),
      ino: view.getBigUint64(at + 24, true),
      path: decoder.decode(bytes.slice(path, path + view.getUint32(at + 36, true))),
      prot: view.getUint32(at + 40, true),
      shared: (flags & SHARED) !== 0,
      changed: (flags & CHANGED) !== 0
    };
  });
}

function write(host: ElfHost, table: number, mappings: readonly FileMapping[]): void {
  const { view, bytes } = host;
  const encoder = new TextEncoder();
  const paths = new Map<string, readonly [number, number]>();
  let [used, count, low, high] = [0, 0, 0xffff_ffff, 0];
  for (const mapping of mappings) {
    let path = paths.get(mapping.path);
    if (path === undefined) {
      const text = encoder.encode(mapping.path);
      if (PATHS + used + text.byteLength > TABLE) continue;
      bytes.set(text, table + PATHS + used);
      path = [used, text.byteLength];
      paths.set(mapping.path, path);
      used += text.byteLength;
    }
    if (count === ENTRIES) break;
    const at = table + FIRST + count * ENTRY;
    view.setUint32(at, mapping.start, true);
    view.setUint32(at + 4, mapping.end, true);
    view.setFloat64(at + 8, mapping.offset, true);
    view.setBigUint64(at + 16, mapping.dev, true);
    view.setBigUint64(at + 24, mapping.ino, true);
    view.setUint32(at + 32, path[0], true);
    view.setUint32(at + 36, path[1], true);
    view.setUint32(at + 40, mapping.prot, true);
    view.setUint32(at + 44, (mapping.shared ? SHARED : 0) | (mapping.changed ? CHANGED : 0), true);
    count += 1;
    [low, high] = [Math.min(low, mapping.start), Math.max(high, mapping.end)];
  }
  view.setUint32(table + COUNT, count, true);
  view.setUint32(table + LOW, low, true);
  view.setUint32(table + HIGH, high, true);
}

/** Replaces the mappings by what `work` makes of them; nothing while there is no table. */
function update(host: ElfHost, work: (mappings: FileMapping[]) => readonly FileMapping[]): void {
  const table = host.space.fileTable;
  if (table === 0) return;
  const { words } = host.machine;
  const lock = (table + LOCK) / 4;
  while (Atomics.compareExchange(words, lock, 0, 1) !== 0) Atomics.wait(words, lock, 1, 10);
  try {
    write(host, table, work(read(host, table)));
  } finally {
    Atomics.store(words, lock, 0);
    Atomics.notify(words, lock, 1);
  }
}

/** Every mapping of a file, by address. */
export function filesOf(host: ElfHost): readonly FileMapping[] {
  let found: readonly FileMapping[] = [];
  update(host, (mappings) => {
    found = mappings.toSorted((a, b) => a.start - b.start);
    return mappings;
  });
  return found;
}

/** The program has `file` mapped from now on. */
export function noteFile(host: ElfHost, mapping: FileMapping): void {
  if (host.space.fileTable === 0) {
    const pages = host.space.map(TABLE);
    // With no room for the table the mapping has no name, and that is all.
    if (pages === undefined) return;
    if (host.space.adoptFileTable(pages) !== pages) host.space.unmap(pages, TABLE);
  }
  update(host, (mappings) => [...mappings, mapping]);
}

/** Puts what `change` returns, or nothing, in the place of the parts of mappings in a range. */
function change(
  host: ElfHost,
  addr: number,
  length: number,
  replace: (part: FileMapping) => FileMapping | undefined
): void {
  const table = host.space.fileTable;
  if (table === 0 || length <= 0 || inWindow(addr)) return;
  const end = pageUp(addr + length);
  const { view } = host;
  // Most of what a program unmaps is no file's.
  if (end <= view.getUint32(table + LOW, true) || addr >= view.getUint32(table + HIGH, true)) return;
  update(host, (mappings) =>
    mappings.flatMap((mapping) => {
      const [from, to] = [Math.max(addr, mapping.start), Math.min(end, mapping.end)];
      if (from >= to) return [mapping];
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
    })
  );
}

/** What is mapped in a range is no file's any more. */
export function forgetFiles(host: ElfHost, addr: number, length: number): void {
  change(host, addr, length, () => undefined);
}

/** `mprotect` of a range. */
export function protectFiles(host: ElfHost, addr: number, length: number, prot: number): void {
  change(host, addr, length, (part) => ({ ...part, prot, changed: part.changed || (prot & PROT_WRITE) !== 0 }));
}

/** A tracer wrote to a range, whatever its protection. */
export function changedFiles(host: ElfHost, addr: number, length: number): void {
  change(host, addr - (addr % PAGE), length + (addr % PAGE), (part) => ({ ...part, changed: true }));
}
