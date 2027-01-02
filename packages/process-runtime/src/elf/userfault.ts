/**
 * userfaultfd: a thread of the program is told of the faults of the others in the ranges it
 * asked for, and puts the pages there.
 *
 * A page that is missing, or protected against writing, is one the program has no right to
 * (elf/rights.ts), so an access finds that out by the look it takes anyway and nothing is asked
 * of any other. The fault brings the thread here, and the kernel tells the file and has it wait
 * (`nuriteo_userfault_wait`). The requests that put a page in place are done here when they are
 * for the memory of this process, and by a thread of the other when they are for its: the kernel
 * hands them over (`nuriteo_userfault_ask`), and a thread that waits for a page does them too.
 *
 * Of memory that processes share a page is there when it holds something, whoever wrote it, and
 * each process has guards of its own. Whether a page of zeros was ever touched is not known.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import { dirty } from "./fork.ts";
import { filesOf } from "./files.ts";
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./page.ts";
import { fileBehind, refreshPage } from "./shared.ts";
import { GUARD, KIND, PROT, RIGHT } from "./rights.ts";
import type { Rights } from "./rights.ts";
import { inWindow, WINDOW, WINDOW_SIZE } from "./window.ts";
import { input, output } from "../../../protocol/src/kernel-channel/frame.ts";

/** The `ioctl` requests of a userfaultfd, whose numbers say the size of what they are given. */
const UFFDIO = {
  API: 0xc018aa3f,
  REGISTER: 0xc020aa00,
  UNREGISTER: 0x8010aa01,
  WAKE: 0x8010aa02,
  COPY: 0xc028aa03,
  ZEROPAGE: 0xc020aa04,
  MOVE: 0xc028aa05,
  WRITEPROTECT: 0xc018aa06,
  CONTINUE: 0xc020aa07,
  POISON: 0xc020aa08
} as const;
export const USERFAULT_IOCTLS = new Map<number, string>(
  Object.entries(UFFDIO).map(([name, request]) => [request, `UFFDIO_${name}`])
);
const UFFD_API = 0xaan;
/** The requests a userfaultfd takes, as bits: `UFFDIO_API`, `_REGISTER` and `_UNREGISTER`. */
const API_IOCTLS = (1n << 0x3fn) | (1n << 0n) | (1n << 1n);
/** And those for a range: `_WAKE`, `_COPY`, `_ZEROPAGE`, `_MOVE` and `_POISON`, and `_WRITEPROTECT` and `_CONTINUE` for one registered for that. */
const RANGE_IOCTLS = (1n << 2n) | (1n << 3n) | (1n << 4n) | (1n << 5n) | (1n << 8n);
const PROTECT_IOCTL = 1n << 6n;
const CONTINUE_IOCTL = 1n << 7n;
/** What `nuriteo_userfault` does. */
const OP = {
  api: 0,
  register: 1,
  unregister: 2,
  check: 3,
  wake: 4,
  settled: 5,
  remap: 6,
  remove: 7,
  async: 8,
  forks: 9,
  pagemap: 10
} as const;
/** In place of a descriptor: every userfaultfd of the process, and the one whose request is done for another. */
const [EVERY, SERVED] = [-1, -2];
/** Of `OP.check`, beside the modes: pages are to be put there. */
const CHANGES = 256;
/** `UFFD_FEATURE_WP_ASYNC`. */
const WP_ASYNC = 1 << 15;
/** `UFFDIO_REGISTER_MODE_*`. */
const MODE = { missing: 1, protect: 2, minor: 4 } as const;
/** `UFFD_PAGEFAULT_FLAG_*`. */
const FLAG = { write: 1, protected: 2, minor: 4 } as const;
/**
 * What `nuriteo_userfault_wait` says of an access: that nothing watches the page, that it fails,
 * or that the page may be used, or written, as it is.
 */
const WAIT = { unwatched: 1, fails: 2, present: 3, writable: 4 } as const;
/** Nothing below is mapped. */
const LEAST_ADDRESS = PAGE;

/** A call to the kernel for the file `fd`, or a negative errno. */
function ask(host: ElfHost, fd: number, op: number, start: number, length: number, arg: number | bigint): number {
  try {
    return host.process.raw.invoke(NR.nuriteo_userfault, [fd, op, start, length, arg], ({ value }) => value);
  } catch (error) {
    if (error instanceof SyscallError && error.constructor === SyscallError) return -error.errno;
    throw error;
  }
}

/** The rights of the page at `addr`, and its number there. */
function tableOf(host: ElfHost, addr: number): readonly [rights: Rights, page: number] {
  const { rights, windowRights } = host.machine;
  return inWindow(addr) ? [windowRights, Math.floor((addr - WINDOW) / PAGE)] : [rights, Math.floor(addr / PAGE)];
}

function guardsAt(host: ElfHost, addr: number): number {
  const [rights, page] = tableOf(host, addr);
  return rights.guards(page);
}

function setGuard(host: ElfHost, addr: number, length: number, guard: number, on: boolean): void {
  (inWindow(addr) ? host.window : host.space).guard(addr, length, guard, on);
}

/** Whether the page at `addr` is of memory that processes share. */
function isShared(host: ElfHost, addr: number): boolean {
  if (inWindow(addr)) return true;
  const [rights, page] = tableOf(host, addr);
  return (rights.kind(page) & KIND.shared) !== 0;
}

/** Whether the page at `at` holds anything but zeros. */
function holds(host: ElfHost, at: number): boolean {
  const [low] = zeros(host, at, at + PAGE);
  return low === undefined;
}

/**
 * The program, or with `inside` a system call, reached for `addr` in a way that the kind of its
 * page allows and a guard may not. Returns whether the access is to be made again.
 */
export function awaitPage(host: ElfHost, addr: number, right: number, inside: boolean): boolean {
  const writes = right === RIGHT.write;
  const at = addr - (addr % PAGE);
  const [rights, page] = tableOf(host, addr);
  for (;;) {
    // Before the look: a page that is put there after it is one the kernel hears of after this.
    const seen = host.space.pagesPut;
    const guards = rights.guards(page);
    if ((guards & GUARD.moving) !== 0) {
      // Whoever moves it waits for the other threads to call the kernel, and so this one does.
      host.process.raw.invoke(NR.sched_yield, [], () => undefined);
      continue;
    }
    if ((guards & GUARD.poisoned) !== 0) return false;
    if (writes && (guards & GUARD.lent) !== 0) {
      host.borrowed?.keep(at);
      setGuard(host, at, PAGE, GUARD.lent, false);
      if ((guards & (GUARD.absent | GUARD.protected)) === 0) return inside || !host.misaligned(addr);
      continue;
    }
    const guarded = writes && (guards & GUARD.protected) !== 0;
    // The page was put there just now, unless it is not for the page that the access failed.
    if ((guards & GUARD.absent) === 0 && !guarded) return inside || !host.misaligned(addr);
    if ((guards & GUARD.absent) !== 0 && isShared(host, at)) refreshPage(host, at);
    const how = (guards & GUARD.absent) === 0 ? FLAG.protected : isShared(host, at) && holds(host, at) ? FLAG.minor : 0;
    const flags = (writes ? FLAG.write : 0) | how;
    let answer: number;
    try {
      answer = host.process.raw.invoke(
        NR.nuriteo_userfault_wait,
        [addr, flags, seen, inside ? 1 : 0],
        ({ value }) => value
      );
    } catch (error) {
      if (!(error instanceof SyscallError) || error.constructor !== SyscallError) throw error;
      // A signal came first: its handler runs, and then the access is made again. One that comes
      // while a call is being made waits for the end of the call, and the call for the page.
      if (!inside) return true;
      // Only who is to put a page there from another process comes before that.
      host.tracing.serve();
      continue;
    }
    if (answer === WAIT.fails) return false;
    if (answer === WAIT.unwatched) {
      setGuard(host, at, PAGE, GUARD.absent | GUARD.protected | GUARD.watched, false);
      return true;
    }
    if (answer === WAIT.present) setGuard(host, at, PAGE, GUARD.absent, false);
    if (answer === WAIT.writable) setGuard(host, at, PAGE, GUARD.protected, false);
    if (!inside) return true;
  }
}

/** Waits until what the thread did to its memory was read of, where a userfaultfd tells of it: `told` is what the kernel said of it. */
function settled(host: ElfHost, told: number): void {
  if (told <= 0) return;
  // It is called away from that only to do what another process asks of the memory.
  while (ask(host, EVERY, OP.settled, 0, 0, 0) < 0) host.tracing.serve();
}

/** The memory from `addr` on, `length` bytes of it, is no longer what was registered. */
export function forgetWatched(host: ElfHost, addr: number, length: number): void {
  if (length > 0 && host.space.watches) settled(host, ask(host, EVERY, OP.unregister, addr, pageUp(length), 0));
}

/** What `[addr, addr + length)` holds is about to go, the memory stays. */
export function losesWatched(host: ElfHost, addr: number, length: number): void {
  if (length > 0 && host.space.watches) settled(host, ask(host, EVERY, OP.remove, addr, pageUp(length), 0));
}

/**
 * `mremap` put `length` bytes at `old` to `at`, where they are `grown` bytes long: where a
 * userfaultfd follows that, it watches them there.
 */
export function moveWatched(host: ElfHost, old: number, length: number, at: number, grown: number): void {
  if (!host.space.watches) return;
  const told = ask(host, EVERY, OP.remap, old, length, at / PAGE + (grown / PAGE) * 2 ** 32);
  if (told <= 0) return;
  const [rights, first] = tableOf(host, old);
  let last = 0;
  for (const [from, to, guards] of rights.guardRuns(first, first + Math.min(length, grown) / PAGE)) {
    last = guards & ~(GUARD.moving | GUARD.sealed);
    if (last !== 0 && at !== old) setGuard(host, at + (from - first) * PAGE, (to - from) * PAGE, last, true);
  }
  // What it grew by is missing where missing pages are watched.
  if (grown > length && (last & GUARD.watched) !== 0) {
    setGuard(host, at + length, grown - length, GUARD.watched | GUARD.absent, true);
  }
  settled(host, told);
}

/** Whether a child's memory is to be registered as this is. */
export const followsForks = (host: ElfHost): boolean => host.space.watches && ask(host, EVERY, OP.forks, 0, 0, 0) > 0;

/** The child was made: who follows it is to know before the program goes on. */
export const forkWatched = (host: ElfHost): void => settled(host, 1);

/** `MADV_DONTNEED`: the pages of a range that is registered are missing again. */
export function dropWatched(host: ElfHost, addr: number, length: number): void {
  const [rights, first] = tableOf(host, addr);
  if (!rights.guarded) return;
  const base = addr - (addr % PAGE) - first * PAGE;
  for (const [from, to, guards] of rights.guardRuns(first, first + pageUp(length + (addr % PAGE)) / PAGE)) {
    const [at, bytes] = [base + from * PAGE, (to - from) * PAGE];
    const gone = guards & (GUARD.poisoned | GUARD.protected);
    if (gone !== 0) setGuard(host, at, bytes, gone, false);
    if ((guards & GUARD.watched) !== 0) setGuard(host, at, bytes, GUARD.absent, true);
  }
}

/** Whether `[start, start + length)` is pages, as the requests want them. */
function isRange(host: ElfHost, start: number, length: number): boolean {
  const whole = start % PAGE === 0 && length % PAGE === 0 && length > 0;
  if (inWindow(start)) return whole && start + length <= WINDOW + WINDOW_SIZE;
  return whole && start >= LEAST_ADDRESS && start + length <= host.machine.limit;
}

/** Two 64-bit numbers, which address nothing when they are too large to be exact. */
function pairAt(fields: DataView, at: number): readonly [number, number] {
  return [Number(fields.getBigUint64(at, true)), Number(fields.getBigUint64(at + 8, true))];
}

function api(host: ElfHost, fd: number, fields: DataView): number {
  const asked = fields.getBigUint64(8, true);
  // Every bit is more than there is.
  const features = fields.getBigUint64(0, true) === UFFD_API && asked < 1n << 53n ? Number(asked) : -1;
  const has = ask(host, fd, OP.api, 0, 0, features);
  if (has === -ERRNO.EINVAL) for (const at of [0, 8, 16]) fields.setBigUint64(at, 0n, true);
  if (has < 0) return has;
  fields.setBigUint64(8, BigInt(has), true);
  fields.setBigUint64(16, API_IOCTLS, true);
  return 0;
}

/** What is mapped of a range. */
function mappedParts(host: ElfHost, start: number, end: number): (readonly [number, number])[] {
  if (inWindow(start)) {
    const pages = [(start - WINDOW) / PAGE, (end - WINDOW) / PAGE] as const;
    return host.machine.windowRights
      .runs(...pages)
      .filter(([, , kind]) => (kind & KIND.held) !== 0)
      .map(([from, to]) => [WINDOW + from * PAGE, WINDOW + to * PAGE] as const);
  }
  return host.space.mapped
    .map(([from, to]) => [Math.max(from, start), Math.min(to, end)] as const)
    .filter(([from, to]) => from < to);
}

const TMPFS = 0x0102_1994;
const PATH_MAX = 4096;

/** Whether what is mapped at `addr` is a file that is in memory only. */
function isOfMemory(host: ElfHost, addr: number): boolean {
  try {
    const path = host.sys.nuriteo_map_path(addr, PATH_MAX);
    return new TextDecoder().decode(path).startsWith("/memfd:") || Number(host.sys.statfs(path).f_type) === TMPFS;
  } catch (error) {
    if (error instanceof SyscallError && error.constructor === SyscallError) return false;
    throw error;
  }
}

/** What may be registered of a range: with `shared` memory that processes share and no other, or as a whole what is no file's. */
type Parts = { readonly parts: (readonly [number, number])[]; readonly shared: boolean };

/** The mapped parts of a range, when all that is mapped there is memory a userfaultfd can watch. */
function watchable(host: ElfHost, start: number, end: number): Parts | undefined {
  const parts = mappedParts(host, start, end);
  if (parts.length === 0) return undefined;
  const every = (from: number, to: number, holds: (at: number) => boolean): boolean => {
    for (let at = from; at < to; at += PAGE) if (!holds(at)) return false;
    return true;
  };
  if (inWindow(start)) {
    let end = 0;
    const fits = (at: number): boolean => {
      if (at < end) return true;
      const behind = fileBehind(host, at);
      if (behind === undefined) return true;
      ({ end } = behind);
      return behind.segment >= 0 || isOfMemory(host, at);
    };
    return parts.every(([from, to]) => every(from, to, fits)) ? { parts, shared: true } : undefined;
  }
  const files = filesOf(host).filter((file) => file.start < end && file.end > start);
  if (files.some((file) => !file.shared || !isOfMemory(host, Math.max(file.start, start)))) return undefined;
  const kinds = parts.flatMap(([from, to]) => host.space.kinds(from, to));
  const sharing = kinds.filter(([, , kind]) => (kind & KIND.shared) !== 0).length;
  return { parts, shared: sharing === kinds.length };
}

/** The mapped parts of a range, when all that is mapped there is the process's own memory and no file's. */
function ownParts(host: ElfHost, start: number, end: number): (readonly [number, number])[] | undefined {
  if (inWindow(start)) return undefined;
  const found = watchable(host, start, end);
  const files = filesOf(host).some((file) => file.start < end && file.end > start);
  const shares = found?.parts.some(([from, to]) =>
    host.space.kinds(from, to).some(([, , kind]) => (kind & KIND.shared) !== 0)
  );
  return files || shares === true ? undefined : found?.parts;
}

function register(host: ElfHost, fd: number, fields: DataView): number {
  const [start, length] = pairAt(fields, 0);
  const mode = fields.getBigUint64(16, true);
  if (mode === 0n || mode > BigInt(MODE.missing | MODE.protect | MODE.minor)) return -ERRNO.EINVAL;
  if (!isRange(host, start, length)) return -ERRNO.EINVAL;
  const modes = Number(mode);
  const has = (one: number): boolean => (modes & one) !== 0;
  const found = watchable(host, start, start + length);
  // Writes nobody is told of may be found out in any memory (`UFFD_FEATURE_WP_ASYNC`).
  const any = modes === MODE.protect && mappedParts(host, start, start + length).length > 0;
  if (found === undefined ? !any : has(MODE.minor) && !found.shared) return -ERRNO.EINVAL;
  const done = ask(host, fd, OP.register, start, length, modes);
  if (done < 0) return done;
  if (found === undefined && (done & WP_ASYNC) === 0) {
    ask(host, fd, OP.unregister, start, length, 0);
    return -ERRNO.EINVAL;
  }
  host.space.noteWatches();
  const [missing, protects, minor] = [has(MODE.missing), has(MODE.protect), has(MODE.minor)];
  setGuard(host, start, length, GUARD.watched, missing || minor);
  setGuard(host, start, length, GUARD.absent | (protects ? 0 : GUARD.protected), false);
  // A page that holds only zeros is as one that was never touched: which it is is not known.
  for (const [from, to] of found?.parts ?? []) {
    if (minor) missed(host, from, to);
    else if (missing) for (const [low, high] of zeros(host, from, to)) missed(host, low, high);
  }
  const ioctls = RANGE_IOCTLS | (protects ? PROTECT_IOCTL : 0n) | (minor ? CONTINUE_IOCTL : 0n);
  fields.setBigUint64(24, ioctls, true);
  return 0;
}

/** The pages from `start` to `end` are missing, but those that are locked, which are there. */
function missed(host: ElfHost, start: number, end: number): void {
  setGuard(host, start, end - start, GUARD.absent, true);
  for (const [from, to] of host.space.lockedWithin(start, end - start)) {
    setGuard(host, from, to - from, GUARD.absent, false);
  }
}

/** The runs of pages from `start` to `end` that hold only zeros. */
function* zeros(host: ElfHost, start: number, end: number): Generator<readonly [number, number]> {
  const [bytes, base] = inWindow(start) ? [host.window.bytes, WINDOW] : [host.bytes, 0];
  let at = start;
  // Past the memory there is, address space is only reserved.
  const last = Math.max(start, Math.min(end, base + bytes.byteLength));
  for (const [from, to] of dirty(bytes, start - base, last - base)) {
    if (base + from > at) yield [at, base + from];
    at = base + to;
  }
  if (at < end) yield [at, end];
}

function unregister(host: ElfHost, fd: number, fields: DataView): number {
  const [start, length] = pairAt(fields, 0);
  if (!isRange(host, start, length) || mappedParts(host, start, start + length).length === 0) return -ERRNO.EINVAL;
  // The guards stay until an access finds that nothing watches the page: as when the file is closed.
  return ask(host, fd, OP.unregister, start, length, 0);
}

/** Lets the threads go on that wait for the pages. */
function wake(host: ElfHost, fd: number, start: number, length: number): number {
  return ask(host, fd, OP.wake, start, length, host.space.notePagesPut());
}

/** Whether there is a page at `at`, as far as that can be told. */
function isThere(host: ElfHost, at: number): boolean {
  const guards = guardsAt(host, at);
  if ((guards & GUARD.absent) !== 0) return isShared(host, at) && holds(host, at);
  if ((guards & (GUARD.watched | GUARD.poisoned | GUARD.moving)) !== 0) return true;
  return holds(host, at);
}

/** One page put in place: a negative errno when it cannot be. */
type Put = (at: number) => number;

/**
 * Puts pages at `[start, start + length)` one by one with `put`, and writes how many bytes that
 * were, or the error, to `told`. A page that is there already ends it.
 */
function place(
  host: ElfHost,
  fd: number,
  [start, length]: readonly [number, number],
  quietly: boolean,
  told: (bytes: number) => void,
  put: Put
): number {
  const registered = ask(host, fd, OP.check, start, length, CHANGES);
  if (registered < 0) {
    told(registered);
    return registered;
  }
  let [done, error] = [0, 0];
  // A page that was kept for later gets memory.
  if (!inWindow(start) && !host.space.access(start, length)) error = -ERRNO.ENOMEM;
  while (error === 0 && done < length) {
    error = put(start + done);
    if (error === 0) done += PAGE;
  }
  told(done > 0 ? done : error);
  if (done === 0) return error;
  if (!quietly) wake(host, fd, start, done);
  return done === length ? 0 : -ERRNO.EAGAIN;
}

/** Makes the page at `at` one that is there, which `fill` writes, unless there is one. */
function fillPage(host: ElfHost, at: number, guards: number, fill: (page: Uint8Array) => void): number {
  return host.space.exclusive(() => {
    if (isThere(host, at)) return -ERRNO.EEXIST;
    fill(host.held(at, PAGE));
    const [rights, page] = tableOf(host, at);
    if (guards !== 0) rights.guard(page, page + 1, guards, true);
    rights.guard(page, page + 1, GUARD.absent, false);
    return 0;
  });
}

const DONTWAKE = 1n;
const COPY_PROTECTED = 2n;

/** `UFFDIO_COPY`, of `given` when that is the page to put there, which another process sent. */
function copy(host: ElfHost, fd: number, fields: DataView, given?: Uint8Array): number {
  const [to, from] = pairAt(fields, 0);
  const length = Number(fields.getBigUint64(16, true));
  const mode = fields.getBigUint64(24, true);
  if (!isRange(host, to, length) || !Number.isSafeInteger(from + length)) return -ERRNO.EINVAL;
  if ((mode & ~(DONTWAKE | COPY_PROTECTED)) !== 0n) return -ERRNO.EINVAL;
  const protects = (mode & COPY_PROTECTED) !== 0n;
  if (protects && ask(host, fd, OP.check, to, length, MODE.protect) === -ERRNO.ENOENT) return -ERRNO.EINVAL;
  const told = (bytes: number): void => fields.setBigInt64(32, BigInt(bytes), true);
  return place(host, fd, [to, length], (mode & DONTWAKE) !== 0n, told, (at) => {
    if (given !== undefined) return fillPage(host, at, protects ? GUARD.protected : 0, (page) => page.set(given));
    const source = from + at - to;
    if (!host.allows(source, PAGE, RIGHT.read)) return -ERRNO.EFAULT;
    // The source may be a page that waits for this lock to be let go: it is read before.
    const bytes = host.held(source, PAGE).slice();
    return fillPage(host, at, protects ? GUARD.protected : 0, (page) => page.set(bytes));
  });
}

function zeropage(host: ElfHost, fd: number, fields: DataView): number {
  const range = pairAt(fields, 0);
  const mode = fields.getBigUint64(16, true);
  if (!isRange(host, ...range) || (mode & ~DONTWAKE) !== 0n) return -ERRNO.EINVAL;
  const told = (bytes: number): void => fields.setBigInt64(24, BigInt(bytes), true);
  return place(host, fd, range, mode !== 0n, told, (at) => fillPage(host, at, 0, (page) => page.fill(0)));
}

function poison(host: ElfHost, fd: number, fields: DataView): number {
  const range = pairAt(fields, 0);
  const mode = fields.getBigUint64(16, true);
  if (!isRange(host, ...range) || (mode & ~DONTWAKE) !== 0n) return -ERRNO.EINVAL;
  const told = (bytes: number): void => fields.setBigInt64(24, BigInt(bytes), true);
  return place(host, fd, range, mode !== 0n, told, (at) => fillPage(host, at, GUARD.poisoned, () => undefined));
}

const CONTINUE_PROTECTED = 2n;

/** `UFFDIO_CONTINUE`: the program may use the pages other processes put there. */
function resume(host: ElfHost, fd: number, fields: DataView): number {
  const range = pairAt(fields, 0);
  const mode = fields.getBigUint64(16, true);
  if (!isRange(host, ...range) || (mode & ~(DONTWAKE | CONTINUE_PROTECTED)) !== 0n) return -ERRNO.EINVAL;
  const told = (bytes: number): void => fields.setBigInt64(24, BigInt(bytes), true);
  const protects = (mode & CONTINUE_PROTECTED) !== 0n;
  return place(host, fd, range, (mode & DONTWAKE) !== 0n, told, (at) => {
    if (!isShared(host, at)) return -ERRNO.EINVAL;
    if ((guardsAt(host, at) & GUARD.absent) !== 0) refreshPage(host, at);
    if (!holds(host, at)) return -ERRNO.EFAULT;
    return host.space.exclusive(() => {
      if ((guardsAt(host, at) & GUARD.absent) === 0) return -ERRNO.EEXIST;
      const [rights, page] = tableOf(host, at);
      if (protects) rights.guard(page, page + 1, GUARD.protected, true);
      rights.guard(page, page + 1, GUARD.absent, false);
      return 0;
    });
  });
}

/** Has every other thread come out of what it was in the middle of: an access that had its look is made by then. */
export function settle(host: ElfHost): void {
  if (host.space.threads(0) > 0) host.process.raw.invoke(NR.nuriteo_barrier, [], () => undefined);
}

function move(host: ElfHost, fd: number, fields: DataView): number {
  const [to, from] = pairAt(fields, 0);
  const length = Number(fields.getBigUint64(16, true));
  const mode = fields.getBigUint64(24, true);
  const ALLOW_SRC_HOLES = 2n;
  if (!isRange(host, to, length) || !isRange(host, from, length)) return -ERRNO.EINVAL;
  if ((mode & ~(DONTWAKE | ALLOW_SRC_HOLES)) !== 0n) return -ERRNO.EINVAL;
  if (!host.space.has(from, length) || ownParts(host, from, from + length) === undefined) return -ERRNO.EINVAL;
  // Nor is it put where processes share the memory.
  if (ownParts(host, to, to + length) === undefined && host.mapped(to, PAGE)) return -ERRNO.EINVAL;
  const told = (bytes: number): void => fields.setBigInt64(32, BigInt(bytes), true);
  const { space } = host;
  return place(host, fd, [to, length], (mode & DONTWAKE) !== 0n, told, (at) => {
    const source = from + at - to;
    if ((host.machine.rights.guards(source / PAGE) & GUARD.absent) !== 0) {
      return (mode & ALLOW_SRC_HOLES) === 0n ? -ERRNO.ENOENT : 0;
    }
    space.guard(source, PAGE, GUARD.moving, true);
    try {
      settle(host);
      const error = fillPage(host, at, 0, (page) => page.set(host.held(source, PAGE)));
      if (error !== 0) return error;
      host.held(source, PAGE).fill(0);
      dropWatched(host, source, PAGE);
      return 0;
    } finally {
      space.guard(source, PAGE, GUARD.moving, false);
    }
  });
}

function writeprotect(host: ElfHost, fd: number, fields: DataView): number {
  const [start, length] = pairAt(fields, 0);
  const mode = fields.getBigUint64(16, true);
  const [PROTECT, QUIETLY] = [1n, 2n];
  // Who protects wakes nobody, so there is nothing to ask for.
  if (!isRange(host, start, length) || mode > QUIETLY) return -ERRNO.EINVAL;
  const registered = ask(host, fd, OP.check, start, length, MODE.protect | CHANGES);
  if (registered < 0) return registered;
  const protects = mode === PROTECT;
  setGuard(host, start, length, GUARD.protected, protects);
  if (protects) settle(host);
  return protects || mode === QUIETLY ? 0 : wake(host, fd, start, length);
}

function wakeRange(host: ElfHost, fd: number, fields: DataView): number {
  const range = pairAt(fields, 0);
  return isRange(host, ...range) ? wake(host, fd, ...range) : -ERRNO.EINVAL;
}

type Request = (host: ElfHost, fd: number, fields: DataView, page?: Uint8Array) => number;

const REQUESTS: ReadonlyMap<number, Request> = new Map<number, Request>([
  [UFFDIO.API, api],
  [UFFDIO.REGISTER, register],
  [UFFDIO.UNREGISTER, unregister],
  [UFFDIO.WAKE, wakeRange],
  [UFFDIO.COPY, copy],
  [UFFDIO.ZEROPAGE, zeropage],
  [UFFDIO.MOVE, move],
  [UFFDIO.WRITEPROTECT, writeprotect],
  [UFFDIO.CONTINUE, resume],
  [UFFDIO.POISON, poison]
]);

/** What a request is given, of which its number says how long it is. */
const sizeOf = (request: number): number => (request >>> 16) & 0x3fff;
/** The reply to a request another process makes: the result, and then the fields as they are after it. */
const ANSWER = { fields: 8, size: 48 } as const;

/** Does `request` for another process, which sent `data`: its fields, and the page to copy after them. */
export function serveUserfault(host: ElfHost, request: number, data: Uint8Array): Uint8Array {
  const answer = new Uint8Array(ANSWER.size);
  const size = sizeOf(request);
  answer.set(data.subarray(0, size), ANSWER.fields);
  const fields = new DataView(answer.buffer, ANSWER.fields, size);
  const page = data.byteLength > size ? data.slice(size) : undefined;
  let result = -ERRNO.EINVAL;
  try {
    result = REQUESTS.get(request)?.(host, SERVED, fields, page) ?? result;
  } catch (error) {
    const errno = (error as { errno?: unknown }).errno;
    if (typeof errno !== "number") throw error;
    result = -errno;
  }
  new DataView(answer.buffer).setBigInt64(0, BigInt(result), true);
  return answer;
}

/** Has the process whose memory `fd` is for do `request`, and writes to `fields` what it wrote. */
function askOwner(host: ElfHost, fd: number, request: number, fields: DataView, page = new Uint8Array(0)): number {
  const size = sizeOf(request);
  const held = new Uint8Array(fields.buffer, fields.byteOffset, size);
  const data = new Uint8Array(size + page.byteLength);
  data.set(held);
  data.set(page, size);
  const answer = host.process.raw.invoke(
    NR.nuriteo_userfault_ask,
    [fd, request, input(data), data.byteLength, output(ANSWER.size)],
    ({ outputs }) => outputs[0]?.slice()
  );
  if (answer === undefined) return -ERRNO.ESRCH;
  held.set(answer.subarray(ANSWER.fields, ANSWER.fields + size));
  return Number(new DataView(answer.buffer).getBigInt64(0, true));
}

/** `UFFDIO_COPY` to the memory of another process: a page at a time, each with what it is to hold. */
function copyAway(host: ElfHost, fd: number, fields: DataView): number {
  const [to, from] = pairAt(fields, 0);
  const length = Number(fields.getBigUint64(16, true));
  const mode = fields.getBigUint64(24, true);
  if (!isRange(host, to, length) || !Number.isSafeInteger(from + length)) return -ERRNO.EINVAL;
  let [done, error] = [0, 0];
  while (error === 0 && done < length) {
    if (host.reach(from + done, PAGE, RIGHT.read) < PAGE) {
      error = -ERRNO.EFAULT;
      break;
    }
    const one = new DataView(new ArrayBuffer(sizeOf(UFFDIO.COPY)));
    for (const [at, value] of [BigInt(to + done), 0n, BigInt(PAGE), mode, 0n].entries()) {
      one.setBigUint64(at * 8, value, true);
    }
    error = askOwner(host, fd, UFFDIO.COPY, one, host.held(from + done, PAGE).slice());
    if (error === 0) done += PAGE;
  }
  // Refused before anything was to be put there, it says nothing of bytes.
  if (error !== -ERRNO.EINVAL || done > 0) fields.setBigInt64(32, BigInt(done > 0 ? done : error), true);
  if (done === 0) return error;
  return done === length ? 0 : -ERRNO.EAGAIN;
}

/** `ioctl` of a userfaultfd. Another file answers `ENOTTY`, and one that `UFFDIO_API` was not asked of `EINVAL`. */
export function userfaultRequest(host: ElfHost, fd: number, request: number, at: number): number {
  const known = request === UFFDIO.API ? 0 : ask(host, fd, OP.check, 0, 0, 0);
  if (known < 0 && known !== -ERRNO.ESRCH) return known;
  const call = REQUESTS.get(request);
  const size = sizeOf(request);
  // Those that answer in place are `_IOWR`.
  const right = request >>> 30 === 3 ? RIGHT.write : RIGHT.read;
  if (call === undefined) return -ERRNO.ENOTTY;
  const fields = host.fields(at, size, right);
  if (known === 0) return call(host, fd, fields);
  return request === UFFDIO.COPY ? copyAway(host, fd, fields) : askOwner(host, fd, request, fields);
}

const [LOAD_RESERVED, ATOMIC] = [2, 0x2f];

/** What the instruction at the program counter, which faulted at `addr`, was to do there (`RIGHT`). */
export function rightOfFault(host: ElfHost, addr: number): number {
  const { pc } = host.machine;
  if (!runs(host, pc, 2) || (addr >= pc && addr < pc + 4 && !runs(host, addr, 1))) return RIGHT.exec;
  return isStore(host, pc) ? RIGHT.write : RIGHT.read;
}

/** Whether the program may run the `length` bytes at `addr` as they are now. */
function runs(host: ElfHost, addr: number, length: number): boolean {
  const { rights, windowRights } = host.machine;
  const [table, at] = inWindow(addr) ? [windowRights, addr - WINDOW] : [rights, addr];
  return table.lacking(at, length, RIGHT.exec) === undefined;
}

function isStore(host: ElfHost, pc: number): boolean {
  const low = new DataView(host.held(pc, 2).slice().buffer).getUint16(0, true);
  // Of the compressed ones: `c.fsd`, `c.sw`, `c.sd` and the same by the stack pointer.
  if ((low & 3) !== 3) return (low & 1) === 0 && low >>> 13 >= 5;
  if (!runs(host, pc, 4)) return false;
  const insn = new DataView(host.held(pc, 4).slice().buffer).getUint32(0, true);
  const opcode = insn & 0x7f;
  return opcode === 0x23 || opcode === 0x27 || (opcode === ATOMIC && insn >>> 27 !== LOAD_RESERVED);
}

/** Whether all of `[addr, addr + length)` is registered so that writes to what is protected are found out later. */
export const findsWrites = (host: ElfHost, addr: number, length: number): boolean =>
  host.space.watches && ask(host, EVERY, OP.async, addr, length, 0) > 0;

/** 0 when `fd` is the process's own `/proc/<pid>/pagemap`, or a negative errno. */
export const isOwnPagemap = (host: ElfHost, fd: number): number => ask(host, fd, OP.pagemap, 0, 0, 0);

/** Whether a page of `kind` is one the program may do that with, were it not for a guard. */
export function wouldAllow(kind: number, right: number): boolean {
  if (right === RIGHT.write) return (kind & PROT.write) !== 0;
  return right === RIGHT.exec ? (kind & PROT.exec) !== 0 : (kind & (PROT.read | PROT.write)) !== 0;
}
