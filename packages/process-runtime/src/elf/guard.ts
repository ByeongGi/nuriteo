/**
 * Pages a program may not read: those it mapped or made `PROT_NONE`.
 *
 * The emulator's memory has no page protection, and looking a page up at every access would
 * slow every program for what few use. One use cannot be done without: a runtime that stops
 * its threads by taking a page away, which each of them reads now and then with a load that
 * discards its result (HotSpot's safepoint poll). So the set is kept, and the emulator looks
 * at it for exactly those loads (`Memory::probe` of crates/rv64-emu). A load that keeps its
 * result, and every store, still goes through. A system call given such a page answers `EFAULT`.
 *
 * The set is a bit for each page of the address space, in pages of the process's own memory
 * that it does not see as its own; a forked child gets a copy with the rest of the memory.
 */
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./space.ts";
import { inWindow } from "./window.ts";

/**
 * The set, made when a page is first taken away; undefined when there is no room for it.
 * `mmap` makes it before it places a mapping with no access, so that the set is below a large
 * reservation and not in the way of the next one.
 */
export function prepareGuard(host: ElfHost): number | undefined {
  const { space, machine } = host;
  if (space.guard !== 0) return space.guard;
  const bytes = pageUp(Math.ceil(machine.limit / PAGE / 8));
  const set = space.map(bytes);
  if (set === undefined) return undefined;
  if (space.adoptGuard(set) !== set) space.unmap(set, bytes);
  else {
    machine.guard(set);
    // What is translated from now on looks at the set where the interpreter would.
    space.invalidateCode();
  }
  return space.guard;
}

/**
 * The `length` bytes at `addr` may be read from now on, or with `taken` may not. Pages of the
 * memory processes share are not looked at.
 */
export function guard(host: ElfHost, addr: number, length: number, taken: boolean): void {
  if (length <= 0 || inWindow(addr)) return;
  const set = taken ? prepareGuard(host) : host.space.guard;
  if (set === undefined || set === 0) return;
  const { bytes } = host;
  const first = Math.floor(addr / PAGE);
  const end = Math.min(Math.ceil((addr + length) / PAGE), Math.floor(host.machine.limit / PAGE));
  for (let page = first; page < end;) {
    // Whole bytes of the set at once where the range covers them: a reservation is many pages.
    if (page % 8 === 0 && end - page >= 8) {
      const until = set + ((end - (end % 8)) >>> 3);
      bytes.fill(taken ? 0xff : 0, set + (page >>> 3), until);
      page = end - (end % 8);
      continue;
    }
    if (taken) Atomics.or(bytes, set + (page >>> 3), 1 << (page & 7));
    else Atomics.and(bytes, set + (page >>> 3), ~(1 << (page & 7)) & 0xff);
    page += 1;
  }
}

/** The first page of the `length` bytes at `addr` that the program may not read, if there is one. */
export function guarded(host: ElfHost, addr: number, length: number): number | undefined {
  const set = host.space.guard;
  if (set === 0 || length <= 0) return undefined;
  const { bytes } = host;
  for (let page = Math.floor(addr / PAGE), last = Math.floor((addr + length - 1) / PAGE); page <= last; page += 1) {
    if (((bytes[set + (page >>> 3)] ?? 0) & (1 << (page & 7))) !== 0) return page;
  }
  return undefined;
}
