import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { syncSys } from "../../protocol/src/sys/index.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";
import { unescaped } from "../../protocol/src/sys/runtime.ts";
import { Killed } from "./runner.ts";
import type { Program, ProgramContext } from "./runner.ts";
import { rightOfFault } from "./elf/userfault.ts";
import { Orphaned, resume } from "./elf/fork.ts";
import { RUNNER_THREAD } from "../../browser-host/src/kernel/worker-runner.ts";
import { emulatorOf } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { adoptLimits, ELF_THREAD, ElfHost, learnVectors, SIGNAL_FRAME, stackRooms } from "./elf/host.ts";
import type { ElfThread } from "./elf/host.ts";
import { load, NotRunnable } from "./elf/image.ts";
import { RUNNER_KEEP } from "../../browser-host/src/kernel/code-keeper.ts";
import { Jit } from "./elf/jit.ts";
import type { Loaded } from "./elf/image.ts";
import { EXIT, Machine, REG } from "./elf/machine.ts";
import { noteFile, pathOf } from "./elf/files.ts";
import { KIND, PROT } from "./elf/rights.ts";
import { PAGE, pageUp, Space } from "./elf/space.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;

/** The status a shell reports for a file it found but could not run. */
const CANNOT_RUN = 126;
const PR_GET_DUMPABLE = 3;
const PR_GET_SECCOMP = 21;
const READ_CHUNK = 1 << 20;
/**
 * MiB of guest address space a program may have: what 32-bit memory addresses reach, less the
 * emulator's own. There is memory only for the part a program has mapped (`Machine.grow`), so
 * the size costs nothing by itself (docs/design/address-space.md).
 */
const ADDRESS_SPACE_BOUNDS = { least: 64, most: 4080 };
/** A program started with this in its environment may have that many MiB, within the bounds. */
const ADDRESS_SPACE_VARIABLE = "NURITEO_ADDRESS_SPACE=";

/** The bytes of address space for a program with the environment `envp`. */
function addressSpace(envp: readonly string[]): number {
  const asked = envp.find((entry) => entry.startsWith(ADDRESS_SPACE_VARIABLE));
  const text = asked?.slice(ADDRESS_SPACE_VARIABLE.length) ?? "";
  const mib = /^\d{1,5}$/u.test(text) ? Number(text) : Number.NaN;
  const { least, most } = ADDRESS_SPACE_BOUNDS;
  return (mib >= least && mib <= most ? mib : most) * (1 << 20);
}
/**
 * Room the heap may grow into before the main stack and the mappings start; the smaller ones
 * are for a limit, or an engine, that has no room for the first.
 */
const HEAP_ROOMS = [256 << 20, 64 << 20, 16 << 20];
/** In a program's environment: it writes `translator: <n> merges` to its standard error when it exits, for a test to read. */
const TRANSLATOR_REPORT = "NURITEO_TRANSLATOR_REPORT=1";
/**
 * In a program's environment: each thread writes `nuriteo: no system call <name> (<number>)` to its
 * standard error the first time it makes a call the kernel lacks.
 */
const CALL_REPORT = "NURITEO_SYSCALL_REPORT=1";

const AUX = {
  null: 0,
  phdr: 3,
  phent: 4,
  phnum: 5,
  pagesz: 6,
  base: 7,
  flags: 8,
  entry: 9,
  uid: 11,
  euid: 12,
  gid: 13,
  egid: 14,
  platform: 15,
  hwcap: 16,
  clktck: 17,
  secure: 23,
  random: 25,
  execfn: 31,
  minsigstksz: 51
} as const;
/** The `AT_HWCAP` of RV64GCV: one bit per extension letter. */
const HWCAP = [..."imafdcv"].reduce((bits, letter) => bits | (1 << (letter.charCodeAt(0) - 97)), 0);
const PLATFORM = "riscv64";

const encoder = new TextEncoder();

/** The bytes of the file at `path`; `found` is told which file that is. */
function readFile(sys: Sys, path: string | Uint8Array, found: (file: Uint8Array | undefined) => void): Uint8Array {
  return readAll(sys, sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0), found);
}

/** The bytes of the file `fd`, which is closed then; `found` is told which file that is. */
function readAll(sys: Sys, fd: number, found: (file: Uint8Array | undefined) => void): Uint8Array {
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (let chunk = sys.read(fd, READ_CHUNK); chunk.byteLength > 0; chunk = sys.read(fd, READ_CHUNK)) {
      chunks.push(chunk.slice());
      length += chunk.byteLength;
    }
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    found(pathOf(sys, fd));
    return bytes;
  } finally {
    sys.close(fd);
  }
}

/** What `payload` is when the host started this worker as a thread of an ELF program. */
function elfThread(payload: unknown): ElfThread | undefined {
  if (typeof payload !== "object" || payload === null || !("kind" in payload) || payload.kind !== ELF_THREAD) {
    return undefined;
  }
  return payload as ElfThread;
}

/**
 * Lays out the initial stack below `top` as the kernel does for `execve`: the strings, then
 * `argc`, the argument and environment pointers, and the auxiliary vector. Returns the stack pointer.
 */
function startStack(
  machine: Machine,
  top: number,
  argv: readonly string[],
  envp: readonly string[],
  loaded: Loaded,
  sys: Sys,
  path: string
): number {
  const { bytes, view } = machine;
  let sp = top;
  const push = (data: Uint8Array): number => {
    sp -= data.byteLength + 1;
    bytes.set(data, sp);
    bytes[sp + data.byteLength] = 0;
    return sp;
  };
  const execfn = push(unescaped(path));
  const platform = push(encoder.encode(PLATFORM));
  const random = push(sys.getrandom(15, 0));
  const args = argv.map((arg) => push(unescaped(arg)));
  const vars = envp.map((entry) => push(unescaped(entry)));
  const [uid, euid, gid, egid] = [sys.getuid(), sys.geteuid(), sys.getgid(), sys.getegid()];
  // A file that gave a user capabilities is as little the user's to steer as a set-user-ID one.
  const gained = uid !== 0 && sys.prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) === 0;
  const aux: readonly (readonly [number, number])[] = [
    [AUX.phdr, loaded.phdr],
    [AUX.phent, loaded.phent],
    [AUX.phnum, loaded.phnum],
    [AUX.pagesz, PAGE],
    [AUX.base, loaded.base],
    [AUX.flags, 0],
    [AUX.entry, loaded.programEntry],
    [AUX.uid, uid],
    [AUX.euid, euid],
    [AUX.gid, gid],
    [AUX.egid, egid],
    [AUX.platform, platform],
    [AUX.hwcap, HWCAP],
    [AUX.clktck, 100],
    // A set-user-ID or set-group-ID program: its C library then trusts no environment variable.
    [AUX.secure, uid !== euid || gid !== egid || gained ? 1 : 0],
    [AUX.random, random],
    [AUX.execfn, execfn],
    [AUX.minsigstksz, SIGNAL_FRAME],
    [AUX.null, 0]
  ];
  const words = [args.length, ...args, 0, ...vars, 0, ...aux.flat()];
  sp -= words.length * 8;
  sp -= sp % 16;
  words.forEach((word, index) => view.setBigUint64(sp + index * 8, BigInt(word), true));
  // The kernel keeps a copy, which is what /proc/<pid>/auxv reads.
  const pairs = aux.flat();
  sys.nuriteo_auxv(bytes.slice(sp + (words.length - pairs.length) * 8, sp + words.length * 8));
  return sp;
}

/**
 * Runs the riscv64 Linux program at `image.path` on the emulator the host shared: loads it and
 * its interpreter, builds the stack, and then alternates running instructions with answering
 * system calls and delivering signals. The program ends through `exit`; a fault ends it as the
 * signal Linux would send.
 */
export const elfProgram: Program = (context: ProgramContext): number => {
  const { image, raw } = context;
  const name = image.argv[0] ?? image.path;
  const sys = syncSys(raw);
  const refuse = (reason: string): number => {
    sys.write(2, encoder.encode(`${name}: ${reason}\n`));
    return CANNOT_RUN;
  };
  const emulator = emulatorOf(context.shared);
  if (emulator === undefined) return refuse("cannot run a Linux binary: this host has no CPU emulator");
  const thread = elfThread(context.thread);
  const machine =
    thread === undefined
      ? Machine.create(emulator, addressSpace(image.envp))
      : Machine.thread(emulator, thread.memory, thread.base, thread.limit, thread.block);
  if (machine === undefined) return refuse("no memory for the program's address space");
  const space = new Space(
    machine.limit - PAGE,
    {
      rights: machine.rights,
      zero: (start, end) => machine.bytes.fill(0, start, end),
      grow: (end) => machine.grow(end)
    },
    thread?.space
  );
  const host = new ElfHost(machine, space, {
    raw,
    exit: context.exit,
    // In a thread `context.exit` ends the thread; the process is ended by the kernel's call.
    exitGroup:
      thread === undefined
        ? context.exit
        : (code) => {
            sys.exit_group(code & 0xff);
            return context.exit(code);
          },
    thread: thread !== undefined,
    arena: emulator.arena,
    pending: () => context.signals.pending,
    startThread: (start) =>
      context.host.post({
        kind: RUNNER_THREAD.start,
        id: Math.floor(Math.random() * 0x7fff_ffff),
        payload: start,
        // A thread of Linux goes on after the thread that made it has ended.
        lasting: true,
        ports: []
      })
  });
  if (thread === undefined) adoptLimits(host);
  // The seccomp mode a process inherits: its calls are screened from the first.
  if (thread === undefined && sys.prctl(PR_GET_SECCOMP, 0, 0, 0, 0) !== 0) space.screened = true;
  if (thread === undefined) learnVectors(host);
  if (thread === undefined && image.envp.includes(TRANSLATOR_REPORT)) space.report = true;
  if (thread === undefined && image.envp.includes(CALL_REPORT)) space.reportCalls = true;
  const run = (): never =>
    execute(
      context,
      host,
      emulator.translate === false
        ? undefined
        : Jit.create(host, emulator.maxPages, {
            keep: (name, module, bytes) => context.host.post({ kind: RUNNER_KEEP, name, module, bytes })
          })
    );

  if (thread !== undefined) {
    const cell = new Int32Array(thread.started);
    const tid = sys.gettid();
    host.block = thread.block;
    host.clearTid = thread.clearTid;
    host.tracing.active = thread.traced;
    host.trampoline = thread.trampoline;
    for (const at of thread.setTid) host.tell(at, tid);
    // The thread that asked stopped waiting: it has taken the block back.
    if (Atomics.compareExchange(cell, 0, 0, tid) !== 0) return context.exit(0);
    Atomics.notify(cell, 0);
    return run();
  }

  if (image.resume !== undefined) {
    try {
      resume(host, sys, image.resume);
    } catch (error) {
      if (error instanceof Orphaned) throw new Killed(SIG.SIGKILL);
      throw error;
    }
    return run();
  }
  let stackTop = 0;
  /**
   * After the program at `end`: the heap's room, the main stack, and the mappings. The stack is
   * not at the top, as on Linux: all below it must be memory, and little of it is used. A page
   * between the heap and it stays unmapped, for a stack that runs out to fault at.
   */
  const settle = (end: number, runsStack: boolean): void => {
    for (const size of stackRooms(host)) {
      for (const room of HEAP_ROOMS) {
        const bottom = pageUp(end + room) + PAGE;
        const top = bottom + size;
        if (!space.free(bottom, top) || !space.claim(bottom, top)) continue;
        space.assign(bottom, top, PROT.read | PROT.write | (runsStack ? PROT.exec : 0) | KIND.growsDown);
        stackTop = top;
        space.layout(end, bottom - PAGE, top + PAGE, top);
        return adoptLimits(host);
      }
    }
    throw new NotRunnable("no memory for the program's stack");
  };
  let loaded: Loaded;
  // The program's file, and then its interpreter's.
  const files: (Uint8Array | undefined)[] = [];
  const note = (file: Uint8Array | undefined): number => files.push(file);
  try {
    loaded = load(
      // The file itself: its name may be gone, or be of another file by now.
      readAll(sys, sys.nuriteo_program(), note),
      () => machine.bytes,
      space,
      (path) => readFile(sys, path, note),
      settle
    );
  } catch (error) {
    if (error instanceof NotRunnable) return refuse(error.message);
    if (error instanceof SyscallError && error.constructor === SyscallError) return refuse(error.message);
    throw error;
  }
  // A page is left above what is there: the last page of a mapping takes accesses a closer look
  // (elf/rights.ts), and the first frames of a program are among those it uses most.
  machine.setNumber(
    REG.sp,
    startStack(machine, stackTop - PAGE, image.argv, image.envp, loaded, sys, image.called ?? image.path)
  );
  [loaded.program, loaded.interpreter].forEach((parts, index) => {
    const path = files[index];
    if (path === undefined) return;
    for (const { start, end, offset, writable } of parts)
      noteFile(host, { path, start, end, offset, shared: false, changed: writable });
  });
  host.noteMemory();
  machine.pc = loaded.entry;
  return run();
};

/** `si_code` of a breakpoint and of an instruction that is not one. */
const TRAP_BRKPT = 1;
const ILL_ILLOPC = 1;

/** The last fault at a mapped page whose instruction was run again, and none. */
type Tried = { readonly at: bigint; readonly pc: number };
const NOT_TRIED: Tried = { at: -1n, pc: -1 };

/**
 * Alternates running instructions with answering system calls and delivering signals; ends only
 * by `exit`. With `jit` the instructions run translated where they can be.
 */
function execute(context: ProgramContext, host: ElfHost, jit: Jit | undefined): never {
  const { signals } = context;
  const { machine, perf } = host;
  let tried: Tried = NOT_TRIED;
  // A new program, and the child of a traced one, may stop before the first instruction.
  if (signals.pending || host.tracing.active) host.deliverSignals();
  for (;;) {
    const exit = jit === undefined ? machine.run(perf.budget) : jit.run(perf.budget);
    perf.ran();
    switch (exit) {
      case EXIT.budget:
        break;
      case EXIT.flush:
        host.space.invalidateCode();
        break;
      case EXIT.ecall:
        host.syscall();
        break;
      case EXIT.break:
        if (!host.trap(SIG.SIGTRAP, TRAP_BRKPT, BigInt(machine.pc))) throw new Killed(SIG.SIGTRAP);
        break;
      case EXIT.illegal:
        if (!host.trap(SIG.SIGILL, ILL_ILLOPC, BigInt(machine.pc))) throw new Killed(SIG.SIGILL);
        break;
      default: {
        const at = machine.fault;
        const addr = Number(at);
        if (host.mend(addr, rightOfFault(host, addr), false)) break;
        // Another thread may have mapped the page, or allowed the access, since this one looked:
        // asking takes the lock it did that under, so a second try sees it.
        if (host.mapped(addr, 1) && (at !== tried.at || machine.pc !== tried.pc)) {
          tried = { at, pc: machine.pc };
          break;
        }
        tried = NOT_TRIED;
        const [signal, code] = host.faultAt(addr);
        if (!host.trap(signal, code, at)) throw new Killed(signal);
        break;
      }
    }
    if (signals.pending) host.deliverSignals();
  }
}
