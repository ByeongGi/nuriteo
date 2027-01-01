/**
 * How a forked child gets its parent's program: the parent's runner writes the registers, the
 * layout of the address space and every page that is not all zeros to a pipe, and the child's
 * runner, started by `nuriteo_fork` with the pipe's descriptors as its token, reads them into
 * a fresh machine. Both ends are closed before the guest runs again.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { output } from "../../../protocol/src/kernel-channel/frame.ts";
import { ERRNO, SYSCALL_FLAGS, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../../protocol/src/sys/index.ts";
import type { ElfHost } from "./host.ts";
import { CPU_STATE } from "./machine.ts";
import { PAGE } from "./space.ts";

const { open: O, signal: SIG } = SYSCALL_FLAGS;

const MAGIC = 0x4b52_4f46;
/** The numbers of the header, eight bytes each, after the magic and the range count. */
const FIELDS = 18;
const HEADER = 8 + FIELDS * 8 + 8 + CPU_STATE.size;
const CHUNK = 1 << 19;
const EVERY_SIGNAL = (1n << 64n) - 1n;
const WORDS_PER_PAGE = PAGE / 4;

/**
 * What the kernel is asked for the child: the flags of `clone3`, without the exit signal that
 * is apart; the descriptor of the control group it starts in, or -1; and the numbers it gets in
 * its PID namespace and those above, four bytes each.
 */
export type ChildAsked = {
  readonly flags: number;
  readonly signal: number;
  readonly cgroup: number;
  readonly tids: Uint8Array;
};

/** What the child's runner applies: the flags, and the stack, thread pointer and tid address `clone` gave. */
export type Cloned = { readonly flags: number; readonly stack: number; readonly tls: number; readonly ctid: number };

/** The descriptors of the pipe as one token, and back. */
function tokenOf(read: number, write: number): number | undefined {
  return read < 0x1_0000 && write < 0x1_0000 ? read + write * 0x1_0000 : undefined;
}

function writeAll(sys: Sys, fd: number, bytes: Uint8Array): void {
  for (let done = 0; done < bytes.byteLength;) done += sys.write(fd, bytes.subarray(done, done + CHUNK));
}

/** The runs of pages in `[start, end)` that hold anything but zeros. */
function* dirty(memory: Uint8Array, start: number, end: number): Generator<[number, number]> {
  const words = new Uint32Array(memory.buffer, memory.byteOffset + start, (end - start) / 4);
  let run = -1;
  for (let page = 0; page * WORDS_PER_PAGE < words.length; page += 1) {
    const from = page * WORDS_PER_PAGE;
    let used = false;
    for (let at = from; at < from + WORDS_PER_PAGE; at += 1) {
      if (words[at] !== 0) {
        used = true;
        break;
      }
    }
    if (used && run < 0) run = page;
    if (!used && run >= 0) {
      yield [start + run * PAGE, start + page * PAGE];
      run = -1;
    }
  }
  if (run >= 0) yield [start + run * PAGE, end];
}

/** `ranges` less the span `[address, length]` of `hole`. */
type Mapped = readonly [start: number, end: number, reserved: boolean];

function without(ranges: readonly Mapped[], hole: readonly [number, number] | undefined): readonly Mapped[] {
  if (hole === undefined) return ranges;
  const [from, to] = [hole[0], hole[0] + hole[1]];
  return ranges.flatMap(([start, end, reserved]): Mapped[] => {
    if (end <= from || start >= to) return [[start, end, reserved]];
    const kept: Mapped[] = [];
    if (start < from) kept.push([start, from, reserved]);
    if (end > to) kept.push([to, end, reserved]);
    return kept;
  });
}

/** Ranges start on pages, so the lowest bit of a start is free to say that the range is only reserved. */
const RESERVED = 1;
/** A range that is not one more that is mapped, but is kept out of core dumps. */
const HIDDEN = 2;

/**
 * `clone` without shared memory: starts a child that is a copy of this process and returns its
 * pid, or a negative errno. Every signal is blocked while the state is on its way, so no handler
 * runs between the two halves; the child restores the mask from what it reads.
 */
export function fork(host: ElfHost, sys: Sys, cloned: ChildAsked & Cloned): number {
  const { machine, space } = host;
  const [read, write] = sys.pipe2(O.O_CLOEXEC);
  const token = tokenOf(read, write);
  if (token === undefined) {
    sys.close(read);
    sys.close(write);
    return -ERRNO.EMFILE;
  }
  const mask = sys.rt_sigprocmask(SIG.SIG_SETMASK, EVERY_SIGNAL);
  const hadPipeSignal = (sys.rt_sigpending() & (1n << BigInt(SIG.SIGPIPE - 1))) !== 0n;
  let pid: number;
  try {
    pid = sys.nuriteo_fork(token, cloned.flags, cloned.signal, cloned.cgroup, cloned.tids);
  } catch (error) {
    sys.close(read);
    sys.close(write);
    sys.rt_sigprocmask(SIG.SIG_SETMASK, mask);
    if (error instanceof SyscallError && error.constructor === SyscallError) return -error.errno;
    throw error;
  }
  sys.close(read);
  const ranges = without(space.mapped, host.scratch);
  const hidden = space.hiddenWithin(0, machine.limit);
  const head = new Uint8Array(HEADER + (ranges.length + hidden.length) * 8);
  const fields = new DataView(head.buffer);
  fields.setUint32(0, MAGIC, true);
  fields.setUint32(4, ranges.length + hidden.length, true);
  const { sp, size, disabled } = host.altstack;
  const numbers = [
    cloned.flags,
    cloned.stack,
    cloned.tls,
    cloned.ctid,
    ...space.breaks,
    host.trampoline,
    sp,
    size,
    disabled ? 1 : 0,
    space.sharedTable,
    space.held,
    space.guard,
    machine.limit,
    space.fileTable
  ];
  numbers.forEach((value, index) => fields.setBigUint64(8 + index * 8, BigInt(value), true));
  fields.setBigUint64(8 + FIELDS * 8, mask, true);
  head.set(machine.state, 16 + FIELDS * 8);
  ranges.forEach(([start, end, reserved], index) => {
    fields.setUint32(HEADER + index * 8, reserved ? start | RESERVED : start, true);
    fields.setUint32(HEADER + index * 8 + 4, end, true);
  });
  hidden.forEach(([start, end], index) => {
    fields.setUint32(HEADER + (ranges.length + index) * 8, start | HIDDEN, true);
    fields.setUint32(HEADER + (ranges.length + index) * 8 + 4, end, true);
  });
  try {
    writeAll(sys, write, head);
    const record = new Uint8Array(8);
    const lengths = new DataView(record.buffer);
    for (const [start, end, reserved] of ranges) {
      // Reserved address space holds nothing: there is nothing to look for in it.
      if (reserved) continue;
      for (const [from, to] of dirty(machine.bytes, start, end)) {
        lengths.setUint32(0, from, true);
        lengths.setUint32(4, to - from, true);
        writeAll(sys, write, record);
        writeAll(sys, write, machine.bytes.subarray(from, to));
      }
    }
    record.fill(0);
    writeAll(sys, write, record);
  } catch (error) {
    // The child is gone before it read everything, killed or never started: its parent goes on.
    if (!(error instanceof SyscallError && error.errno === ERRNO.EPIPE)) throw error;
    if (!hadPipeSignal) sys.rt_sigtimedwait(1n << BigInt(SIG.SIGPIPE - 1), { tv_sec: 0, tv_nsec: 0 });
  } finally {
    sys.close(write);
    sys.rt_sigprocmask(SIG.SIG_SETMASK, mask);
  }
  return pid;
}

/** Thrown when the parent's state ends early, as the parent died mid-fork, or has no room here: the child dies. */
export class Orphaned extends Error {}

/**
 * The child's half: fills `host`'s fresh machine and space from the pipe `token` names, applies
 * what `clone` asked for the child, and restores the signal mask. The guest then runs on from
 * the `clone` call, which returns 0.
 */
export function resume(host: ElfHost, sys: Sys, token: number): void {
  const { machine, space } = host;
  const [read, write] = [token % 0x1_0000, Math.floor(token / 0x1_0000)];
  sys.close(write);
  const take = (length: number): Uint8Array => {
    const bytes = new Uint8Array(length);
    for (let done = 0; done < length;) {
      const chunk = sys.read(read, Math.min(length - done, CHUNK));
      if (chunk.byteLength === 0) throw new Orphaned();
      bytes.set(chunk, done);
      done += chunk.byteLength;
    }
    return bytes;
  };
  /** Reads straight into the guest's memory. */
  const fill = (addr: number, length: number): void => {
    for (let done = 0; done < length;) {
      const want = Math.min(length - done, CHUNK);
      const got = host.invoke(
        NR.read,
        [read, output(want), want],
        [{ addr: addr + done, length: want, written: "ret", unit: 1 }]
      );
      if (got === 0) throw new Orphaned();
      done += got;
    }
  };
  const head = take(HEADER);
  const fields = new DataView(head.buffer);
  if (fields.getUint32(0, true) !== MAGIC) throw new Orphaned();
  const count = fields.getUint32(4, true);
  const number = (index: number): number => Number(fields.getBigUint64(8 + index * 8, true));
  const [flags, stack, tls, ctid] = [number(0), number(1), number(2), number(3)];
  // The parent may have been given less than this engine would give now.
  machine.restrict(number(16));
  space.restrict(machine.limit - PAGE);
  space.restore([number(4), number(5), number(6), number(7), number(8)]);
  host.trampoline = number(9);
  host.altstack = { sp: number(10), size: number(11), disabled: number(12) !== 0 };
  // The table of shared file mappings is in the memory copied below, with the mappings' copies.
  if (number(13) !== 0) space.adoptSharedTable(number(13));
  // The child holds the pages of the shared memory its parent held: the set is copied below too.
  if (number(14) !== 0) machine.share(space.adoptHeld(number(14)));
  const mask = fields.getBigUint64(8 + FIELDS * 8, true);
  machine.state.set(head.subarray(16 + FIELDS * 8, HEADER));
  const ranges = new DataView(take(count * 8).buffer);
  for (let index = 0; index < count; index += 1) {
    const [marked, end] = [ranges.getUint32(index * 8, true), ranges.getUint32(index * 8 + 4, true)];
    const start = (marked & ~(RESERVED | HIDDEN)) >>> 0;
    if ((marked & HIDDEN) !== 0) {
      space.hide(start, end - start, true);
      continue;
    }
    // No memory for the copy: the child ends as one the kernel had to kill for memory.
    if (!space.claim(start, end, (marked & RESERVED) !== 0)) throw new Orphaned();
  }
  for (;;) {
    const record = new DataView(take(8).buffer);
    const [addr, length] = [record.getUint32(0, true), record.getUint32(4, true)];
    if (length === 0) break;
    fill(addr, length);
  }
  // The pages its parent may not read the child may not either, now that they are filled.
  if (number(15) !== 0) machine.guard(space.adoptGuard(number(15)));
  // And the table of the files mapped, which came with the memory.
  if (number(17) !== 0) space.adoptFileTable(number(17));
  // A thread of the parent may have held a table's lock when the memory was copied.
  for (const table of [space.sharedTable, space.fileTable]) {
    if (table !== 0) Atomics.store(machine.words, table / 4, 0);
  }
  sys.close(read);
  host.cloneChild({ flags, stack, tls, ctid }, sys.gettid());
  sys.rt_sigprocmask(SIG.SIG_SETMASK, mask);
}
