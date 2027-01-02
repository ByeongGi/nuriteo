/**
 * The runner's half of `ptrace`: at each point where Linux could stop a thread the runner of a
 * traced one calls the kernel with the thread's registers, and the call returns when the thread
 * may go on (task/ptrace.rs). The memory of the program is here and not in the kernel, so what a
 * tracer, or `process_vm_readv`, asks of it comes as the answer of that call.
 */
import type { CallResult } from "../../../protocol/src/kernel-channel/client-slot.ts";
import { input, output } from "../../../protocol/src/kernel-channel/frame.ts";
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import { writeCore } from "./core.ts";
import { changedFiles } from "./files.ts";
import { Fault, mapsOf, openMaps, pagesOf } from "./host.ts";
import type { ElfHost } from "./host.ts";
import { CPU_STATE, type Machine, VECTOR_STATE } from "./machine.ts";
import { RIGHT } from "./rights.ts";
import { PAGE } from "./space.ts";
import { serveUserfault } from "./userfault.ts";
import { inWindow } from "./window.ts";

const { open: O } = SYSCALL_FLAGS;

/** Where the thread is, as `nuriteo_trace` takes it. */
export const POINT = { check: 0, entry: 1, exit: 2, exiting: 3, clone: 4, forked: 9 } as const;
const SERVED = 5;
const DUMPED = 6;
/** The thread is in the middle of a call, where it does no more than what is asked for the memory; and its answer. */
const INSIDE = { start: 7, served: 8 } as const;

/** What the kernel answers: the low two bits, and the flags above them; `allowed` has a read or a write go by what the program may do itself. */
const NEXT = {
  mask: 3,
  read: 1,
  write: 2,
  maps: 3,
  registers: 4,
  untraced: 8,
  dump: 16,
  allowed: 32,
  userfault: 64
} as const;
/** The reply: an address and a length, and then registers or the bytes to write. */
const REPLY = { size: 4176, length: 8, data: 16 } as const;
/** Those of every thread, whether it may use and has used the vector registers, and these. */
const REGISTERS = CPU_STATE.size + 8 + VECTOR_STATE.size;

/**
 * What a call that was cut short returns for the thread to stop or to run a handler, as inside
 * Linux: the call is made again, unless a handler ran. After one, `sys` is made again when the
 * handler has `SA_RESTART`, `intr` always, and the other two are `EINTR`.
 */
export const RESTART = { sys: 512, intr: 513, noHandler: 514, block: 516 } as const;
const RESTARTS: ReadonlySet<number> = new Set(Object.values(RESTART));

/** Whether `error` says that the call is to be made again. */
export function restarts(error: unknown): error is SyscallError {
  return error instanceof SyscallError && RESTARTS.has(error.errno);
}

/** Ends a wait of the runner's own as the kernel ends one of its. */
export function cutShort(nr: number, how: number): never {
  throw new SyscallError(nr, how);
}

function registersOf(machine: Machine): Uint8Array {
  const bytes = new Uint8Array(REGISTERS);
  bytes.set(machine.state);
  bytes[CPU_STATE.size] = machine.vectors;
  bytes.set(machine.vectorState, CPU_STATE.size + 8);
  return bytes;
}

function setRegisters(machine: Machine, bytes: Uint8Array): void {
  machine.state.set(bytes.subarray(0, CPU_STATE.size));
  machine.vectorState.set(bytes.subarray(CPU_STATE.size + 8, REGISTERS));
}

export class Tracing {
  readonly #host: ElfHost;
  /** Whether the kernel is to be told of each point. */
  active = false;

  constructor(host: ElfHost) {
    this.#host = host;
  }

  /** The thread is at `point`; returns when it may go on, with the registers its tracer left. */
  at(point: number, value = 0): void {
    const host = this.#host;
    const { machine } = host;
    let answer = this.#tell(point, value, registersOf(machine));
    for (;;) {
      answer = this.#served(answer, SERVED);
      const { next, data } = answer;
      if (next === NEXT.dump) {
        // The process ends when it is written, and the call does not return.
        answer = this.#tell(DUMPED, writeCore(this.#host) ? 1 : 0, new Uint8Array(0));
      } else {
        if ((next & NEXT.registers) !== 0) setRegisters(machine, data);
        if ((next & NEXT.untraced) !== 0) this.active = false;
        return;
      }
    }
  }

  /** Does what is asked for the memory of the program while the thread waits in the middle of a call. */
  serve(): void {
    this.#served(this.#tell(INSIDE.start, 0, new Uint8Array(0)), INSIDE.served);
  }

  /** Does what `answer` asks for the memory, answering by `op`, and returns the first that asks for none. */
  #served(answer: Answer, op: number): Answer {
    const host = this.#host;
    for (;;) {
      const { next, addr, length, data } = answer;
      if ((next & NEXT.userfault) !== 0) {
        const bytes = serveUserfault(host, addr, data.subarray(0, length));
        answer = this.#tell(op, bytes.byteLength, bytes);
      } else if ((next & NEXT.mask) === NEXT.read) {
        const bytes = this.peek(addr, (next & NEXT.allowed) === 0 ? length : host.reach(addr, length, RIGHT.read));
        answer = this.#tell(op, bytes.byteLength, bytes);
      } else if ((next & NEXT.mask) === NEXT.write) {
        const most = (next & NEXT.allowed) === 0 ? length : host.reach(addr, length, RIGHT.write);
        answer = this.#tell(op, this.poke(addr, data.subarray(0, most)), new Uint8Array(0));
      } else if ((next & NEXT.mask) === NEXT.maps) {
        const lines = mapsOf(host, addr === 1);
        answer = this.#tell(op, lines.byteLength, lines);
      } else return answer;
    }
  }

  #tell(op: number, value: number, state: Uint8Array): Answer {
    const args = [op, value, input(state), state.byteLength, output(REPLY.size)];
    return this.#host.process.raw.invoke(NR.nuriteo_trace, args, (result: CallResult): Answer => {
      const reply = result.outputs[0];
      if (result.value === 0 || reply === undefined) return GO;
      const head = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
      return {
        next: result.value,
        addr: Number(head.getBigUint64(0, true)),
        length: Number(head.getBigUint64(REPLY.length, true)),
        data: reply.slice(REPLY.data)
      };
    });
  }

  /** The bytes at `addr`, up to the first page that is not mapped: having no access does not keep a tracer off. */
  peek(addr: number, length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    const done = this.#pages(addr, length, (at, size) => bytes.set(this.#host.held(at, size), at - addr));
    return bytes.subarray(0, done);
  }

  /**
   * Writes at `addr`, up to the first page that is not mapped, and returns how many bytes: also
   * where the program may not, as a tracer that plants a breakpoint must. Code that was
   * translated from the pages is translated again, by every thread.
   */
  poke(addr: number, data: Uint8Array): number {
    const host = this.#host;
    changedFiles(host, addr, data.byteLength);
    return this.#pages(addr, data.byteLength, (at, size) => {
      host.held(at, size).set(data.subarray(at - addr, at - addr + size));
      // After the bytes are there: a thread that looks between the two translates them once more.
      if (at < host.machine.size) host.space.changing(at, at + size);
    });
  }

  /** Runs `work` on the part of each page of a range that is mapped; how many bytes those are. */
  #pages(addr: number, length: number, work: (at: number, size: number) => void): number {
    let done = 0;
    while (done < length) {
      const at = addr + done;
      const size = Math.min(PAGE - (at % PAGE), length - done);
      if (!Number.isSafeInteger(at) || !this.#host.mapped(at, size)) break;
      // Reserved, and past the memory there is so far.
      if (!inWindow(at) && at + size > this.#host.machine.size) break;
      work(at, size);
      done += size;
    }
    return done;
  }
}

type Answer = { readonly next: number; readonly addr: number; readonly length: number; readonly data: Uint8Array };

const GO: Answer = { next: 0, addr: 0, length: 0, data: new Uint8Array(0) };

const REQUEST = {
  traceme: 0,
  peektext: 1,
  peekdata: 2,
  geteventmsg: 0x4201,
  getsiginfo: 0x4202,
  setsiginfo: 0x4203,
  getregset: 0x4204,
  setregset: 0x4205,
  getSyscallInfo: 0x420e
} as const;
const SIGINFO = 128;
const IOVEC = 16;
/** Room for what a request gives back, the largest being a register set. */
const RESULT = 1024;

/** `ptrace`: what the fourth argument points to becomes bytes, and what comes back is written there. */
export function ptrace(host: ElfHost): number {
  const [request, pid] = [host.long(0), host.int(1)];
  const ask = (addr: number | bigint, data: Uint8Array): Uint8Array =>
    host.take(NR.ptrace, [request, pid, addr, input(data), data.byteLength, output(RESULT)]);
  const word = new Uint8Array(8);
  new DataView(word.buffer).setBigUint64(0, BigInt.asUintN(64, host.machine.x(REG_DATA)), true);
  switch (request) {
    case REQUEST.traceme:
      ask(0, word);
      host.tracing.active = true;
      return 0;
    case REQUEST.peektext:
    case REQUEST.peekdata:
    case REQUEST.geteventmsg:
    case REQUEST.getsiginfo:
      host.put(host.ptr(3), ask(host.wide(2), word));
      return 0;
    case REQUEST.setsiginfo:
      ask(host.wide(2), host.span(host.ptr(3), SIGINFO));
      return 0;
    case REQUEST.getregset:
    case REQUEST.setregset: {
      const vector = host.fields(host.ptr(3), IOVEC);
      const at = host.address(vector.getBigUint64(0, true));
      const length = Number(vector.getBigUint64(8, true));
      if (request === REQUEST.setregset) {
        ask(host.wide(2), host.span(at, Math.min(length, RESULT)).slice());
        return 0;
      }
      const set = ask(host.wide(2), word);
      // In whole registers: gdb asks for sizes that are not to learn how wide the registers are.
      if (length % 8 !== 0) return -ERRNO.EINVAL;
      const given = Math.min(length, set.byteLength);
      host.put(at, set.subarray(0, given));
      host.fields(host.ptr(3), IOVEC, RIGHT.write).setBigUint64(8, BigInt(given), true);
      return 0;
    }
    case REQUEST.getSyscallInfo: {
      const info = ask(host.wide(2), word);
      host.put(host.ptr(3), info.subarray(0, Math.min(host.count(2), info.byteLength)));
      return info.byteLength;
    }
    default:
      ask(host.wide(2), word);
      return 0;
  }
}

/** The register of the fourth argument. */
const REG_DATA = 13;

/**
 * What the kernel answers to a call that is about the caller's own memory through its
 * `/proc/<pid>/mem` or `maps` (syscall/ptrace.rs): the memory is here.
 */
export const OWN_MEMORY = 524;
/** The same for an open of `smaps`. */
export const OWN_DETAILS = 525;
/** And for a read of `pagemap`. */
export const OWN_PAGES = 526;

const SEEK = { set: 0, current: 1 } as const;
const POSITIONED: ReadonlySet<number> = new Set([
  NR.pread64,
  NR.pwrite64,
  NR.preadv,
  NR.pwritev,
  NR.preadv2,
  NR.pwritev2
]);
const WRITES: ReadonlySet<number> = new Set([NR.write, NR.writev, NR.pwrite64, NR.pwritev, NR.pwritev2]);
const PLAIN: ReadonlySet<number> = new Set([NR.read, NR.write, NR.pread64, NR.pwrite64]);

/**
 * Does such a call, which the kernel answered with `what`: opens `maps` or `smaps`, reads
 * `pagemap`, or moves bytes between a buffer and the place in memory the file is at.
 */
export function ownMemory(host: ElfHost, nr: number, what: number): number {
  const detailed = what === OWN_DETAILS;
  if (nr === NR.openat) return openMaps(host, (host.int(2) & O.O_CLOEXEC) !== 0, detailed);
  if (nr === NR.openat2)
    return openMaps(host, (host.fields(host.ptr(2), 8).getInt32(0, true) & O.O_CLOEXEC) !== 0, detailed);
  const writes = WRITES.has(nr);
  // A copy between descriptors, which has no use here.
  if (!writes && !PLAIN.has(nr) && !POSITIONED.has(nr) && nr !== NR.readv) return -ERRNO.EIO;
  const fd = host.int(0);
  const wanted = PLAIN.has(nr)
    ? [{ addr: host.ptr(1), length: host.count(2) }]
    : pieces(host, host.ptr(1), host.count(2), true);
  const given = POSITIONED.has(nr) ? host.long(3) : -1;
  const from = given < 0 ? host.invoke(NR.lseek, [fd, 0, SEEK.current]) : given;
  let done = 0;
  for (const { addr, length } of wanted) {
    const span = host.span(addr, length, writes ? RIGHT.read : RIGHT.write);
    const peek = what === OWN_PAGES ? pagesOf(host, from + done, length) : undefined;
    const bytes = writes ? undefined : (peek ?? host.tracing.peek(from + done, length));
    if (bytes !== undefined) span.set(bytes);
    const moved = bytes?.byteLength ?? host.tracing.poke(from + done, span.slice());
    done += moved;
    if (moved < length) break;
  }
  // `pagemap` has an end, where memory has none that is read.
  if (done === 0) return what === OWN_PAGES || wanted.every(({ length }) => length === 0) ? 0 : -ERRNO.EIO;
  if (given < 0) host.invoke(NR.lseek, [fd, from + done, SEEK.set]);
  return done;
}

const VECTORS = 1024;
/** The most bytes one call of the kernel's moves. */
const MOVES = { read: 1 << 16, write: 1 << 12 } as const;

type Piece = { readonly addr: number; readonly length: number };

function pieces(host: ElfHost, at: number, count: number, own: boolean): Piece[] {
  const vectors = host.fields(at, count * IOVEC);
  return Array.from({ length: count }, (_, index) => {
    const base = vectors.getBigUint64(index * IOVEC, true);
    // Neither address is looked at until it is used, but that one's own is of a program.
    if (own && base >> 47n !== 0n) throw new SyscallError(NR.process_vm_readv, ERRNO.EFAULT);
    const addr = Number(base);
    const length = Number(vectors.getBigInt64(index * IOVEC + 8, true));
    if (length < 0) throw new SyscallError(NR.process_vm_readv, ERRNO.EINVAL);
    return { addr, length };
  });
}

/** Whether `pid` is a thread of the caller's process `self`, whose memory is its own. */
function isThread(host: ElfHost, self: number, pid: number): boolean {
  if (pid <= 0) return false;
  try {
    return host.invoke(NR.tgkill, [self, pid, 0]) === 0;
  } catch (error) {
    if (error instanceof SyscallError && error.constructor === SyscallError) return false;
    throw error;
  }
}

/** `process_vm_readv` and `process_vm_writev`: the two lists of spans as calls of one span each. */
export function processVm(host: ElfHost, writes: boolean): number {
  const [pid, count, theirCount] = [host.int(0), host.count(2), host.count(4)];
  if (host.long(5) !== 0 || count > VECTORS) return -ERRNO.EINVAL;
  const mine = pieces(host, host.ptr(1), count, true);
  // With nothing to move the rest is not looked at, and the process is looked for last.
  if (mine.every(({ length }) => length === 0)) return 0;
  if (theirCount > VECTORS) return -ERRNO.EINVAL;
  const theirs = pieces(host, host.ptr(3), theirCount, false);
  if (theirs.every(({ length }) => length === 0)) return 0;
  const self = host.invoke(NR.getpid, []);
  const own = pid === host.tid || pid === self || isThread(host, self, pid);
  const move = (at: number, addr: number, length: number): number => {
    if (own) {
      if (writes) host.put(addr, host.span(at, length).slice());
      else host.put(at, host.span(addr, length).slice());
      return length;
    }
    if (writes) return host.invoke(NR.process_vm_writev, [pid, addr, input(host.span(at, length)), length]);
    host.span(at, length, RIGHT.write);
    const out = { addr: at, length, written: "ret", unit: 1 } as const;
    return host.invoke(NR.process_vm_readv, [pid, addr, output(length), length], [out]);
  };
  // Whether there is such a process is told before what is wrong with the caller's memory.
  if (!own) host.invoke(NR.process_vm_readv, [pid, 0, output(0), 0]);
  let done = 0;
  let [local, used] = [0, 0];
  for (const { addr, length } of theirs) {
    for (let from = 0; from < length;) {
      const piece = mine[local];
      if (piece === undefined) return done;
      if (used === piece.length) {
        [local, used] = [local + 1, 0];
        continue;
      }
      const size = Math.min(length - from, piece.length - used, writes ? MOVES.write : MOVES.read);
      let moved: number;
      try {
        moved = move(piece.addr + used, addr + from, size);
      } catch (error) {
        // What was moved is moved.
        const fails = error instanceof Fault || (error instanceof SyscallError && error.constructor === SyscallError);
        if (done > 0 && fails) return done;
        throw error;
      }
      if (moved < 0) return done > 0 ? done : moved;
      done += moved;
      from += moved;
      used += moved;
      if (moved < size) return done;
    }
  }
  return done;
}
