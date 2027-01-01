/**
 * userfaultfd: a thread of the program is told of the faults of the others in the ranges it
 * asked for, and puts the pages there.
 *
 * A page that is missing, or protected against writing, is one the program has no right to
 * (elf/rights.ts), so an access finds that out by the look it takes anyway and nothing is asked
 * of any other. The fault brings the thread here, and the kernel tells the file and has it wait
 * (`nuriteo_userfault_wait`). The requests that put a page in place are made by a thread of the
 * same process, whose memory this runner has: for the memory of another process the kernel
 * answers `ESRCH`.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import { dirty } from "./fork.ts";
import { filesOf } from "./files.ts";
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./page.ts";
import { GUARD, KIND, PROT, RIGHT } from "./rights.ts";
import { inWindow, WINDOW } from "./window.ts";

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
/** And those for a range: `_WAKE`, `_COPY`, `_ZEROPAGE`, `_MOVE` and `_POISON`, and `_WRITEPROTECT` for one registered for that. */
const RANGE_IOCTLS = (1n << 2n) | (1n << 3n) | (1n << 4n) | (1n << 5n) | (1n << 8n);
const PROTECT_IOCTL = 1n << 6n;
/** What `nuriteo_userfault` does. */
const OP = { api: 0, register: 1, unregister: 2, check: 3, wake: 4 } as const;
/** `UFFDIO_REGISTER_MODE_*`. */
const MODE = { missing: 1, protect: 2 } as const;
/** `UFFD_PAGEFAULT_FLAG_*`. */
const FLAG = { write: 1, protected: 2 } as const;
/** What `nuriteo_userfault_wait` says of an access: that nothing watches the page, or that it fails. */
const WAIT = { unwatched: 1, fails: 2 } as const;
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

/**
 * The program, or with `inside` a system call, reached for `addr` in a way that the kind of its
 * page allows and a guard may not. Returns whether the access is to be made again.
 */
export function awaitPage(host: ElfHost, addr: number, right: number, inside: boolean): boolean {
  const writes = right === RIGHT.write;
  const page = Math.floor(addr / PAGE);
  const { rights } = host.machine;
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
    const guarded = writes && (guards & GUARD.protected) !== 0;
    // The page was put there just now, unless it is not for the page that the access failed.
    if ((guards & GUARD.absent) === 0 && !guarded) return inside || !host.misaligned(addr);
    const flags = (writes ? FLAG.write : 0) | (guarded && (guards & GUARD.absent) === 0 ? FLAG.protected : 0);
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
      return true;
    }
    if (answer === WAIT.fails) return false;
    if (answer === WAIT.unwatched) {
      host.space.guard(page * PAGE, PAGE, GUARD.absent | GUARD.protected | GUARD.watched, false);
      return true;
    }
    if (!inside) return true;
  }
}

/** The memory from `addr` on, `length` bytes of it, is no longer what was registered. */
export function forgetWatched(host: ElfHost, addr: number, length: number): void {
  if (length > 0 && host.space.watches) ask(host, -1, OP.unregister, addr, pageUp(length), 0);
}

/** `MADV_DONTNEED`: the pages of a range that is registered are missing again. */
export function dropWatched(host: ElfHost, addr: number, length: number): void {
  const { rights } = host.machine;
  if (!rights.guarded) return;
  for (const [from, to, guards] of rights.guardRuns(addr / PAGE, pageUp(addr + length) / PAGE)) {
    const [at, bytes] = [from * PAGE, (to - from) * PAGE];
    const gone = guards & (GUARD.poisoned | GUARD.protected);
    if (gone !== 0) host.space.guard(at, bytes, gone, false);
    if ((guards & GUARD.watched) !== 0) host.space.guard(at, bytes, GUARD.absent, true);
  }
}

/** Whether `[start, start + length)` is pages, as the requests want them. */
function isRange(host: ElfHost, start: number, length: number): boolean {
  const whole = start % PAGE === 0 && length % PAGE === 0 && length > 0;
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

/** The mapped parts of a range, when all that is mapped there is the process's own memory and no file's. */
function ownParts(host: ElfHost, start: number, end: number): (readonly [number, number])[] | undefined {
  const parts = host.space.mapped
    .map(([from, to]) => [Math.max(from, start), Math.min(to, end)] as const)
    .filter(([from, to]) => from < to);
  const files = filesOf(host).some((file) => file.start < end && file.end > start);
  const shared = parts.some(([from, to]) =>
    host.space.kinds(from, to).some(([, , kind]) => (kind & KIND.shared) !== 0)
  );
  return parts.length === 0 || files || shared ? undefined : parts;
}

function register(host: ElfHost, fd: number, fields: DataView): number {
  const [start, length] = pairAt(fields, 0);
  const mode = fields.getBigUint64(16, true);
  if (mode === 0n || mode > BigInt(MODE.missing | MODE.protect) || !isRange(host, start, length)) return -ERRNO.EINVAL;
  const parts = ownParts(host, start, start + length);
  if (parts === undefined) return -ERRNO.EINVAL;
  const modes = Number(mode);
  const done = ask(host, fd, OP.register, start, length, modes);
  if (done < 0) return done;
  host.space.noteWatches();
  const [missing, protects] = [(modes & MODE.missing) !== 0, (modes & MODE.protect) !== 0];
  const { space } = host;
  space.guard(start, length, GUARD.watched, missing);
  space.guard(start, length, GUARD.absent | (protects ? 0 : GUARD.protected), false);
  // A page that holds only zeros is as one that was never touched: which it is is not known.
  if (missing) for (const [from, to] of parts) for (const [low, high] of zeros(host, from, to)) missed(host, low, high);
  fields.setBigUint64(24, RANGE_IOCTLS | (protects ? PROTECT_IOCTL : 0n), true);
  return 0;
}

/** The pages from `start` to `end` are missing, but those that are locked, which are there. */
function missed(host: ElfHost, start: number, end: number): void {
  host.space.guard(start, end - start, GUARD.absent, true);
  for (const [from, to] of host.space.lockedWithin(start, end - start)) {
    host.space.guard(from, to - from, GUARD.absent, false);
  }
}

/** The runs of pages from `start` to `end` that hold only zeros. */
function* zeros(host: ElfHost, start: number, end: number): Generator<readonly [number, number]> {
  const { bytes } = host;
  let at = start;
  // Past the memory there is, address space is only reserved.
  for (const [from, to] of dirty(bytes, start, Math.max(start, Math.min(end, bytes.byteLength)))) {
    if (from > at) yield [at, from];
    at = to;
  }
  if (at < end) yield [at, end];
}

function unregister(host: ElfHost, fd: number, fields: DataView): number {
  const [start, length] = pairAt(fields, 0);
  if (!isRange(host, start, length) || ownParts(host, start, start + length) === undefined) return -ERRNO.EINVAL;
  // The guards stay until an access finds that nothing watches the page: as when the file is closed.
  return ask(host, fd, OP.unregister, start, length, 0);
}

/** Lets the threads go on that wait for the pages. */
function wake(host: ElfHost, fd: number, start: number, length: number): number {
  return ask(host, fd, OP.wake, start, length, host.space.notePagesPut());
}

/** Whether there is a page at `at`, as far as that can be told. */
function isThere(host: ElfHost, at: number): boolean {
  const guards = host.machine.rights.guards(at / PAGE);
  if ((guards & GUARD.absent) !== 0) return false;
  if ((guards & (GUARD.watched | GUARD.poisoned | GUARD.moving)) !== 0) return true;
  return [...dirty(host.bytes, at, at + PAGE)].length > 0;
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
  const registered = ask(host, fd, OP.check, start, length, 0);
  if (registered < 0) {
    told(registered);
    return registered;
  }
  let [done, error] = [0, 0];
  // A page that was kept for later gets memory.
  if (!host.space.access(start, length)) error = -ERRNO.ENOMEM;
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
    const { rights } = host.machine;
    const page = at / PAGE;
    if (guards !== 0) rights.guard(page, page + 1, guards, true);
    rights.guard(page, page + 1, GUARD.absent, false);
    return 0;
  });
}

const DONTWAKE = 1n;
const COPY_PROTECTED = 2n;

function copy(host: ElfHost, fd: number, fields: DataView): number {
  const [to, from] = pairAt(fields, 0);
  const length = Number(fields.getBigUint64(16, true));
  const mode = fields.getBigUint64(24, true);
  if (!isRange(host, to, length) || !Number.isSafeInteger(from + length)) return -ERRNO.EINVAL;
  if ((mode & ~(DONTWAKE | COPY_PROTECTED)) !== 0n) return -ERRNO.EINVAL;
  const protects = (mode & COPY_PROTECTED) !== 0n;
  if (protects && ask(host, fd, OP.check, to, length, MODE.protect) === -ERRNO.ENOENT) return -ERRNO.EINVAL;
  const told = (bytes: number): void => fields.setBigInt64(32, BigInt(bytes), true);
  return place(host, fd, [to, length], (mode & DONTWAKE) !== 0n, told, (at) => {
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

/** Has every other thread come out of what it was in the middle of: an access that had its look is made by then. */
function settle(host: ElfHost): void {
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
  const registered = ask(host, fd, OP.check, start, length, MODE.protect);
  if (registered < 0) return registered;
  const protects = mode === PROTECT;
  host.space.guard(start, length, GUARD.protected, protects);
  if (protects) settle(host);
  return protects || mode === QUIETLY ? 0 : wake(host, fd, start, length);
}

function wakeRange(host: ElfHost, fd: number, fields: DataView): number {
  const range = pairAt(fields, 0);
  return isRange(host, ...range) ? wake(host, fd, ...range) : -ERRNO.EINVAL;
}

const REQUESTS: ReadonlyMap<number, (host: ElfHost, fd: number, fields: DataView) => number> = new Map([
  [UFFDIO.API, api],
  [UFFDIO.REGISTER, register],
  [UFFDIO.UNREGISTER, unregister],
  [UFFDIO.WAKE, wakeRange],
  [UFFDIO.COPY, copy],
  [UFFDIO.ZEROPAGE, zeropage],
  [UFFDIO.MOVE, move],
  [UFFDIO.WRITEPROTECT, writeprotect],
  // For pages of a file that are in memory and not in the program's, which none is registered for.
  [UFFDIO.CONTINUE, () => -ERRNO.EINVAL],
  [UFFDIO.POISON, poison]
]);

/** `ioctl` of a userfaultfd. Another file answers `ENOTTY`, and one that `UFFDIO_API` was not asked of `EINVAL`. */
export function userfaultRequest(host: ElfHost, fd: number, request: number, at: number): number {
  const known = request === UFFDIO.API ? 0 : ask(host, fd, OP.check, 0, 0, 0);
  if (known < 0) return known;
  const call = REQUESTS.get(request);
  const size = (request >>> 16) & 0x3fff;
  // Those that answer in place are `_IOWR`.
  const right = request >>> 30 === 3 ? RIGHT.write : RIGHT.read;
  return call === undefined ? -ERRNO.ENOTTY : call(host, fd, host.fields(at, size, right));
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

/** Whether a page of `kind` is one the program may do that with, were it not for a guard. */
export function wouldAllow(kind: number, right: number): boolean {
  if (right === RIGHT.write) return (kind & PROT.write) !== 0;
  return right === RIGHT.exec ? (kind & PROT.exec) !== 0 : (kind & (PROT.read | PROT.write)) !== 0;
}
