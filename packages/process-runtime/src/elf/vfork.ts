/**
 * A child made with `CLONE_VFORK`, which its parent waits for until the child has run another
 * program or ended, and whose memory is the parent's until then (`CLONE_VM`).
 *
 * The child here is a copy like any other. So that the parent finds what the child wrote, the
 * child's pages are guarded: before the first write to one its runner keeps what the page held,
 * and before the child leaves it gives the parent the bytes that are others by then. Most
 * children write to a few pages of stack and run a program.
 *
 * A child that a signal ends gives nothing, and what it maps, unmaps or protects stays its own.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { ElfHost } from "./host.ts";
import { GUARD, KIND, RIGHT } from "./rights.ts";
import { PAGE } from "./space.ts";

const { signal: SIG } = SYSCALL_FLAGS;
const EVERY_SIGNAL = (1n << 64n) - 1n;
/** The bytes given at a time, and what is before each run of them: where they go and how many. */
const GIVEN = 256 * 1024;
const HEAD = 8;

/** What the pages held that the child of a `vfork` has written to since. */
export class Borrowed {
  readonly #host: ElfHost;
  readonly #before = new Map<number, Uint8Array>();

  /** Guards every page the process could write to. */
  constructor(host: ElfHost) {
    this.#host = host;
    const { space, machine } = host;
    for (const [start, end, reserved] of space.mapped) {
      if (reserved) continue;
      for (const [from, to, kind] of space.kinds(start, end)) {
        // Zeros where the parent has something else are not the child's doing.
        if ((kind & KIND.wiped) === 0) machine.rights.guard(from / PAGE, to / PAGE, GUARD.lent, true);
      }
    }
  }

  /** The child is about to write to the page at `at`. */
  keep(at: number): void {
    this.#before.set(at, this.#host.held(at, PAGE).slice());
  }

  /** Gives the parent what is not as it was, and returns when the parent has it. */
  give(): void {
    const { sys } = this.#host;
    const runs = [...this.#before].flatMap(([at, before]) => this.#changed(at, before));
    if (runs.length === 0) return;
    const mask = sys.rt_sigprocmask(SIG.SIG_SETMASK, EVERY_SIGNAL);
    try {
      const buffer = new Uint8Array(GIVEN);
      const fields = new DataView(buffer.buffer);
      let used = 0;
      const send = (): void => void sys.nuriteo_vfork_give(buffer.subarray(0, used));
      for (const [at, bytes] of runs) {
        if (used + HEAD + bytes.byteLength > GIVEN) {
          send();
          used = 0;
        }
        fields.setUint32(used, at, true);
        fields.setUint32(used + 4, bytes.byteLength, true);
        buffer.set(bytes, used + HEAD);
        used += HEAD + bytes.byteLength;
      }
      send();
      sys.nuriteo_vfork_give(new Uint8Array(0));
    } finally {
      sys.rt_sigprocmask(SIG.SIG_SETMASK, mask);
    }
  }

  /** The runs of bytes of the page at `at` that are not as `before`, which is then as they are. */
  #changed(at: number, before: Uint8Array): (readonly [at: number, bytes: Uint8Array])[] {
    const found: (readonly [number, Uint8Array])[] = [];
    if (!this.#host.mapped(at, PAGE)) return found;
    const now = this.#host.held(at, PAGE);
    for (let from = 0; from < PAGE; from += 1) {
      if (now[from] === before[from]) continue;
      let to = from + 1;
      while (to < PAGE && now[to] !== before[to]) to += 1;
      found.push([at + from, now.slice(from, to)]);
      from = to;
    }
    before.set(now);
    return found;
  }
}

/** The parent's half: waits for the child `pid`, and writes what it is given where the child had it. */
export function awaitVfork(host: ElfHost, pid: number): void {
  const { sys } = host;
  const mask = sys.rt_sigprocmask(SIG.SIG_SETMASK, EVERY_SIGNAL);
  try {
    let left = new Uint8Array(0);
    for (;;) {
      const given = take(host, pid);
      if (given === undefined) {
        host.tracing.serve();
        continue;
      }
      if (given.byteLength === 0) return;
      const bytes = new Uint8Array(left.byteLength + given.byteLength);
      bytes.set(left);
      bytes.set(given, left.byteLength);
      left = bytes.slice(write(host, bytes));
    }
  } finally {
    sys.rt_sigprocmask(SIG.SIG_SETMASK, mask);
  }
}

/** Some of what the child gave, or undefined when something else is asked of this thread first. */
function take(host: ElfHost, pid: number): Uint8Array | undefined {
  try {
    return host.sys.nuriteo_vfork_wait(pid, GIVEN);
  } catch (error) {
    if (error instanceof SyscallError && error.errno === ERRNO.EINTR) return undefined;
    throw error;
  }
}

/** Writes the whole runs in `bytes`, and returns how many bytes those are. */
function write(host: ElfHost, bytes: Uint8Array): number {
  const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at + HEAD <= bytes.byteLength) {
    const [addr, length] = [fields.getUint32(at, true), fields.getUint32(at + 4, true)];
    if (at + HEAD + length > bytes.byteLength) break;
    // Another thread may have taken the page away meanwhile.
    if (host.allows(addr, length, RIGHT.write)) host.put(addr, bytes.subarray(at + HEAD, at + HEAD + length));
    at += HEAD + length;
  }
  return at;
}
