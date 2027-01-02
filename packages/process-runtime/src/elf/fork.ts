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
import { GUARD, KIND } from "./rights.ts";
import type { Rights } from "./rights.ts";
import { PAGE } from "./space.ts";
import { followsForks, forkWatched } from "./userfault.ts";
import { inWindow, WINDOW } from "./window.ts";

const { open: O, signal: SIG } = SYSCALL_FLAGS;

/** The parent waits until the child executes a program or ends. */
const CLONE_VFORK = 0x4000;
const MAGIC = 0x4b52_4f46;
/** The numbers of the header, eight bytes each, after the magic and the range count. */
const FIELDS = 17;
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
export function* dirty(memory: Uint8Array, start: number, end: number): Generator<[number, number]> {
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

/** Mapped pages, all reserved or not, and of one kind (elf/rights.ts). */
type Mapped = readonly [start: number, end: number, reserved: boolean, kind: number];

/** The mapped pages of `host` but those of `hole`, an address and a length. */
function mappedBut(host: ElfHost, hole: readonly [number, number] | undefined): readonly Mapped[] {
  const [from, to] = hole === undefined ? [0, 0] : [hole[0], hole[0] + hole[1]];
  return host.space.mapped
    .flatMap(([start, end, reserved]) =>
      host.space.kinds(start, end).map(([low, high, kind]): Mapped => [low, high, reserved, kind])
    )
    .flatMap(([start, end, reserved, kind]): Mapped[] => {
      if (end <= from || start >= to) return [[start, end, reserved, kind]];
      const kept: Mapped[] = [];
      if (start < from) kept.push([start, from, reserved, kind]);
      if (end > to) kept.push([to, end, reserved, kind]);
      return kept;
    });
}

/** Ranges start on pages, so the low bits of a start are free: the range is only reserved. */
const RESERVED = 1;
/** It is not one more that is mapped, but is kept out of core dumps. */
const HIDDEN = 2;
/** It is of the memory processes share, and counted from its start. */
const SHARED = 4;
/** Not memory but guards of it (elf/rights.ts), which are where the kind would be: of its own or of shared memory. */
const GUARDS = HIDDEN | SHARED;
const SHARED_GUARDS = GUARDS | RESERVED;
const FLAGS = SHARED_GUARDS;
/** A child's memory is watched by no userfaultfd, and so waits for none, unless one follows it. */
const INHERITED = GUARD.sealed | GUARD.poisoned;
const WATCHED = GUARD.watched | GUARD.absent | GUARD.protected;
/** And from this bit on the kind of its pages. */
const KIND_SHIFT = 3;
const MARKS = PAGE - 1;

/** The pages of a table that have guards a child is to have too. */
function guardsOf(rights: Rights, flags: number, inherited: number): readonly (readonly [number, number, number])[] {
  if (!rights.guarded) return [];
  return rights
    .guardRuns(1, rights.pages)
    .filter(([, , guards]) => (guards & inherited) !== 0)
    .map(([from, to, guards]) => [from * PAGE, to * PAGE, ((guards & inherited) << KIND_SHIFT) | flags]);
}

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
  const follows = followsForks(host);
  // One that is traced is to stop and say so first, and is not made to wait.
  const waits = (cloned.flags & CLONE_VFORK) !== 0 && !host.tracing.active;
  const inherited = INHERITED | (follows ? WATCHED : 0);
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
  const ranges = mappedBut(host, host.scratch);
  const records = [
    ...ranges.map(([start, end, reserved, kind]) => [start, end, (kind << KIND_SHIFT) | (reserved ? RESERVED : 0)]),
    ...host.window.kinds.map(([start, end, kind]) => [start, end, (kind << KIND_SHIFT) | SHARED]),
    ...space.hiddenWithin(0, machine.limit).map(([start, end]) => [start, end, HIDDEN]),
    ...guardsOf(machine.rights, GUARDS, inherited),
    ...guardsOf(machine.windowRights, SHARED_GUARDS, inherited)
  ] as const;
  const head = new Uint8Array(HEADER + records.length * 8);
  const fields = new DataView(head.buffer);
  fields.setUint32(0, MAGIC, true);
  fields.setUint32(4, records.length, true);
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
    machine.limit,
    space.fileTable,
    space.filesLost ? 1 : 0
  ];
  numbers.forEach((value, index) => fields.setBigUint64(8 + index * 8, BigInt(value), true));
  fields.setBigUint64(8 + FIELDS * 8, mask, true);
  head.set(machine.state, 16 + FIELDS * 8);
  records.forEach(([start = 0, end = 0, marks = 0], index) => {
    fields.setUint32(HEADER + index * 8, start + marks, true);
    fields.setUint32(HEADER + index * 8 + 4, end, true);
  });
  try {
    writeAll(sys, write, head);
    const record = new Uint8Array(8);
    const lengths = new DataView(record.buffer);
    for (const [start, end, reserved, kind] of ranges) {
      // Reserved address space holds nothing, and what the child is not to have it finds as zeros.
      if (reserved || (kind & KIND.wiped) !== 0) continue;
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
    // No signal but the one that kills ends the wait for a child of `vfork`.
    if (waits && !follows) sys.nuriteo_vfork_wait(pid);
    sys.rt_sigprocmask(SIG.SIG_SETMASK, mask);
  }
  if (follows) {
    forkWatched(host);
    // Who looks after its memory hears of the child first: it may be what has the child go on.
    if (waits) {
      sys.rt_sigprocmask(SIG.SIG_SETMASK, EVERY_SIGNAL);
      sys.nuriteo_vfork_wait(pid);
      sys.rt_sigprocmask(SIG.SIG_SETMASK, mask);
    }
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
        [{ addr: addr + done, length: want, written: "ret", unit: 1, filling: true }]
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
  machine.restrict(number(14));
  space.restrict(machine.limit - PAGE);
  space.restore([number(4), number(5), number(6), number(7), number(8)]);
  host.trampoline = number(9);
  host.altstack = { sp: number(10), size: number(11), disabled: number(12) !== 0 };
  // The table of shared file mappings is in the memory copied below, with the mappings' copies.
  if (number(13) !== 0) space.adoptSharedTable(number(13));
  const mask = fields.getBigUint64(8 + FIELDS * 8, true);
  machine.state.set(head.subarray(16 + FIELDS * 8, HEADER));
  const ranges = new DataView(take(count * 8).buffer);
  const kinds: (readonly [start: number, end: number, kind: number])[] = [];
  const guarded: (readonly [start: number, end: number, guards: number])[] = [];
  for (let index = 0; index < count; index += 1) {
    const [marked, end] = [ranges.getUint32(index * 8, true), ranges.getUint32(index * 8 + 4, true)];
    const [start, kind] = [(marked & ~MARKS) >>> 0, (marked & MARKS) >> KIND_SHIFT];
    const flag = marked & FLAGS;
    if (flag === GUARDS || flag === SHARED_GUARDS) {
      guarded.push([flag === GUARDS ? start : WINDOW + start, end - start, kind]);
      continue;
    }
    if ((marked & HIDDEN) !== 0) {
      space.hide(start, end - start, true);
      continue;
    }
    // The child holds the pages of the shared memory its parent held.
    if ((marked & SHARED) !== 0) {
      host.window.adopt(start, end, kind);
      continue;
    }
    kinds.push([start, end, kind]);
    // No memory for the copy: the child ends as one the kernel had to kill for memory.
    if (!space.claim(start, end, (marked & RESERVED) !== 0)) throw new Orphaned();
  }
  for (;;) {
    const record = new DataView(take(8).buffer);
    const [addr, length] = [record.getUint32(0, true), record.getUint32(4, true)];
    if (length === 0) break;
    fill(addr, length);
  }
  // The child may do with the pages what its parent may, now that they are filled.
  for (const [start, end, kind] of kinds) space.assign(start, end, kind);
  for (const [at, length, guards] of guarded) (inWindow(at) ? host.window : space).guard(at, length, guards, true);
  if (guarded.some(([, , guards]) => (guards & WATCHED) !== 0)) space.noteWatches();
  // And the table of the files mapped, which came with the memory.
  if (number(15) !== 0) space.adoptFileTable(number(15));
  if (number(16) !== 0) space.noteFilesLost();
  // A thread of the parent may have held a table's lock when the memory was copied.
  for (const table of [space.sharedTable, space.fileTable]) {
    if (table !== 0) Atomics.store(machine.words, table / 4, 0);
  }
  sys.close(read);
  host.cloneChild({ flags, stack, tls, ctid }, sys.gettid());
  sys.rt_sigprocmask(SIG.SIG_SETMASK, mask);
}
