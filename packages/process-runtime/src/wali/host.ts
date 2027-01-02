// The WebAssembly Linux Interface (WALI) over the kernel's syscalls: what a program linked
// against wali-musl imports from the module `wali`. Each `SYS_<name>` import is the Linux
// syscall of that name with wasm32 pointers and 64-bit `long`; its result is the value or
// `-errno`. WALI's numbers, flags and `struct stat` are x86-64's, the kernel's are aarch64's, so
// the calls only x86-64 has (`open`, `stat`, `pipe`) are served by their `*at` forms and the
// layouts that differ are converted here. Memory mappings live in the wasm memory (./arena.ts).
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type {
  IoctlRequest,
  Rusage,
  Siginfo,
  SockAddr,
  SpawnAction,
  Stat,
  Sys,
  Timespec
} from "../../../protocol/src/sys/index.ts";
import { decodeSockaddr, encodeSockaddr } from "../../../protocol/src/sys/socket.ts";
import { Killed } from "../runner.ts";
import type { Signals } from "../signals.ts";
import { Arena, PAGE, pageUp } from "./arena.ts";

const { at: AT, open: O, signal: SIG, ioctl: IOCTL, mode: S } = SYSCALL_FLAGS;

/** What the WALI host needs of the process it runs in. */
export type WaliProcess = {
  readonly sys: Sys;
  readonly signals: Signals;
  readonly argv: readonly string[];
  readonly envp: readonly string[];
  /** Ends this thread, and with it the process when it is the only one; never returns. */
  readonly exit: (code: number) => never;
  /** Ends the process with `exit_group(code)`, whichever thread calls; never returns. */
  readonly exitGroup: (code: number) => never;
  /** Starts a thread of the process in a worker of its own; absent when the program cannot have one. */
  readonly startThread?: (thread: WaliThread) => void;
  /** Writes a line about the program on fd 2. */
  readonly report: (message: string) => void;
};

/** What the threads of a process have in common: the compiled module, its memory, the arena's state. */
export type WaliShared = {
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly arena: SharedArrayBuffer;
};

/**
 * What a new thread is started with. `arg` is libc's start argument, which holds the thread's
 * stack and TLS. The thread writes its task id to `started` (or -1 when it could not start) and
 * wakes the thread that waits there.
 */
export type WaliThread = WaliShared & {
  readonly kind: typeof WALI_THREAD;
  readonly arg: number;
  readonly started: SharedArrayBuffer;
};
export const WALI_THREAD = "wali-thread";
/** How long `pthread_create` waits for the thread's worker to load and report. */
const THREAD_START_MS = 30_000;
/** A blocked futex wait stops this often for a system call, which is where signals are taken. */
const FUTEX_SLICE_MS = 50;

/** A failure the host finds before the kernel is asked, as a Linux errno. */
class Fault {
  readonly errno: number;
  constructor(errno: number) {
    this.errno = errno;
  }
}
const fail = (errno: number): never => {
  throw new Fault(errno);
};

const PATH_MAX = 4096;
/**
 * The path libc is told the environment is in (`__get_init_envfile`). Nothing can exist under
 * `/dev/null`, so the name shadows no file; opening it gives a descriptor the host serves itself.
 */
const ENV_PATH = "/dev/null/wali-env";
const SIGSET_SIZE = 8;
/** `SOL_SOCKET`, `SO_ATTACH_FILTER`, and the size of a `struct sock_fprog` with a pointer of 32 bits. */
const SOL_SOCKET = 1;
const SO_ATTACH_FILTER = 26;
const SOCK_FPROG = 8;
const STAT_SIZE = 144;
const TIMESPEC_SIZE = 16;
const RUSAGE_SIZE = 144;
const UTS_FIELD = 65;
const KSIGACTION_SIZE = 24;
const POLLFD_SIZE = 8;
const IOVEC_SIZE = 8;
const IOV_MAX = 1024;
const SIGINFO_SIZE = 128;
/** `linux_dirent64` up to its name. */
const DIRENT_HEADER = 19;

// x86-64's values where they differ from the kernel's: O_DIRECTORY and O_DIRECT trade places, as
// do O_NOFOLLOW and O_LARGEFILE.
const OPEN_SWAPS: readonly (readonly [wali: number, kernel: number])[] = [
  [0o200000, O.O_DIRECTORY],
  [0o400000, O.O_NOFOLLOW],
  [0o040000, O.O_DIRECT],
  [0o100000, O.O_LARGEFILE]
];
const SWAPPED = OPEN_SWAPS.reduce((bits, [wali]) => bits | wali, 0);

function openFlagsIn(flags: number): number {
  return OPEN_SWAPS.reduce((out, [wali, kernel]) => ((flags & wali) === 0 ? out : out | kernel), flags & ~SWAPPED);
}
function openFlagsOut(flags: number): number {
  return OPEN_SWAPS.reduce((out, [wali, kernel]) => ((flags & kernel) === 0 ? out : out | wali), flags & ~SWAPPED);
}

const F_GETFL = 3;
const F_SETFL = 4;
const F_SETOWN_EX = 15;
const F_GETOWN_EX = 16;
const F_GETLK = 5;
const F_SETLKW = 7;
/** `struct flock`: two shorts, then 64-bit start and length, then the pid. */
const FLOCK_SIZE = 32;
const PROT_WRITE = 2;
const MAP_SHARED = 0x01;
const MAP_FIXED = 0x10;
const MAP_ANONYMOUS = 0x20;
const MREMAP_MAYMOVE = 1;
const MADV_DONTNEED = 4;
const SS_DISABLE = 2;
const FUTEX_CMD = 0x7f;
const FUTEX_WAIT = 0;
const FUTEX_WAKE = 1;
const FUTEX_REQUEUE = 3;
const FUTEX_CMP_REQUEUE = 4;
const FUTEX_WAIT_BITSET = 9;
const FUTEX_WAKE_BITSET = 10;
const FUTEX_CLOCK_REALTIME = 256;
/** `MAP_FAILED` is not a result here: a failed call returns `-errno` like any other. */

/** The `ioctl` requests the kernel takes, by number, with what the argument points at. */
const IOCTLS: ReadonlyMap<
  number,
  { readonly name: string; readonly dir: "in" | "out" | "none"; readonly size: number }
> = new Map(
  (
    [
      ["FIOCLEX", "none", 0],
      ["FIONCLEX", "none", 0],
      ["FIONBIO", "in", 4],
      ["FIONREAD", "out", 4],
      ["TCGETS", "out", 36],
      ["TCSETS", "in", 36],
      ["TCSETSW", "in", 36],
      ["TCSETSF", "in", 36],
      ["TIOCGWINSZ", "out", 8],
      ["TIOCSWINSZ", "in", 8],
      ["TIOCGPGRP", "out", 4],
      ["TIOCSPGRP", "in", 4],
      ["TIOCGSID", "out", 4]
    ] as const
  ).map(([name, dir, size]) => [IOCTL[name] >>> 0, { name, dir, size }])
);

/**
 * A signal's disposition as libc gave it. `handler` is an index into the function table, where
 * 1 is a function like any other: wali-musl's `SIG_IGN` is -2, and `SIG_DFL` is 0.
 */
type Action = { readonly handler: number; readonly flags: number; readonly mask: bigint };
const SIG_DFL = 0;
const SIG_IGN = 0xffff_fffe;
const DEFAULT_ACTION: Action = { handler: SIG_DFL, flags: 0, mask: 0n };

type Call = (host: Wali, args: readonly number[]) => number | undefined;

/**
 * What fork's child has done so far. The child is the parent's own instance until it calls
 * `execve` or `_exit`, so what it does to its descriptors, directory and signals is kept here
 * and given to the kernel's spawn call, which applies it in the new process.
 */
type Forked = {
  readonly actions: SpawnAction[];
  mask: bigint;
  /** Signals the child set back to their default action. */
  defaults: bigint;
  setsid: boolean;
  pgroup: number | undefined;
};

export class Wali {
  readonly #process: WaliProcess;
  readonly #sys: Sys;
  readonly #argv: readonly Uint8Array[];
  readonly #env: Uint8Array;
  readonly #actions = new Map<number, Action>();
  #memory: WebAssembly.Memory | undefined;
  #table: WebAssembly.Table | undefined;
  #arena: Arena | undefined;
  #bytes: Uint8Array | undefined;
  #view: DataView | undefined;
  #words: Int32Array | undefined;
  #module: WebAssembly.Module | undefined;
  /** The descriptor standing for the environment file while libc has it open. */
  #envFd: number | undefined;
  /** A page for the `siginfo_t` and `ucontext_t` a handler is given. */
  #scratch: number | undefined;

  constructor(process: WaliProcess) {
    const encoder = new TextEncoder();
    this.#process = process;
    this.#sys = process.sys;
    this.#argv = process.argv.map((arg) => encoder.encode(arg));
    this.#env = encoder.encode(process.envp.map((entry) => `${entry}\n`).join(""));
  }

  /**
   * Call once the module is instantiated; `table` is what a signal handler's number indexes.
   * `arena` is the state of the arena the process's first thread made, for any later thread.
   * `module` lets the program start threads, which needs its memory to be an imported shared one.
   */
  attach(
    memory: WebAssembly.Memory,
    table: WebAssembly.Table | undefined,
    arena?: SharedArrayBuffer,
    module?: WebAssembly.Module
  ): void {
    this.#memory = memory;
    this.#table = table;
    this.#module = module;
    this.#arena = new Arena(
      {
        size: () => this.#grown(Number.POSITIVE_INFINITY).byteLength,
        grow: (pages) => {
          try {
            memory.grow(pages);
            return true;
          } catch (error) {
            if (error instanceof RangeError) return false;
            throw error;
          }
        },
        zero: (start, end) => this.bytes(end).fill(0, start, end),
        move: (to, from, length) => this.bytes(Math.max(to, from) + length).copyWithin(to, from, from + length)
      },
      arena
    );
  }

  /** What a thread started now would share, or undefined when the program cannot have threads. */
  get shared(): WaliShared | undefined {
    if (this.#module === undefined || this.#memory === undefined) return undefined;
    return { module: this.#module, memory: this.#memory, arena: this.arena.state };
  }

  /**
   * The memory's buffer, holding the bytes up to `end` if the memory does. After another thread
   * grew a shared memory, `buffer` keeps its old length until the engine gets to telling this
   * thread; a growth by nothing has it told now.
   */
  #grown(end: number): ArrayBufferLike {
    const memory = this.#memory ?? fail(ERRNO.EFAULT);
    const buffer: ArrayBufferLike = memory.buffer;
    if (buffer.byteLength >= end || !(buffer instanceof SharedArrayBuffer)) return buffer;
    memory.grow(0);
    return memory.buffer;
  }

  /** The memory as 32-bit words up to `end` bytes at least, for futexes; undefined when the memory is not shared. */
  words(end: number): Int32Array | undefined {
    const buffer = this.#memory === undefined ? undefined : this.#grown(end);
    if (!(buffer instanceof SharedArrayBuffer)) return undefined;
    if (this.#words?.buffer !== buffer) this.#words = new Int32Array(buffer, 0, buffer.byteLength >>> 2);
    return this.#words;
  }

  get sys(): Sys {
    return this.#sys;
  }

  get process(): WaliProcess {
    return this.#process;
  }

  get arena(): Arena {
    return this.#arena ?? fail(ERRNO.ENOMEM);
  }

  /** The memory as bytes, up to `end` at least if there are as many; a view made before the memory grew covers only its old size. */
  bytes(end = 0): Uint8Array {
    const buffer = this.#grown(end);
    if (this.#bytes?.buffer !== buffer || this.#bytes.byteLength !== buffer.byteLength) {
      this.#bytes = new Uint8Array(buffer);
      this.#view = new DataView(buffer);
    }
    return this.#bytes;
  }

  view(): DataView {
    this.bytes();
    return this.#view ?? fail(ERRNO.EFAULT);
  }

  /** `length` bytes of the memory at `ptr`; `EFAULT` when they are not all inside it. */
  span(ptr: number, length: number): Uint8Array {
    const start = ptr >>> 0;
    const bytes = this.bytes(start + length);
    if (length < 0 || start + length > bytes.byteLength) return fail(ERRNO.EFAULT);
    return bytes.subarray(start, start + length);
  }

  /** A view over `length` bytes at `ptr`, zeroed first when `clear`. */
  fields(ptr: number, length: number, clear = false): DataView {
    const bytes = this.span(ptr, length);
    if (clear) bytes.fill(0);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /** The C string at `ptr`, without its NUL. */
  path(ptr: number): Uint8Array {
    const start = ptr >>> 0;
    // A path runs on to its NUL, which is at most this far.
    const bytes = this.bytes(start + PATH_MAX);
    if (start >= bytes.byteLength) return fail(ERRNO.EFAULT);
    const end = bytes.indexOf(0, start);
    if (end < 0) return fail(ERRNO.EFAULT);
    if (end - start >= PATH_MAX) return fail(ERRNO.ENAMETOOLONG);
    return bytes.subarray(start, end);
  }

  /** Argument `index` of the command line; `EINVAL` past its end. */
  argument(index: number): Uint8Array {
    return this.#argv[index] ?? fail(ERRNO.EINVAL);
  }

  isEnvPath(path: Uint8Array): boolean {
    if (path.byteLength !== ENV_PATH.length) return false;
    for (let at = 0; at < path.byteLength; at += 1) if (path[at] !== ENV_PATH.charCodeAt(at)) return false;
    return true;
  }

  get env(): Uint8Array {
    return this.#env;
  }

  get envFd(): number | undefined {
    return this.#envFd;
  }

  set envFd(fd: number | undefined) {
    this.#envFd = fd;
  }

  /** Copies `data` into the memory at `ptr`. */
  put(ptr: number, data: Uint8Array): void {
    this.span(ptr, data.byteLength).set(data);
  }

  /** Set between `fork` returning 0 and the child's `execve` or `_exit`. */
  forked: Forked | undefined;

  /** Starts the program fork's child became, with what the child did first, and ends the child. */
  spawnForked(path: Uint8Array | string, argv: readonly string[], envp: readonly string[]): number {
    const forked = this.forked ?? fail(ERRNO.ENOSYS);
    const pid = this.sys.nuriteo_spawn(AT.AT_FDCWD, path, {
      argv,
      envp,
      actions: forked.actions,
      sigmask: forked.mask,
      sigdefault: forked.defaults,
      ...(forked.pgroup === undefined ? {} : { pgroup: forked.pgroup }),
      ...(forked.setsid ? { setsid: true } : {})
    });
    this.forked = undefined;
    return pid;
  }

  action(signal: number): Action {
    const known = this.#actions.get(signal);
    if (known !== undefined) return known;
    // Nothing set here yet: the disposition is the one the process started with, and an
    // ignored signal stays ignored across a spawn.
    let action = DEFAULT_ACTION;
    try {
      const inherited = this.sys.rt_sigaction(signal, null, SIGSET_SIZE);
      if (inherited !== null && inherited.sa_handler === 1n) action = { ...DEFAULT_ACTION, handler: SIG_IGN };
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
    this.#actions.set(signal, action);
    return action;
  }

  /** Installs `action` for `signal` as the kernel's disposition and remembers it for `oldact`. */
  setAction(signal: number, action: Action): void {
    const { signals } = this.#process;
    if (action.handler === SIG_DFL) signals.reset(signal);
    else if (action.handler === SIG_IGN) signals.ignore(signal);
    else {
      signals.handle(signal, (taken, info) => this.#handle(action, taken, info), {
        restart: (action.flags & SIG.SA_RESTART) !== 0,
        once: (action.flags & SIG.SA_RESETHAND) !== 0,
        nodefer: (action.flags & SIG.SA_NODEFER) !== 0,
        mask: action.mask
      });
    }
    this.#actions.set(signal, action);
  }

  #handle(action: Action, signal: number, info: Siginfo): void {
    if ((action.flags & SIG.SA_RESETHAND) !== 0) this.#actions.delete(signal);
    const handler: unknown = this.#table?.get(action.handler);
    if (typeof handler !== "function") {
      // Without the table the handler cannot be reached, so the signal acts as if it had none.
      this.#process.report(`cannot run the handler of signal ${signal}: the module does not export its function table`);
      throw new Killed(signal);
    }
    if ((action.flags & SIG.SA_SIGINFO) === 0) {
      handler(signal);
      return;
    }
    this.#scratch ??= this.arena.map(PAGE);
    const at = this.#scratch;
    if (at === undefined) {
      handler(signal, 0, 0);
      return;
    }
    const fields = this.fields(at, PAGE, true);
    fields.setInt32(0, info.si_signo, true);
    fields.setInt32(4, info.si_errno, true);
    fields.setInt32(8, info.si_code, true);
    fields.setInt32(16, info.si_pid, true);
    fields.setUint32(20, info.si_uid, true);
    fields.setInt32(24, info.si_status, true);
    handler(signal, at, at + SIGINFO_SIZE);
  }
}

function writeTimespec(fields: DataView, at: number, sec: number, nsec: number): void {
  fields.setBigInt64(at, BigInt(sec), true);
  fields.setBigInt64(at + 8, BigInt(nsec), true);
}

function readTimespec(host: Wali, ptr: number): Timespec {
  const fields = host.fields(ptr, TIMESPEC_SIZE);
  return { tv_sec: Number(fields.getBigInt64(0, true)), tv_nsec: Number(fields.getBigInt64(8, true)) };
}

/** x86-64's `struct stat`, which is WALI's. */
function writeStat(host: Wali, ptr: number, stat: Stat): void {
  const fields = host.fields(ptr, STAT_SIZE, true);
  fields.setBigUint64(0, stat.st_dev, true);
  fields.setBigUint64(8, stat.st_ino, true);
  fields.setBigUint64(16, BigInt(stat.st_nlink), true);
  fields.setUint32(24, stat.st_mode, true);
  fields.setUint32(28, stat.st_uid, true);
  fields.setUint32(32, stat.st_gid, true);
  fields.setBigUint64(40, stat.st_rdev, true);
  fields.setBigInt64(48, BigInt(stat.st_size), true);
  fields.setBigInt64(56, BigInt(stat.st_blksize), true);
  fields.setBigInt64(64, BigInt(stat.st_blocks), true);
  writeTimespec(fields, 72, stat.st_atime, stat.st_atime_nsec);
  writeTimespec(fields, 88, stat.st_mtime, stat.st_mtime_nsec);
  writeTimespec(fields, 104, stat.st_ctime, stat.st_ctime_nsec);
}

/** What `fstat` says of the environment file: a regular file of the environment's size. */
function envStat(host: Wali): Stat {
  return {
    st_dev: 0n,
    st_ino: 0n,
    st_mode: S.S_IFREG | 0o400,
    st_nlink: 1,
    st_uid: host.sys.getuid(),
    st_gid: host.sys.getgid(),
    st_rdev: 0n,
    st_size: host.env.byteLength,
    st_blksize: PAGE,
    st_blocks: Math.ceil(host.env.byteLength / 512),
    st_atime: 0,
    st_atime_nsec: 0,
    st_mtime: 0,
    st_mtime_nsec: 0,
    st_ctime: 0,
    st_ctime_nsec: 0
  };
}

function writeRusage(host: Wali, ptr: number, usage: Rusage): void {
  const fields = host.fields(ptr, RUSAGE_SIZE, true);
  fields.setBigInt64(0, BigInt(usage.ru_utime_sec), true);
  fields.setBigInt64(8, BigInt(usage.ru_utime_usec), true);
  fields.setBigInt64(16, BigInt(usage.ru_stime_sec), true);
  fields.setBigInt64(24, BigInt(usage.ru_stime_usec), true);
  fields.setBigInt64(32, BigInt(usage.ru_maxrss), true);
}

function statAt(host: Wali, dirfd: number, pathPtr: number, statPtr: number, flags: number): number {
  const path = host.path(pathPtr);
  writeStat(host, statPtr, host.isEnvPath(path) ? envStat(host) : host.sys.newfstatat(dirfd, path, flags));
  return 0;
}

function openAt(host: Wali, dirfd: number, pathPtr: number, flags: number, mode: number): number {
  const path = host.path(pathPtr);
  if (!host.isEnvPath(path)) return host.sys.openat(dirfd, path, openFlagsIn(flags), mode);
  // A real descriptor holds the number, so `close` and the descriptor table need no special case.
  const fd = host.sys.openat(AT.AT_FDCWD, "/dev/null", O.O_RDONLY | O.O_CLOEXEC, 0);
  host.envFd = fd;
  return fd;
}

function accessAt(host: Wali, dirfd: number, pathPtr: number, mode: number): number {
  const path = host.path(pathPtr);
  if (!host.isEnvPath(path)) host.sys.faccessat(dirfd, path, mode);
  return 0;
}

function pipe(host: Wali, ptr: number, flags: number): number {
  const [read, write] = host.sys.pipe2(openFlagsIn(flags));
  const fields = host.fields(ptr, 8);
  fields.setInt32(0, read, true);
  fields.setInt32(4, write, true);
  return 0;
}

function iovecs(host: Wali, ptr: number, count: number): { readonly base: number; readonly length: number }[] {
  if (count < 0 || count > IOV_MAX) return fail(ERRNO.EINVAL);
  const fields = host.fields(ptr, count * IOVEC_SIZE);
  return Array.from({ length: count }, (_, index) => ({
    base: fields.getUint32(index * IOVEC_SIZE, true),
    length: fields.getUint32(index * IOVEC_SIZE + 4, true)
  }));
}

function readInto(
  host: Wali,
  vectors: readonly { base: number; length: number }[],
  parts: readonly Uint8Array[]
): number {
  let total = 0;
  parts.forEach((part, index) => {
    host.put(vectors[index]?.base ?? 0, part);
    total += part.byteLength;
  });
  return total;
}

function sigset(host: Wali, ptr: number, size: number): bigint | null {
  if (ptr === 0) return null;
  if (size !== SIGSET_SIZE) return fail(ERRNO.EINVAL);
  return host.fields(ptr, SIGSET_SIZE).getBigUint64(0, true);
}

function poll(host: Wali, ptr: number, count: number, timeout: Timespec | null, mask: bigint | null): number {
  const fields = host.fields(ptr, count * POLLFD_SIZE);
  const fds = Array.from({ length: count }, (_, index) => ({
    fd: fields.getInt32(index * POLLFD_SIZE, true),
    events: fields.getInt16(index * POLLFD_SIZE + 4, true),
    revents: 0
  }));
  const result = host.sys.ppoll(fds, timeout, mask);
  result.fds.forEach((fd, index) => fields.setInt16(index * POLLFD_SIZE + 6, fd.revents, true));
  return result.ready;
}

/** Loads `length` bytes of `fd` from `offset` into the mapping at `addr`; a short file leaves zeros. */
function loadFile(host: Wali, fd: number, offset: number, addr: number, length: number): void {
  if (fd === host.envFd) {
    host.put(addr, host.env.subarray(offset, offset + length));
    return;
  }
  for (let done = 0; done < length;) {
    const chunk = host.sys.pread64(fd, length - done, offset + done);
    if (chunk.byteLength === 0) return;
    host.put(addr + done, chunk);
    done += chunk.byteLength;
  }
}

function mmap(
  host: Wali,
  addr: number,
  length: number,
  prot: number,
  flags: number,
  fd: number,
  offset: number
): number {
  if (length === 0 || offset % PAGE !== 0) return fail(ERRNO.EINVAL);
  const anonymous = (flags & MAP_ANONYMOUS) !== 0;
  // A shared mapping of a file would have to write back to it; a private copy cannot.
  if (!anonymous && (flags & MAP_SHARED) !== 0 && (prot & PROT_WRITE) !== 0) return fail(ERRNO.ENODEV);
  if (!anonymous && fd !== host.envFd) host.sys.fstat(fd);
  let at: number | undefined;
  if ((flags & MAP_FIXED) === 0) at = host.arena.map(length);
  else if (host.arena.mapAt(addr >>> 0, length)) at = addr >>> 0;
  if (at === undefined) return fail(ERRNO.ENOMEM);
  if (!anonymous) loadFile(host, fd, offset, at, length);
  return at;
}

/** musl's file action commands and posix_spawn's attribute flags. */
const FDOP = { close: 1, dup2: 2, open: 3, chdir: 4, fchdir: 5 } as const;
const SPAWN = { setpgroup: 2, setsigdef: 4, setsigmask: 8, setsid: 128 } as const;

/** The strings of the null-terminated pointer array at `ptr`, as `argv` and `envp` are. */
function strings(host: Wali, ptr: number): string[] {
  const decoder = new TextDecoder();
  const found: string[] = [];
  for (let at = ptr >>> 0; ; at += 4) {
    const text = host.fields(at, 4).getUint32(0, true);
    if (text === 0) return found;
    // A copy: the memory is shared, and a decoder refuses a shared view.
    found.push(decoder.decode(host.path(text).slice()));
  }
}

/** The socket address at `ptr`; its layout is the kernel's. */
function readAddress(host: Wali, ptr: number, length: number): SockAddr {
  try {
    return decodeSockaddr(host.span(ptr, length >>> 0));
  } catch (error) {
    if (error instanceof RangeError) return fail(length >>> 0 < 2 ? ERRNO.EINVAL : ERRNO.EAFNOSUPPORT);
    throw error;
  }
}

/** Writes `addr` as far as the caller's room goes and its whole length to `*lengthPtr`, as Linux does. */
function writeAddress(host: Wali, ptr: number, lengthPtr: number, addr: SockAddr | null): void {
  if (ptr === 0 || lengthPtr === 0 || addr === null) return;
  const length = host.fields(lengthPtr, 4);
  const encoded = encodeSockaddr(addr);
  host.put(ptr, encoded.subarray(0, Math.min(encoded.byteLength, length.getUint32(0, true))));
  length.setUint32(0, encoded.byteLength, true);
}

/** The program that stands in for a fork child that ended without `execve`. */
const SHELL = "/bin/sh";

/**
 * Calls of fork's child that are kept for the new process instead of done to this one. Every
 * other call goes through as the parent's: reads and writes reach the same open files a real
 * child would share.
 */
const CHILD_CALLS: Readonly<Record<string, (host: Wali, forked: Forked, args: readonly number[]) => number>> = {
  close(_host, forked, [fd = 0]) {
    forked.actions.push({ kind: "close", fd });
    return 0;
  },
  dup2(_host, forked, [from = 0, to = 0]) {
    if (from !== to) forked.actions.push({ kind: "dup2", from, to });
    return to;
  },
  dup3(_host, forked, [from = 0, to = 0, flags = 0]) {
    if (from === to) return fail(ERRNO.EINVAL);
    // A close-on-exec copy would be gone by the time the program starts.
    if ((flags & O.O_CLOEXEC) === 0) forked.actions.push({ kind: "dup2", from, to });
    return to;
  },
  chdir(host, forked, [path = 0]) {
    forked.actions.push({ kind: "chdir", path: host.path(path).slice() });
    return 0;
  },
  fchdir(_host, forked, [fd = 0]) {
    forked.actions.push({ kind: "fchdir", fd });
    return 0;
  },
  setsid(host, forked) {
    forked.setsid = true;
    return host.sys.getpid();
  },
  setpgid(host, forked, [pid = 0, pgroup = 0]) {
    if (pid !== 0 && pid !== host.sys.getpid()) return fail(ERRNO.ESRCH);
    forked.pgroup = pgroup;
    return 0;
  },
  rt_sigprocmask(host, forked, [how = 0, set = 0, old = 0, size = 0]) {
    const change = sigset(host, set, size);
    if (old !== 0) host.fields(old, SIGSET_SIZE).setBigUint64(0, forked.mask, true);
    if (change === null) return 0;
    if (how === SIG.SIG_BLOCK) forked.mask |= change;
    else if (how === SIG.SIG_UNBLOCK) forked.mask &= ~change;
    else if (how === SIG.SIG_SETMASK) forked.mask = change;
    else return fail(ERRNO.EINVAL);
    return 0;
  },
  // A handler means nothing to the program that follows; only "default" outlives execve here.
  rt_sigaction(host, forked, [signal = 0, act = 0, old = 0, size = 0]) {
    if (size !== SIGSET_SIZE || signal < 1 || signal > 64) return fail(ERRNO.EINVAL);
    const before = host.action(signal);
    if (act !== 0 && host.fields(act, KSIGACTION_SIZE).getUint32(0, true) === SIG_DFL) {
      forked.defaults |= 1n << BigInt(signal - 1);
    }
    if (old !== 0) {
      const fields = host.fields(old, KSIGACTION_SIZE, true);
      fields.setUint32(0, before.handler, true);
      fields.setBigUint64(4, BigInt(before.flags >>> 0), true);
      fields.setBigUint64(16, before.mask, true);
    }
    return 0;
  }
};

const CALLS: Readonly<Record<string, Call>> = {
  read(host, [fd = 0, ptr = 0, count = 0]) {
    const into = host.span(ptr, count >>> 0);
    const data = host.sys.read(fd, into.byteLength);
    into.set(data);
    return data.byteLength;
  },
  write: (host, [fd = 0, ptr = 0, count = 0]) => host.sys.write(fd, host.span(ptr, count >>> 0)),
  pread64(host, [fd = 0, ptr = 0, count = 0, offset = 0]) {
    const into = host.span(ptr, count >>> 0);
    const data = host.sys.pread64(fd, into.byteLength, offset);
    into.set(data);
    return data.byteLength;
  },
  pwrite64: (host, [fd = 0, ptr = 0, count = 0, offset = 0]) =>
    host.sys.pwrite64(fd, host.span(ptr, count >>> 0), offset),
  readv(host, [fd = 0, ptr = 0, count = 0]) {
    const vectors = iovecs(host, ptr, count);
    for (const { base, length } of vectors) host.span(base, length);
    return readInto(
      host,
      vectors,
      host.sys.readv(
        fd,
        vectors.map(({ length }) => length)
      )
    );
  },
  writev: (host, [fd = 0, ptr = 0, count = 0]) =>
    host.sys.writev(
      fd,
      iovecs(host, ptr, count).map(({ base, length }) => host.span(base, length))
    ),
  open: (host, [path = 0, flags = 0, mode = 0]) => openAt(host, AT.AT_FDCWD, path, flags, mode),
  openat: (host, [dirfd = 0, path = 0, flags = 0, mode = 0]) => openAt(host, dirfd, path, flags, mode),
  close(host, [fd = 0]) {
    host.sys.close(fd);
    if (fd === host.envFd) host.envFd = undefined;
    return 0;
  },
  lseek: (host, [fd = 0, offset = 0, whence = 0]) => host.sys.lseek(fd, offset, whence),
  dup: (host, [fd = 0]) => host.sys.dup(fd),
  dup2(host, [from = 0, to = 0]) {
    // dup3 refuses equal descriptors, where dup2 returns the descriptor if it is open.
    if (from !== to) return host.sys.dup3(from, to, 0);
    host.sys.fcntl(from, F_GETFL, 0);
    return to;
  },
  dup3: (host, [from = 0, to = 0, flags = 0]) => host.sys.dup3(from, to, openFlagsIn(flags)),
  pipe: (host, [ptr = 0]) => pipe(host, ptr, 0),
  pipe2: (host, [ptr = 0, flags = 0]) => pipe(host, ptr, flags),
  fcntl(host, [fd = 0, cmd = 0, arg = 0]) {
    if (cmd === F_SETFL) return host.sys.fcntl(fd, cmd, openFlagsIn(arg));
    if (cmd >= F_GETLK && cmd <= F_SETLKW) {
      // Record locks take a pointer where the kernel's fcntl takes a number, so they have a
      // call of their own. The lock's layout and constants are the kernel's.
      const fields = new DataView(host.span(arg, FLOCK_SIZE).slice().buffer);
      const found = host.sys.nuriteo_fcntl_lock(fd, cmd, {
        l_type: fields.getInt16(0, true),
        l_whence: fields.getInt16(2, true),
        l_start: Number(fields.getBigInt64(8, true)),
        l_len: Number(fields.getBigInt64(16, true)),
        l_pid: 0
      });
      if (cmd !== F_GETLK) return 0;
      fields.setInt16(0, found.l_type, true);
      fields.setInt16(2, found.l_whence, true);
      fields.setBigInt64(8, BigInt(found.l_start), true);
      fields.setBigInt64(16, BigInt(found.l_len), true);
      fields.setInt32(24, found.l_pid, true);
      host.put(arg, new Uint8Array(fields.buffer));
      return 0;
    }
    // These take a pointer too, where the kernel's have the owner in the number.
    if (cmd === F_SETOWN_EX || cmd === F_GETOWN_EX) return -ERRNO.EINVAL;
    const result = host.sys.fcntl(fd, cmd, arg);
    return cmd === F_GETFL ? openFlagsOut(result) : result;
  },
  ioctl(host, [fd = 0, request = 0, ptr = 0]) {
    const known = IOCTLS.get(request >>> 0);
    if (known === undefined) return fail(ERRNO.ENOTTY);
    // The names are the kernel's own; the tuple's shape follows `dir`, which the type cannot see.
    const call = known.dir === "in" ? [known.name, host.span(ptr, known.size)] : ([known.name] as readonly unknown[]);
    const out = host.sys.ioctl(fd, ...(call as unknown as IoctlRequest));
    if (known.dir === "out") host.put(ptr, out.subarray(0, known.size));
    return 0;
  },
  // The kernel has the descriptor form only.
  truncate(host, [path = 0, length = 0]) {
    const fd = host.sys.openat(AT.AT_FDCWD, host.path(path), O.O_WRONLY | O.O_CLOEXEC, 0);
    try {
      host.sys.ftruncate(fd, length);
    } finally {
      host.sys.close(fd);
    }
    return 0;
  },
  ftruncate(host, [fd = 0, length = 0]) {
    host.sys.ftruncate(fd, length);
    return 0;
  },
  fsync(host, [fd = 0]) {
    host.sys.fsync(fd);
    return 0;
  },
  fdatasync(host, [fd = 0]) {
    host.sys.fdatasync(fd);
    return 0;
  },

  stat: (host, [path = 0, ptr = 0]) => statAt(host, AT.AT_FDCWD, path, ptr, 0),
  lstat: (host, [path = 0, ptr = 0]) => statAt(host, AT.AT_FDCWD, path, ptr, AT.AT_SYMLINK_NOFOLLOW),
  newfstatat: (host, [dirfd = 0, path = 0, ptr = 0, flags = 0]) => statAt(host, dirfd, path, ptr, flags),
  fstat(host, [fd = 0, ptr = 0]) {
    writeStat(host, ptr, fd === host.envFd ? envStat(host) : host.sys.fstat(fd));
    return 0;
  },
  access: (host, [path = 0, mode = 0]) => accessAt(host, AT.AT_FDCWD, path, mode),
  faccessat: (host, [dirfd = 0, path = 0, mode = 0]) => accessAt(host, dirfd, path, mode),
  getcwd(host, [ptr = 0, size = 0]) {
    const cwd = host.sys.getcwd_bytes(size >>> 0);
    const into = host.span(ptr, cwd.byteLength + 1);
    into.set(cwd);
    into[cwd.byteLength] = 0;
    return cwd.byteLength + 1;
  },
  chdir(host, [path = 0]) {
    host.sys.chdir(host.path(path));
    return 0;
  },
  fchdir(host, [fd = 0]) {
    host.sys.fchdir(fd);
    return 0;
  },
  mkdir(host, [path = 0, mode = 0]) {
    host.sys.mkdirat(AT.AT_FDCWD, host.path(path), mode);
    return 0;
  },
  mkdirat(host, [dirfd = 0, path = 0, mode = 0]) {
    host.sys.mkdirat(dirfd, host.path(path), mode);
    return 0;
  },
  unlink(host, [path = 0]) {
    host.sys.unlinkat(AT.AT_FDCWD, host.path(path), 0);
    return 0;
  },
  rmdir(host, [path = 0]) {
    host.sys.unlinkat(AT.AT_FDCWD, host.path(path), AT.AT_REMOVEDIR);
    return 0;
  },
  unlinkat(host, [dirfd = 0, path = 0, flags = 0]) {
    host.sys.unlinkat(dirfd, host.path(path), flags);
    return 0;
  },
  rename(host, [from = 0, to = 0]) {
    host.sys.renameat2(AT.AT_FDCWD, host.path(from), AT.AT_FDCWD, host.path(to), 0);
    return 0;
  },
  renameat(host, [fromDir = 0, from = 0, toDir = 0, to = 0]) {
    host.sys.renameat2(fromDir, host.path(from), toDir, host.path(to), 0);
    return 0;
  },
  renameat2(host, [fromDir = 0, from = 0, toDir = 0, to = 0, flags = 0]) {
    host.sys.renameat2(fromDir, host.path(from), toDir, host.path(to), flags);
    return 0;
  },
  link(host, [from = 0, to = 0]) {
    host.sys.linkat(AT.AT_FDCWD, host.path(from), AT.AT_FDCWD, host.path(to), 0);
    return 0;
  },
  linkat(host, [fromDir = 0, from = 0, toDir = 0, to = 0, flags = 0]) {
    host.sys.linkat(fromDir, host.path(from), toDir, host.path(to), flags);
    return 0;
  },
  symlink(host, [target = 0, link = 0]) {
    host.sys.symlinkat(host.path(target), AT.AT_FDCWD, host.path(link));
    return 0;
  },
  symlinkat(host, [target = 0, dirfd = 0, link = 0]) {
    host.sys.symlinkat(host.path(target), dirfd, host.path(link));
    return 0;
  },
  readlink(host, [path = 0, ptr = 0, size = 0]) {
    const target = host.sys.readlinkat(AT.AT_FDCWD, host.path(path), host.span(ptr, size >>> 0).byteLength);
    host.put(ptr, target);
    return target.byteLength;
  },
  readlinkat(host, [dirfd = 0, path = 0, ptr = 0, size = 0]) {
    const target = host.sys.readlinkat(dirfd, host.path(path), host.span(ptr, size >>> 0).byteLength);
    host.put(ptr, target);
    return target.byteLength;
  },
  chmod(host, [path = 0, mode = 0]) {
    host.sys.fchmodat(AT.AT_FDCWD, host.path(path), mode);
    return 0;
  },
  fchmod(host, [fd = 0, mode = 0]) {
    host.sys.fchmod(fd, mode);
    return 0;
  },
  fchmodat(host, [dirfd = 0, path = 0, mode = 0]) {
    host.sys.fchmodat(dirfd, host.path(path), mode);
    return 0;
  },
  chown(host, [path = 0, owner = 0, group = 0]) {
    host.sys.fchownat(AT.AT_FDCWD, host.path(path), owner, group, 0);
    return 0;
  },
  lchown(host, [path = 0, owner = 0, group = 0]) {
    host.sys.fchownat(AT.AT_FDCWD, host.path(path), owner, group, AT.AT_SYMLINK_NOFOLLOW);
    return 0;
  },
  fchown(host, [fd = 0, owner = 0, group = 0]) {
    host.sys.fchown(fd, owner, group);
    return 0;
  },
  fchownat(host, [dirfd = 0, path = 0, owner = 0, group = 0, flags = 0]) {
    host.sys.fchownat(dirfd, host.path(path), owner, group, flags);
    return 0;
  },
  utimensat(host, [dirfd = 0, path = 0, times = 0, flags = 0]) {
    const pair = times === 0 ? null : ([readTimespec(host, times), readTimespec(host, times + TIMESPEC_SIZE)] as const);
    host.sys.utimensat(dirfd, path === 0 ? null : host.path(path), pair, flags);
    return 0;
  },
  getdents64(host, [fd = 0, ptr = 0, count = 0]) {
    const into = host.span(ptr, count >>> 0);
    const fields = new DataView(into.buffer, into.byteOffset, into.byteLength);
    let at = 0;
    // The kernel's records have this layout and fit in `count`, so each keeps its length.
    for (const entry of host.sys.getdents64(fd, into.byteLength)) {
      into.fill(0, at, at + entry.d_reclen);
      fields.setBigUint64(at, entry.d_ino, true);
      fields.setBigInt64(at + 8, BigInt(entry.d_off), true);
      fields.setUint16(at + 16, entry.d_reclen, true);
      fields.setUint8(at + 18, entry.d_type);
      into.set(entry.d_name_bytes, at + DIRENT_HEADER);
      at += entry.d_reclen;
    }
    return at;
  },
  umask: (host, [mask = 0]) => host.sys.umask(mask),

  clock_gettime(host, [clock = 0, ptr = 0]) {
    const time = host.sys.clock_gettime(clock);
    writeTimespec(host.fields(ptr, TIMESPEC_SIZE), 0, time.tv_sec, time.tv_nsec);
    return 0;
  },
  clock_getres(host, [clock = 0, ptr = 0]) {
    const time = host.sys.clock_getres(clock);
    if (ptr !== 0) writeTimespec(host.fields(ptr, TIMESPEC_SIZE), 0, time.tv_sec, time.tv_nsec);
    return 0;
  },
  gettimeofday(host, [tv = 0, tz = 0]) {
    const now = host.sys.gettimeofday();
    if (tv !== 0) writeTimespec(host.fields(tv, TIMESPEC_SIZE), 0, now.tv.tv_sec, now.tv.tv_usec);
    if (tz !== 0) {
      const fields = host.fields(tz, 8);
      fields.setInt32(0, now.tz.tz_minuteswest, true);
      fields.setInt32(4, now.tz.tz_dsttime, true);
    }
    return 0;
  },
  nanosleep(host, [req = 0]) {
    host.sys.nanosleep(readTimespec(host, req));
    return 0;
  },
  clock_nanosleep(host, [clock = 0, flags = 0, req = 0]) {
    host.sys.clock_nanosleep(clock, flags, readTimespec(host, req));
    return 0;
  },

  getpid: (host) => host.sys.getpid(),
  getppid: (host) => host.sys.getppid(),
  gettid: (host) => host.sys.gettid(),
  getuid: (host) => host.sys.getuid(),
  geteuid: (host) => host.sys.geteuid(),
  getgid: (host) => host.sys.getgid(),
  getegid: (host) => host.sys.getegid(),
  getpgid: (host, [pid = 0]) => host.sys.getpgid(pid),
  getsid: (host, [pid = 0]) => host.sys.getsid(pid),
  setsid: (host) => host.sys.setsid(),
  setpgid(host, [pid = 0, pgid = 0]) {
    host.sys.setpgid(pid, pgid);
    return 0;
  },
  // There are no threads to clear the address for; the result is the thread id, as on Linux.
  set_tid_address: (host) => host.sys.set_tid_address(),
  set_robust_list: () => 0,
  sched_yield: () => 0,
  uname(host, [ptr = 0]) {
    const names = host.sys.uname();
    const into = host.span(ptr, UTS_FIELD * 6);
    into.fill(0);
    const encoder = new TextEncoder();
    [names.sysname, names.nodename, names.release, names.version, names.machine, names.domainname].forEach(
      (name, index) => into.set(encoder.encode(name).subarray(0, UTS_FIELD - 1), index * UTS_FIELD)
    );
    return 0;
  },
  getrlimit(host, [resource = 0, ptr = 0]) {
    const limit = host.sys.getrlimit(resource);
    const fields = host.fields(ptr, 16);
    fields.setBigUint64(0, limit.rlim_cur, true);
    fields.setBigUint64(8, limit.rlim_max, true);
    return 0;
  },
  prlimit64(host, [pid = 0, resource = 0, next = 0, old = 0]) {
    const fields = next === 0 ? undefined : host.fields(next, 16);
    const limit = host.sys.prlimit64(
      pid,
      resource,
      fields === undefined ? null : { rlim_cur: fields.getBigUint64(0, true), rlim_max: fields.getBigUint64(8, true) }
    );
    if (old !== 0) {
      const out = host.fields(old, 16);
      out.setBigUint64(0, limit.rlim_cur, true);
      out.setBigUint64(8, limit.rlim_max, true);
    }
    return 0;
  },
  getrandom(host, [ptr = 0, count = 0, flags = 0]) {
    const into = host.span(ptr, count >>> 0);
    const data = host.sys.getrandom(into.byteLength, flags);
    into.set(data);
    return data.byteLength;
  },
  sched_getaffinity(host, [pid = 0, size = 0, ptr = 0]) {
    const into = host.span(ptr, size >>> 0);
    const mask = host.sys.sched_getaffinity(pid, into.byteLength);
    into.set(mask);
    return mask.byteLength;
  },
  exit: (host, [code = 0]) => host.process.exit(code),
  exit_group: (host, [code = 0]) => host.process.exitGroup(code),
  kill(host, [pid = 0, signal = 0]) {
    host.sys.kill(pid, signal);
    return 0;
  },
  tkill(host, [tid = 0, signal = 0]) {
    host.sys.tkill(tid, signal);
    return 0;
  },
  tgkill(host, [tgid = 0, tid = 0, signal = 0]) {
    host.sys.tgkill(tgid, tid, signal);
    return 0;
  },
  // fork, as the sysroot's libc has it (tooling/wali/wali-musl-fork.patch): fork returns 0 at
  // once and the "child" runs on in this instance; its execve or _exit starts a real process.
  nuriteo_fork(host) {
    if (host.forked !== undefined) return fail(ERRNO.EAGAIN);
    host.forked = {
      actions: [],
      mask: host.sys.rt_sigprocmask(SIG.SIG_BLOCK, null),
      defaults: 0n,
      setsid: false,
      pgroup: undefined
    };
    return 0;
  },
  // In the child, a process that ends with `code` takes its place; the parent waits for that one.
  nuriteo_fork_exit(host, [code = 0]) {
    if (host.forked === undefined) return 0;
    host.forked.actions.length = 0;
    return host.spawnForked(SHELL, ["sh", "-c", `exit ${code & 0xff}`], []);
  },
  execve: (host, [path = 0, argv = 0, envp = 0]) =>
    host.spawnForked(host.path(path).slice(), strings(host, argv), strings(host, envp)),
  // Not a Linux call: the sysroot's posix_spawn (tooling/wali/wali-musl-spawn.patch) imports it,
  // because a wasm instance cannot be cloned for fork. The flags are posix_spawn's.
  nuriteo_spawn(host, [path = 0, argv = 0, envp = 0, action = 0, flags = 0, pgroup = 0, mask = 0, def = 0]) {
    const actions: SpawnAction[] = [];
    // musl's `struct fdop`, oldest first by `prev`: next, prev, cmd, fd, srcfd, oflag, mode, path[].
    for (let at = action >>> 0; at !== 0;) {
      const op = host.fields(at, 28);
      const fd = op.getInt32(12, true);
      const command = op.getInt32(8, true);
      if (command === FDOP.close) actions.push({ kind: "close", fd });
      else if (command === FDOP.dup2) actions.push({ kind: "dup2", from: op.getInt32(16, true), to: fd });
      else if (command === FDOP.open) {
        const opened = host.path(at + 28).slice();
        actions.push({
          kind: "open",
          fd,
          path: opened,
          flags: openFlagsIn(op.getInt32(20, true)),
          mode: op.getUint32(24, true)
        });
      } else if (command === FDOP.chdir) actions.push({ kind: "chdir", path: host.path(at + 28).slice() });
      else if (command === FDOP.fchdir) actions.push({ kind: "fchdir", fd });
      else return fail(ERRNO.EINVAL);
      at = op.getUint32(4, true);
    }
    const signals = (ptr: number): bigint => host.fields(ptr, 8).getBigUint64(0, true);
    return host.sys.nuriteo_spawn(AT.AT_FDCWD, host.path(path).slice(), {
      argv: strings(host, argv),
      envp: strings(host, envp),
      actions,
      ...((flags & SPAWN.setpgroup) !== 0 ? { pgroup } : {}),
      ...((flags & SPAWN.setsid) !== 0 ? { setsid: true } : {}),
      ...((flags & SPAWN.setsigmask) !== 0 && mask !== 0 ? { sigmask: signals(mask) } : {}),
      ...((flags & SPAWN.setsigdef) !== 0 && def !== 0 ? { sigdefault: signals(def) } : {})
    });
  },
  wait4(host, [pid = 0, status = 0, options = 0, usage = 0]) {
    const waited = host.sys.wait4(pid, options);
    if (status !== 0 && waited.wstatus !== null) host.fields(status, 4).setInt32(0, waited.wstatus, true);
    if (usage !== 0 && waited.rusage !== null) writeRusage(host, usage, waited.rusage);
    return waited.pid;
  },

  // malloc asks for the break first and maps pages when it will not move, so the break never moves.
  brk: (host) => host.arena.base,
  mmap: (host, [addr = 0, length = 0, prot = 0, flags = 0, fd = 0, offset = 0]) =>
    mmap(host, addr, length >>> 0, prot, flags, fd, offset),
  munmap(host, [addr = 0, length = 0]) {
    if (length === 0 || !host.arena.unmap(addr >>> 0, length >>> 0)) return fail(ERRNO.EINVAL);
    return 0;
  },
  mremap(host, [addr = 0, oldLength = 0, newLength = 0, flags = 0]) {
    const moved = host.arena.remap(addr >>> 0, oldLength >>> 0, newLength >>> 0, (flags & MREMAP_MAYMOVE) !== 0);
    return moved ?? fail(ERRNO.ENOMEM);
  },
  // Every page of a wasm memory is readable and writable; there is nothing to change.
  mprotect: () => 0,
  msync: () => 0,
  madvise(host, [addr = 0, length = 0, advice = 0]) {
    if (advice === MADV_DONTNEED && host.arena.owns(addr >>> 0, length >>> 0)) {
      const end = (addr >>> 0) + pageUp(length >>> 0);
      host.bytes(end).fill(0, addr >>> 0, end);
    }
    return 0;
  },

  rt_sigaction(host, [signal = 0, act = 0, old = 0, size = 0]) {
    if (size !== SIGSET_SIZE) return fail(ERRNO.EINVAL);
    const before = host.action(signal);
    if (act !== 0) {
      const fields = host.fields(act, KSIGACTION_SIZE);
      host.setAction(signal, {
        handler: fields.getUint32(0, true),
        flags: Number(BigInt.asIntN(32, fields.getBigUint64(4, true))),
        mask: fields.getBigUint64(16, true)
      });
    } else if (signal < 1 || signal > 64) return fail(ERRNO.EINVAL);
    if (old !== 0) {
      const fields = host.fields(old, KSIGACTION_SIZE, true);
      fields.setUint32(0, before.handler, true);
      fields.setBigUint64(4, BigInt(before.flags >>> 0), true);
      fields.setBigUint64(16, before.mask, true);
    }
    return 0;
  },
  rt_sigprocmask(host, [how = 0, set = 0, old = 0, size = 0]) {
    const before = host.sys.rt_sigprocmask(how, sigset(host, set, size));
    if (old !== 0) host.fields(old, SIGSET_SIZE).setBigUint64(0, before, true);
    return 0;
  },
  rt_sigpending(host, [ptr = 0]) {
    host.fields(ptr, SIGSET_SIZE).setBigUint64(0, host.sys.rt_sigpending(), true);
    return 0;
  },
  rt_sigsuspend(host, [mask = 0, size = 0]) {
    host.sys.rt_sigsuspend(sigset(host, mask, size));
    return 0;
  },
  // Handlers run on the program's stack as plain calls, so there is no frame to return from
  // and no other stack to run them on.
  rt_sigreturn: () => 0,
  sigaltstack(host, [, old = 0]) {
    if (old !== 0) host.fields(old, 12, true).setInt32(4, SS_DISABLE, true);
    return 0;
  },

  poll: (host, [ptr = 0, count = 0, timeout = 0]) =>
    poll(
      host,
      ptr,
      count,
      timeout < 0 ? null : { tv_sec: Math.floor(timeout / 1000), tv_nsec: (timeout % 1000) * 1_000_000 },
      null
    ),
  ppoll: (host, [ptr = 0, count = 0, timeout = 0, mask = 0, size = 0]) =>
    poll(host, ptr, count, timeout === 0 ? null : readTimespec(host, timeout), sigset(host, mask, size)),

  socket: (host, [domain = 0, type = 0, protocol = 0]) => host.sys.socket(domain, type, protocol),
  socketpair(host, [domain = 0, type = 0, protocol = 0, ptr = 0]) {
    const fields = host.fields(ptr, 8);
    const [first, second] = host.sys.socketpair(domain, type, protocol);
    fields.setInt32(0, first, true);
    fields.setInt32(4, second, true);
    return 0;
  },
  bind(host, [fd = 0, addr = 0, length = 0]) {
    host.sys.bind(fd, readAddress(host, addr, length));
    return 0;
  },
  connect(host, [fd = 0, addr = 0, length = 0]) {
    host.sys.connect(fd, readAddress(host, addr, length));
    return 0;
  },
  listen(host, [fd = 0, backlog = 0]) {
    host.sys.listen(fd, backlog);
    return 0;
  },
  accept(host, [fd = 0, addr = 0, length = 0]) {
    const accepted = host.sys.accept(fd);
    writeAddress(host, addr, length, accepted.addr);
    return accepted.fd;
  },
  accept4(host, [fd = 0, addr = 0, length = 0, flags = 0]) {
    const accepted = host.sys.accept4(fd, flags);
    writeAddress(host, addr, length, accepted.addr);
    return accepted.fd;
  },
  getsockname(host, [fd = 0, addr = 0, length = 0]) {
    writeAddress(host, addr, length, host.sys.getsockname(fd));
    return 0;
  },
  getpeername(host, [fd = 0, addr = 0, length = 0]) {
    writeAddress(host, addr, length, host.sys.getpeername(fd));
    return 0;
  },
  sendto: (host, [fd = 0, ptr = 0, count = 0, flags = 0, addr = 0, length = 0]) =>
    host.sys.sendto(fd, host.span(ptr, count >>> 0), flags, addr === 0 ? null : readAddress(host, addr, length)),
  recvfrom(host, [fd = 0, ptr = 0, count = 0, flags = 0, addr = 0, length = 0]) {
    const into = host.span(ptr, count >>> 0);
    const received = host.sys.recvfrom(fd, into.byteLength, flags);
    into.set(received.buf);
    writeAddress(host, addr, length, received.src_addr);
    return received.buf.byteLength;
  },
  setsockopt(host, [fd = 0, level = 0, name = 0, value = 0, length = 0]) {
    let option = host.span(value, length >>> 0);
    // The kernel takes the instructions of a filter, which the struct says the number and place of.
    if (level === SOL_SOCKET && name === SO_ATTACH_FILTER) {
      const filter = length === SOCK_FPROG ? host.fields(value, SOCK_FPROG) : undefined;
      option =
        filter === undefined ? new Uint8Array(0) : host.span(filter.getUint32(4, true), filter.getUint16(0, true) * 8);
    }
    host.sys.setsockopt(fd, level, name, option);
    return 0;
  },
  getsockopt(host, [fd = 0, level = 0, name = 0, value = 0, lengthPtr = 0]) {
    const length = host.fields(lengthPtr, 4);
    const option = host.sys.getsockopt(fd, level, name, host.span(value, length.getUint32(0, true)).byteLength);
    host.put(value, option);
    length.setUint32(0, option.byteLength, true);
    return 0;
  },
  shutdown(host, [fd = 0, how = 0]) {
    host.sys.shutdown(fd, how);
    return 0;
  },

  // One thread: nothing else can change the word or wake a waiter, so a wait that would block
  // can only end by its timeout or by a signal.
  futex(host, [addr = 0, op = 0, value = 0, timeout = 0, , value3 = 0]) {
    const command = op & FUTEX_CMD;
    const words = host.words((addr >>> 0) + 4);
    const index = (addr >>> 0) / 4;
    if (!Number.isInteger(index)) return fail(ERRNO.EINVAL);
    if (words === undefined || index >= words.length) {
      // A memory that is not shared has one thread: nothing can wake a wait or be woken.
      if (command !== FUTEX_WAIT && command !== FUTEX_WAIT_BITSET) return 0;
      if (host.fields(addr, 4).getInt32(0, true) !== value) return fail(ERRNO.EAGAIN);
      if (timeout === 0) {
        host.sys.rt_sigsuspend(null);
        return fail(ERRNO.EINTR);
      }
      if (command === FUTEX_WAIT) host.sys.nanosleep(readTimespec(host, timeout));
      else host.sys.clock_nanosleep(SYSCALL_FLAGS.clock.CLOCK_MONOTONIC, 1, readTimespec(host, timeout));
      return fail(ERRNO.ETIMEDOUT);
    }
    if (command === FUTEX_WAKE || command === FUTEX_WAKE_BITSET) return Atomics.notify(words, index, value >>> 0);
    if (command === FUTEX_REQUEUE || command === FUTEX_CMP_REQUEUE) {
      if (command === FUTEX_CMP_REQUEUE && Atomics.load(words, index) !== value3) return fail(ERRNO.EAGAIN);
      // The waiters that should move to the other futex are woken instead; each finds what it
      // waited for still held and waits again, which a futex waiter must be ready for.
      return Atomics.notify(words, index);
    }
    if (command !== FUTEX_WAIT && command !== FUTEX_WAIT_BITSET) return fail(ERRNO.ENOSYS);
    if (Atomics.load(words, index) !== value) return fail(ERRNO.EAGAIN);
    // FUTEX_WAIT's time is a length, FUTEX_WAIT_BITSET's a point on the clock the flag names.
    let left = Number.POSITIVE_INFINITY;
    if (timeout !== 0) {
      const { tv_sec: seconds, tv_nsec: nanos } = readTimespec(host, timeout);
      left = Number(seconds) * 1000 + Number(nanos) / 1e6;
      if (command === FUTEX_WAIT_BITSET) {
        const clock =
          (op & FUTEX_CLOCK_REALTIME) !== 0 ? SYSCALL_FLAGS.clock.CLOCK_REALTIME : SYSCALL_FLAGS.clock.CLOCK_MONOTONIC;
        const now = host.sys.clock_gettime(clock);
        left -= Number(now.tv_sec) * 1000 + Number(now.tv_nsec) / 1e6;
      }
    }
    for (;;) {
      if (left <= 0) return fail(ERRNO.ETIMEDOUT);
      const slice = Math.min(left, FUTEX_SLICE_MS);
      if (Atomics.wait(words, index, value, slice) !== "timed-out") return 0;
      left -= slice;
      // A system call, so that a signal sent meanwhile is taken and a kill ends the wait.
      host.sys.getpid();
    }
  }
};

/** The names after `SYS_` this host serves; any other syscall answers `ENOSYS`. */
export const WALI_SYSCALLS: ReadonlySet<string> = new Set(Object.keys(CALLS));

type Aux = (host: Wali, args: readonly number[]) => number | undefined;

const unsupported =
  (what: string): Aux =>
  (host) => {
    host.process.report(`${what} is not supported`);
    throw new Killed(SIG.SIGABRT);
  };

const AUX: Readonly<Record<string, Aux>> = {
  __init: () => 0,
  __deinit: () => 0,
  __proc_exit: (host, [code = 0]) => host.process.exitGroup(code),
  __cl_get_argc: (host) => host.process.argv.length,
  __cl_get_argv_len: (host, [index = 0]) => host.argument(index).byteLength,
  __cl_copy_argv(host, [ptr = 0, index = 0]) {
    const arg = host.argument(index);
    const into = host.span(ptr, arg.byteLength + 1);
    into.set(arg);
    into[arg.byteLength] = 0;
    return arg.byteLength;
  },
  /** Names the file libc reads the environment from; 0 says there is none. */
  __get_init_envfile(host, [ptr = 0, size = 0]) {
    if (host.env.byteLength === 0 || size <= ENV_PATH.length) return 0;
    const into = host.span(ptr, ENV_PATH.length + 1);
    into.set(new TextEncoder().encode(ENV_PATH));
    into[ENV_PATH.length] = 0;
    return 1;
  },
  // A thread is a second instance of the module on the same memory, in a worker of its own.
  // libc passes its start function, which every instance exports by name, and the argument.
  __wasm_thread_spawn(host, [, arg = 0]) {
    const { shared } = host;
    const { startThread } = host.process;
    if (shared === undefined || startThread === undefined) return -ERRNO.EAGAIN;
    const started = new SharedArrayBuffer(4);
    const cell = new Int32Array(started);
    startThread({ kind: WALI_THREAD, ...shared, arg, started });
    // The worker loads without this thread's help, so waiting here gives libc the real task id.
    if (Atomics.wait(cell, 0, 0, THREAD_START_MS) === "timed-out") return -ERRNO.EAGAIN;
    const tid = Atomics.load(cell, 0);
    return tid > 0 ? tid : -ERRNO.EAGAIN;
  },
  // The first return of setjmp; the second needs the stack longjmp would unwind to.
  setjmp: () => 0,
  _setjmp: () => 0,
  sigsetjmp: () => 0,
  __sigsetjmp: () => 0,
  longjmp: unsupported("longjmp"),
  _longjmp: unsupported("longjmp"),
  siglongjmp: unsupported("siglongjmp"),
  // libc names these as a handler's return address; nothing ever calls them.
  __restore: () => 0,
  __restore_rt: () => 0
};

type Import = (...args: readonly (number | bigint)[]) => number | bigint | undefined;

const EXACT = BigInt(Number.MAX_SAFE_INTEGER);
/**
 * An argument as a number. A 64-bit one past what a number holds is not an offset or a length:
 * it is an `int` a variadic libc function (`fcntl`, `ioctl`) read as a `long`, whose upper half
 * is whatever lay next on the stack. Its lower half is the argument.
 */
function argument(value: number | bigint): number {
  if (typeof value === "number") return value;
  return value > EXACT || value < -EXACT ? Number(BigInt.asIntN(32, value)) : Number(value);
}

/** The import `wali.<name>`, or undefined when the host has nothing by that name. */
export function waliImport(host: Wali, name: string): Import | undefined {
  const aux = AUX[name];
  if (aux !== undefined) return (...args) => aux(host, args.map(argument));
  if (!name.startsWith("SYS_")) return undefined;
  const call = CALLS[name.slice(4)];
  if (call === undefined) return () => BigInt(-ERRNO.ENOSYS);
  const inChild = CHILD_CALLS[name.slice(4)];
  return (...args) => {
    try {
      const forked = inChild === undefined ? undefined : host.forked;
      if (forked !== undefined && inChild !== undefined) return BigInt(inChild(host, forked, args.map(argument)));
      return BigInt(call(host, args.map(argument)) ?? 0);
    } catch (error) {
      if (error instanceof Fault) return BigInt(-error.errno);
      if (error instanceof SyscallError) return BigInt(-error.errno);
      throw error;
    }
  };
}
