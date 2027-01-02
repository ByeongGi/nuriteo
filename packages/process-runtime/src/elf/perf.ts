/**
 * The runner's part of `perf_event_open`. The kernel keeps the events; only the runner knows how
 * many instructions its program ran and where in the program it is, and only it can write to
 * the program's memory. So it
 *
 * - says in the channel how many instructions were run, which the emulator counts anyway, with
 *   every call and after every slice;
 * - with events that take samples, runs shorter slices and says after one that is due where the
 *   program is (`nuriteo_perf_sample`). The program is stopped between two instructions, at the
 *   end of a piece of translated code, so a sample is a little late, as on a processor whose
 *   counters raise an interrupt;
 * - puts the records that wait in the kernel into the memory the program mapped for them.
 *
 * With no event it does the first alone, and nothing is added to what translated code does.
 */
import { output } from "../../../protocol/src/kernel-channel/frame.ts";
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { writeInstructions } from "../../../protocol/src/kernel-channel/layout.ts";
import { ERRNO, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import { filesOf } from "./files.ts";
import type { ElfHost } from "./host.ts";
import { KIND, PROT, RIGHT } from "./rights.ts";
import { PAGE } from "./space.ts";
import { inWindow, WINDOW } from "./window.ts";

/** The instructions between two looks at whether a signal came. */
const SLICE = 1 << 20;
/** The shortest slice: fewer, and entering translated code costs more than the code. */
const SHORTEST = 2000;
/** The first slice for a clock, before it is known how fast the program runs. */
const FIRST = 20_000;
/** What `nuriteo_perf_work` writes: 64-bit numbers. */
const WORK = { nanos: 0, instructions: 8, addr: 16, size: 24, head: 32, maps: 40, depth: 48, bytes: 56 } as const;
/** `struct perf_event_mmap_page`; the lock is ours, in the last of its reserved bytes. */
const HEADER = { lock: 1016, head: 1024, tail: 1032, offset: 1040, size: 1048 } as const;
/** The records taken from the kernel at a time. */
const CHUNK = 64 * 1024;

type Work = {
  readonly nanos: number;
  readonly instructions: number;
  readonly addr: number;
  readonly size: number;
  readonly head: number;
  readonly maps: boolean;
  readonly depth: number;
};
/** The registers a chain of calls is followed by, and the two words below what `fp` has. */
const REG = { ra: 1, fp: 8 } as const;
const LINKS = 16;

export class Perf {
  readonly #host: ElfHost;
  readonly #words: Int32Array;
  /** The instructions the program may run before this thread looks up. */
  budget = SLICE;
  /** How far apart samples are, in milliseconds and instructions; 0 for none by that. */
  #every = 0;
  #instructions = 0;
  /** The most calls a sample has, the place the program is at being one. */
  #depth = 0;
  /** When the last sample was, by the clock and by the count, and when the clock was last read. */
  #sampled = { time: 0, count: 0 };
  #seen = { time: 0, count: 0 };

  constructor(host: ElfHost) {
    this.#host = host;
    this.#words = host.process.raw.channel.words;
  }

  /** A slice ended, by itself or by a call the program makes: nothing of the call is done yet. */
  ran(): void {
    const { machine } = this.#host;
    writeInstructions(this.#words, machine.executed, machine.executedHigh);
    if (this.#every !== 0 || this.#instructions !== 0) this.#sample();
  }

  #sample(): void {
    const { machine, sys } = this.#host;
    const now = { time: performance.now(), count: machine.instructions };
    const [time, count] = [now.time - this.#sampled.time, now.count - this.#sampled.count];
    const due = (this.#every !== 0 && time >= this.#every) || (this.#instructions !== 0 && count >= this.#instructions);
    if (due) {
      sys.nuriteo_perf_sample(machine.pc, this.#calls());
      this.#sampled = now;
    }
    this.#plan(now, due);
  }

  /**
   * Where the calls the program is in return to, the last first, found as Linux finds them on
   * riscv64: `fp` points past the address the function returns to and the `fp` of its caller.
   * A program compiled without them has anything there, so the walk ends at the first that is not
   * aligned or may not be read, and is no longer than was asked for.
   */
  #calls(): Uint8Array {
    const { machine } = this.#host;
    const found: bigint[] = [];
    let fp = machine.x(REG.fp);
    while (
      found.length < this.#depth - 1 &&
      fp >= BigInt(LINKS) &&
      fp <= BigInt(Number.MAX_SAFE_INTEGER) &&
      (fp & 7n) === 0n
    ) {
      const at = Number(fp) - LINKS;
      if (!this.#mayRead(at)) break;
      const links = this.#host.held(at, LINKS);
      const view = new DataView(links.buffer, links.byteOffset, LINKS);
      // The last function may not have put its own there yet.
      const ra = found.length === 0 ? machine.x(REG.ra) : 0n;
      const to = ra === 0n ? view.getBigUint64(8, true) : ra;
      if (to === 0n) break;
      found.push(to);
      fp = view.getBigUint64(0, true);
    }
    return new Uint8Array(BigUint64Array.from(found).buffer);
  }

  /** Whether the program may read the links at `at` as its memory is now: nothing is brought there for it. */
  #mayRead(at: number): boolean {
    const { machine } = this.#host;
    const far = inWindow(at);
    const [rights, start] = far ? [machine.windowRights, at - WINDOW] : [machine.rights, at];
    return rights.lacking(start, LINKS, RIGHT.read) === undefined;
  }

  /** How long the next slice is for it to end when the next sample is due. */
  #plan(now: { readonly time: number; readonly count: number }, fresh: boolean): void {
    let budget = SLICE;
    if (this.#instructions !== 0) {
      const gone = fresh ? 0 : now.count - this.#sampled.count;
      budget = Math.min(budget, this.#instructions - gone);
    }
    if (this.#every !== 0) {
      const [time, count] = [now.time - this.#seen.time, now.count - this.#seen.count];
      const left = this.#every - (fresh ? 0 : now.time - this.#sampled.time);
      // What a slice took says how many instructions the rest of the time has; the time of the
      // calls in between makes that too few, which is only one more look.
      budget = Math.min(budget, time > 0 && count > 0 ? Math.ceil((count / time) * left) : FIRST);
    }
    this.#seen = now;
    this.budget = Math.max(SHORTEST, budget);
  }

  /** Does what the kernel has for this thread (`nuriteo_sigtake`). */
  work(): void {
    for (let first = true; ; first = false) {
      const work = this.#ask(0, false);
      if (first) this.#follow(work);
      if (work.maps) this.#tellMaps();
      if (work.addr === 0) return;
      this.#take(work);
    }
  }

  /** Before a wait for descriptors: the kernel learns what the program has read of all its records. */
  look(): void {
    if (!this.#host.space.records) return;
    for (let after = 0; ;) {
      const work = this.#ask(after, true);
      if (work.addr === 0) return;
      this.#take(work);
      after = work.addr;
    }
  }

  #ask(after: number, all: boolean): Work {
    return this.#host.process.raw.invoke(NR.nuriteo_perf_work, [after, all ? 1 : 0, output(WORK.bytes)], (result) => {
      const bytes = result.outputs[0];
      if (bytes === undefined) throw new SyscallError(NR.nuriteo_perf_work, ERRNO.EFAULT);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const word = (at: number): number => Number(view.getBigUint64(at, true));
      return {
        nanos: word(WORK.nanos),
        instructions: word(WORK.instructions),
        addr: word(WORK.addr),
        size: word(WORK.size),
        head: word(WORK.head),
        maps: word(WORK.maps) !== 0,
        depth: word(WORK.depth)
      };
    });
  }

  #follow({ nanos, instructions, depth }: Work): void {
    this.#depth = depth;
    const every = nanos / 1e6;
    if (every === this.#every && instructions === this.#instructions) return;
    [this.#every, this.#instructions] = [every, instructions];
    const now = { time: performance.now(), count: this.#host.machine.instructions };
    [this.#sampled, this.#seen] = [now, now];
    this.#plan(now, true);
  }

  /** What was mapped of the program's files before it began. */
  #tellMaps(): void {
    const { sys, space } = this.#host;
    for (const { start, end, offset, path } of filesOf(this.#host)) {
      const kind = space.kinds(start, end)[0]?.[2] ?? 0;
      sys.nuriteo_perf_mapped(start, end - start, offset, kind & PROT.all, path);
    }
  }

  /** Moves records from the kernel to the memory for them. Every thread of the process may. */
  #take({ addr, size }: Work): void {
    const { machine, sys } = this.#host;
    const { words } = machine;
    const lock = (addr + HEADER.lock) / 4;
    while (Atomics.compareExchange(words, lock, 0, 1) !== 0) Atomics.wait(words, lock, 1, 10);
    try {
      const fields = new BigInt64Array(words.buffer, words.byteOffset + addr + HEADER.head, 2);
      for (;;) {
        // The program may write anything there: the kernel keeps its own head.
        const tail = Number(BigInt.asUintN(52, Atomics.load(fields, 1)));
        const { head } = this.#head(addr);
        const records = sys.nuriteo_perf_take(addr, tail, CHUNK);
        if (records.byteLength === 0) return;
        const at = head % size;
        const before = Math.min(records.byteLength, size - at);
        const start = addr + PAGE;
        this.#host.held(start + at, before).set(records.subarray(0, before));
        if (before < records.byteLength) {
          this.#host.held(start, records.byteLength - before).set(records.subarray(before));
        }
        Atomics.store(fields, 0, BigInt(head + records.byteLength));
      }
    } finally {
      Atomics.store(words, lock, 0);
      Atomics.notify(words, lock, 1);
    }
  }

  /** The head of the memory at `addr`, asked under its lock. */
  #head(addr: number): Work {
    return this.#ask(addr - 1, true);
  }
}

/**
 * `mmap` of an event: memory of the program's own, which starts with a page that says where the
 * records are. Undefined when `fd` is no event.
 */
export function mapRecords(host: ElfHost, fd: number, length: number, prot: number): number | undefined {
  // An event has no type of file, which hardly anything else is mapped that has not.
  if (host.sys.fstat(fd).st_mode >>> 12 !== 0) return undefined;
  const size = Math.ceil(length / PAGE) * PAGE;
  const at = host.space.map(size);
  if (at === undefined) return -ERRNO.ENOMEM;
  try {
    host.sys.nuriteo_perf_map(fd, at, size);
  } catch (error) {
    host.space.unmap(at, size);
    if (!(error instanceof SyscallError) || error.constructor !== SyscallError) throw error;
    return error.errno === ERRNO.EBADF ? undefined : -error.errno;
  }
  const page = host.held(at, PAGE);
  const fields = new DataView(page.buffer, page.byteOffset, page.byteLength);
  fields.setBigUint64(HEADER.offset, BigInt(PAGE), true);
  fields.setBigUint64(HEADER.size, BigInt(size - PAGE), true);
  host.space.mark(at, size, KIND.shared, true);
  host.space.protect(at, size, prot);
  host.space.records = true;
  return at;
}
