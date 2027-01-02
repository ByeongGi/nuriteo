/**
 * The Linux system call interface of a riscv64 program, on the kernel's. riscv64 uses the same
 * generic call table and structure layouts as the kernel's aarch64, so most calls go through
 * as they are: a pointer argument becomes the bytes it points at, and what the kernel writes
 * goes back into the guest's memory. What differs is listed where it is handled: a few `open`
 * flags, `struct sigaction`, and everything about the address space, which is the runner's.
 */
import { FrameError, SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import type { FrameArg } from "../../../protocol/src/kernel-channel/index.ts";
import {
  inout,
  input,
  iovecIn,
  iovecOut,
  msghdrIn,
  msghdrOut,
  output
} from "../../../protocol/src/kernel-channel/frame.ts";
import type { CallResult } from "../../../protocol/src/kernel-channel/client-slot.ts";
import { ERRNO, SYSCALL_FLAGS, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import { syncSys } from "../../../protocol/src/sys/index.ts";
import type { SyncInvoker, Sys } from "../../../protocol/src/sys/index.ts";
import { dirty, fork, type ChildAsked } from "./fork.ts";
import type { Cloned } from "./fork.ts";
import type { FileMapping } from "./files.ts";
import { bringFrames, mapFrames } from "./packet.ts";
import { Perf, mapRecords } from "./perf.ts";
import { awaitVfork, type Borrowed } from "./vfork.ts";
import { MAPPED, changedFiles, filesOf, forgetFiles, noteFile, pathOf, tellMapped } from "./files.ts";
import { CPU_STATE, HART_BLOCK, REG, VECTOR_STATE, VECTORS, VLENB } from "./machine.ts";
import { GUARD, KIND, PROT, RIGHT } from "./rights.ts";
import {
  fileBehind,
  mapFar,
  mapShared,
  onlyReads,
  refreshShared,
  copyBehind,
  releaseShared,
  unmapFar,
  type Far,
  segmentAt,
  syncAllShared,
  syncShared
} from "./shared.ts";
import {
  cutShort,
  OWN_DETAILS,
  OWN_MEMORY,
  OWN_PAGES,
  ownMemory,
  POINT,
  processVm,
  ptrace,
  RESTART,
  restarts,
  Tracing
} from "./trace.ts";
import { FILE_BEHIND, inWindow, Window, WINDOW, WINDOW_SIZE } from "./window.ts";
import { MonotonicClock } from "./clock.ts";
import type { Machine } from "./machine.ts";
import { PAGE, pageDown, pageUp } from "./space.ts";
import { PAGEMAP_SCAN, scanPages } from "./pagemap.ts";
import type { Space } from "./space.ts";
import {
  awaitPage,
  dropWatched,
  forgetWatched,
  losesWatched,
  moveWatched,
  rightOfFault,
  USERFAULT_IOCTLS,
  userfaultRequest,
  wouldAllow
} from "./userfault.ts";
import { ioUringEnter, ioUringRegister, ioUringSetup, mapRing } from "./uring.ts";
import type { Ring } from "./uring.ts";
import { ANY_BIT, PI } from "./waiters.ts";
import type { Wait, Waiters } from "./waiters.ts";

const { at: AT, open: O, signal: SIG, ioctl: IOCTL } = SYSCALL_FLAGS;

/** What the host needs of the process it runs in. */
export type ElfProcess = {
  /** The kernel's calls, without signal delivery: the host delivers signals to the guest itself. */
  readonly raw: SyncInvoker;
  /** Ends this thread, and the process when it is the first one; never returns. */
  readonly exit: (code: number) => never;
  /** Ends the process with `exit_group(code)`, whichever thread calls; never returns. */
  readonly exitGroup: (code: number) => never;
  /** Whether this is a thread the process started, not its first. */
  readonly thread: boolean;
  /** Whether a signal waits to be taken. */
  readonly pending: () => boolean;
  /** Starts a thread of the process in a worker of its own. */
  readonly startThread: (thread: ElfThread) => void;
  /** The memory the processes of the machine share (elf/window.ts), when the host has one. */
  readonly arena?: WebAssembly.Memory | undefined;
};

/**
 * What a new thread is started with: the memory and the state of the address space it shares,
 * and the block `Machine.spawn` put its registers in. The thread writes its task id to
 * `started` (or -1 when it could not start) and wakes the thread that waits there.
 */
export type ElfThread = {
  readonly kind: typeof ELF_THREAD;
  readonly memory: WebAssembly.Memory;
  readonly base: number;
  readonly limit: number;
  readonly space: SharedArrayBuffer;
  readonly block: number;
  /** Where the thread writes its id before it runs (`CLONE_PARENT_SETTID`, `CLONE_CHILD_SETTID`), or 0. */
  readonly setTid: readonly number[];
  /** Where the thread writes 0 and wakes a futex when it ends (`CLONE_CHILD_CLEARTID`), or 0. */
  readonly clearTid: number;
  readonly trampoline: number;
  /** Whether the thread that made it is traced: this one may be too. */
  readonly traced: boolean;
  readonly started: SharedArrayBuffer;
};
export const ELF_THREAD = "elf-thread";
/** How long `clone` waits for the thread's worker to load and report. */
const THREAD_START_MS = 30_000;
/**
 * A blocked futex wait stops this often to see whether a signal came, so a signal for a thread
 * that waits reaches it within this time: a cancelled thread is expected to notice well inside
 * 30 ms. A stop costs a few microseconds, a hundred times a second for each waiting thread.
 */
const FUTEX_SLICE_MS = 10;
/** How long a futex wait sleeps at first, before it does what a long one needs. */
const QUICK_WAIT_MS = 2;

/** A call that fails without reaching the kernel. */
export class Fault {
  readonly errno: number;
  constructor(errno: number) {
    this.errno = errno;
  }
}

const fail = (errno: number): never => {
  throw new Fault(errno);
};

/** Bytes one frame carries; buffers are cut to what is left of it. */
export const ROOM = 1 << 19;
/** The most one call moves (`MAX_RW_COUNT`). */
const COUNT_MAX = 0x7fff_f000;
const PATH_MAX = 4096;
export const IOV_MAX = 1024;
export const IOVEC_SIZE = 16;
export const SIGSET_SIZE = 8;
export const SOCKADDR_ROOM = 128;
const POLLFD_SIZE = 8;
const RLIMIT_NOFILE = 7;
export const MSGHDR_SIZE = 56;
const UTS_FIELD = 65;
const RUSAGE_SIZE = 144;
/** `struct mq_attr` and `struct sigevent`. */
const MQ_ATTR = 64;
const SIGEVENT_SIZE = 64;
const MACHINE = "riscv64";

// riscv64 has the generic values where aarch64, which the kernel follows, has its own:
// O_DIRECTORY and O_DIRECT trade places, as do O_NOFOLLOW and O_LARGEFILE.
const OPEN_SWAPS: readonly (readonly [guest: number, kernel: number])[] = [
  [0o200000, O.O_DIRECTORY],
  [0o400000, O.O_NOFOLLOW],
  [0o040000, O.O_DIRECT],
  [0o100000, O.O_LARGEFILE]
];
const SWAPPED = OPEN_SWAPS.reduce((bits, [guest]) => bits | guest, 0);

function openFlagsIn(flags: number): number {
  return OPEN_SWAPS.reduce((out, [guest, kernel]) => ((flags & guest) === 0 ? out : out | kernel), flags & ~SWAPPED);
}

function openFlagsOut(flags: number): number {
  return OPEN_SWAPS.reduce((out, [guest, kernel]) => ((flags & kernel) === 0 ? out : out | guest), flags & ~SWAPPED);
}

const F_GETFL = 3;
const F_SETFL = 4;
const F_SETOWN_EX = 15;
const F_GETOWN_EX = 16;
const F_GETLK = 5;
const F_SETLKW = 7;
/** The record locks an open file description owns: `F_OFD_GETLK` to `F_OFD_SETLKW`. */
const F_OFD_GETLK = 36;
const F_OFD_SETLKW = 38;
const FLOCK_SIZE = 32;
/** Taken and without effect on riscv64: memory for atomic operations. */
const PROT_SEM = 8;
/** `mprotect` from the start of the mapping that grows down, or to the end of one that grows up. */
const PROT_GROWSDOWN = 0x0100_0000;
const PROT_GROWSUP = 0x0200_0000;
const MAP_SHARED = 0x01;
const MAP_FIXED = 0x10;
const MAP_ANONYMOUS = 0x20;
const MAP_GROWSDOWN = 0x100;
const MAP_FIXED_NOREPLACE = 0x10_0000;
const MREMAP_MAYMOVE = 1;
const MADV = {
  DONTNEED: 4,
  FREE: 8,
  REMOVE: 9,
  DONTFORK: 10,
  DONTDUMP: 16,
  DODUMP: 17,
  WIPEONFORK: 18,
  KEEPONFORK: 19,
  DONTNEED_LOCKED: 24
} as const;
const FUTEX_CMD = 0x7f;
const FUTEX_WAIT = 0;
const FUTEX_WAKE = 1;
const FUTEX_REQUEUE = 3;
const FUTEX_CMP_REQUEUE = 4;
const FUTEX_WAKE_OP = 5;
const FUTEX_LOCK_PI = 6;
const FUTEX_UNLOCK_PI = 7;
const FUTEX_TRYLOCK_PI = 8;
/** The word of a priority-inheritance or robust futex: its owner's task id and two marks. */
const FUTEX_TID = 0x3fff_ffff;
const FUTEX_OWNER_DIED = 0x4000_0000;
const FUTEX_WAITERS = 0x8000_0000 | 0;
/** `struct robust_list_head`: the first entry, the offset of the word from an entry, the entry being changed. */
const ROBUST_HEAD = 24;
/** The most entries of a robust list the kernel walks (`ROBUST_LIST_LIMIT`). */
const ROBUST_LIMIT = 2048;
const FUTEX_WAIT_BITSET = 9;
const FUTEX_WAKE_BITSET = 10;
const FUTEX_CLOCK_REALTIME = 256;
/** `FUTEX_PRIVATE_FLAG`: the futex is one of this process alone. */
const FUTEX_PRIVATE = 128;
/**
 * What a table of waiters knows the futex at `addr` by: the window's has its own (elf/waiters.ts).
 * A futex is a multiple of four, so the low bits are free: a wait that says it is private and a
 * wake that does not are of two futexes, as on Linux.
 */
const futexKey = (addr: number, shared = true): number => (inWindow(addr) ? addr - WINDOW : addr) | (shared ? 1 : 0);
/** `FUTEX_WAKE_OP`: what it does to the second word, and how it then compares what was there. */
const FUTEX_OPS: readonly ((old: number, arg: number) => number)[] = [
  (_, arg) => arg,
  (old, arg) => old + arg,
  (old, arg) => old | arg,
  (old, arg) => old & ~arg,
  (old, arg) => old ^ arg
];
const FUTEX_COMPARES: readonly ((old: number, arg: number) => boolean)[] = [
  (old, arg) => old === arg,
  (old, arg) => old !== arg,
  (old, arg) => old < arg,
  (old, arg) => old <= arg,
  (old, arg) => old > arg,
  (old, arg) => old >= arg
];
const CLOCK_REALTIME = 0;
const CLOCK_MONOTONIC = 1;
const PR_GET_PDEATHSIG = 2;
const PR_GET_CHILD_SUBREAPER = 37;
/** `TASK_COMM_LEN`: the bytes of a thread's name and its zero byte. */
const COMM_SIZE = 16;
const PR_SET_SECCOMP = 22;
const SECCOMP_MODE_STRICT = 1;
const SECCOMP_MODE_FILTER = 2;
const SECCOMP_SET_MODE_FILTER = 1;
const SECCOMP_GET_ACTION_AVAIL = 2;
/** `BPF_MAXINSNS`: the most instructions a filter holds. */
const SECCOMP_MAX_PROGRAM = 4096;
/** Every `SECCOMP_FILTER_FLAG_*` there is; the kernel refuses some of them. */
const SECCOMP_FILTER_FLAGS = 0x3f;
/** `SECCOMP_RET_*`: the action is the high half of a verdict and its data the low. */
const SECCOMP_RET_ACTION = 0xffff_0000;
const SECCOMP_RET_ERRNO = 0x0005_0000;
const SECCOMP_RET_ALLOW = 0x7fff_0000;
const SECCOMP_RET_DATA = 0xffff;
/** `sizeof(struct seccomp_data)`, and `AUDIT_ARCH_RISCV64` in its `arch`. */
const SECCOMP_DATA = 64;
const AUDIT_ARCH_RISCV64 = 0xc000_00f3;
/** What `#screen` answers for a call that is not made and whose registers stay as they are. */
const TRAPPED = Symbol("trapped");
/** `si_code`: of an address with nothing mapped and of a page that may not be used so, of an address that is no multiple and of one past the end of a file, and of a signal the kernel sends for a reason of its own. */
const SEGV_MAPERR = 1;
const SEGV_ACCERR = 2;
const BUS_ADRALN = 1;
const BUS_ADRERR = 2;
const SI_KERNEL = 0x80;
/** The major opcode of `lr`, `sc` and the `amo` instructions. */
const OPCODE_ATOMIC = 0x2f;
const SS_ONSTACK = 1;
const SS_DISABLE = 2;
const SS_AUTODISARM = 1 << 31;
const MINSIGSTKSZ = 2048;
const POLLIN = 1;
const POLLPRI = 2;
const POLLOUT = 4;
const POLLERR = 8;
const POLLHUP = 16;
const POLLNVAL = 32;
const FD_SETSIZE = 1024;
const CLONE_VM = 0x100;
const CLONE_FS = 0x200;
const CLONE_SIGHAND = 0x800;
const CLONE_PIDFD = 0x1000;
const CLONE_VFORK = 0x4000;
const CLONE_THREAD = 0x1_0000;
const CLONE_NEWNS = 0x2_0000;
const CLONE_SETTLS = 0x8_0000;
const CLONE_PARENT_SETTID = 0x10_0000;
const CLONE_CHILD_CLEARTID = 0x20_0000;
const CLONE_CHILD_SETTID = 0x100_0000;
const CLONE_PARENT = 0x8000;
const CLONE_DETACHED = 0x40_0000;
/** The low byte of `clone`'s flags: the signal the parent is sent when the child ends. */
const CSIGNAL = 0xff;
/** One of `clone3` only: in the flags of `clone` it is part of the signal. */
const CLONE_NEWTIME = 0x80;
/** CLONE_NEWNS, NEWCGROUP, NEWUTS, NEWIPC, NEWUSER, NEWPID and NEWNET, and the one for time. */
const CLONE_NAMESPACES = CLONE_NEWNS | 0x7e00_0000 | CLONE_NEWTIME;
/** Those of `clone3` past the 32 bits of `clone`, which bit operations do not see. */
const CLONE_CLEAR_SIGHAND = 2 ** 32;
const CLONE_INTO_CGROUP = 2 ** 33;
const CLONE3_FLAGS = 1n << 34n;
const NO_TIDS = new Uint8Array(0);
const RLIMIT_STACK = 3;
/** Strings an `execve` may pass, as Linux's `MAX_ARG_STRINGS` bounds them far above any real use. */
const MAX_STRINGS = 1 << 18;
/** `MAX_ARG_STRLEN`: the longest string of a new program, with its NUL. */
const MAX_ARG_STRLEN = 1 << 17;
/** And all of them, whatever the stack: three quarters of the usual 8 MiB. */
const MAX_ARGS = 6 << 20;

/** `struct sigaction` as riscv64 has it: no restorer. The kernel's has one at 16, then the mask. */
const GUEST_SIGACTION = 24;
const KERNEL_SIGACTION = 32;

/** The signal frame: a `siginfo_t`, then a `ucontext_t` as riscv64 Linux lays it out. */
const SIGINFO_SIZE = 128;
const UC = { stack: 16, sigmask: 40, regs: 176, fp: 432, reserved: 948, more: 952, size: 960 } as const;
const FRAME_SIZE = SIGINFO_SIZE + UC.size;
/**
 * What follows in the frame of a thread that has used the vector registers: in the place of the
 * eight bytes that end the `ucontext_t`, which are zero then and after it, a magic number and the
 * size of all this; five numbers, the address of the registers, and they.
 */
const SC_V = { magic: 0x5346_5457, state: 8, vlenb: 40, datap: 48, registers: 56, size: 568 } as const;
/** The most a signal takes of the stack it is delivered on, in whole 16 bytes: `AT_MINSIGSTKSZ`. */
export const SIGNAL_FRAME = FRAME_SIZE + SC_V.size + 8;
/** What the handler says when `nuriteo_sigtake` has no signal. */
const OWED = { trace: 1, cut: 2, count: 4, perf: 8, stale: 16 } as const;
/** `nuriteo_sigtake`'s reply: the handler, its flags and the mask to restore, then the siginfo. */
const TAKEN = { handler: 0, flags: 8, mask: 16, info: 32, size: 160 } as const;

/** The `ioctl` requests the kernel takes, with what the argument is. */
const IOCTL_SHAPES = [
  ["FIOCLEX", "none", 0],
  ["FIONCLEX", "none", 0],
  ["FIONBIO", "in", 4],
  ["FIOASYNC", "in", 4],
  ["FIONREAD", "out", 4],
  ["FIOQSIZE", "out", 8],
  ["FIOSETOWN", "in", 4],
  ["SIOCSPGRP", "in", 4],
  ["FIOGETOWN", "out", 4],
  ["SIOCGPGRP", "out", 4],
  ["SIOCGSTAMP", "out", 16],
  ["SIOCGSTAMPNS", "out", 16],
  ["TCGETS", "out", 36],
  ["TCSETS", "in", 36],
  ["TCSETSW", "in", 36],
  ["TCSETSF", "in", 36],
  ["TCGETS2", "out", 44],
  ["TCSETS2", "in", 44],
  ["TCSETSW2", "in", 44],
  ["TCSETSF2", "in", 44],
  ["TIOCGWINSZ", "out", 8],
  ["TIOCSWINSZ", "in", 8],
  ["TIOCGPGRP", "out", 4],
  ["TIOCSPGRP", "in", 4],
  ["TIOCGSID", "out", 4],
  ["TIOCGPTN", "out", 4],
  ["TIOCSPTLCK", "in", 4],
  ["TIOCOUTQ", "out", 4],
  ["TIOCSCTTY", "value", 0],
  ["TIOCNOTTY", "none", 0],
  ["USERFAULTFD_IOC_NEW", "value", 0],
  ["FUSE_DEV_IOC_CLONE", "in", 4],
  ["TIOCGPTPEER", "value", 0],
  ["TCSBRKP", "value", 0],
  ["TIOCSBRK", "none", 0],
  ["TIOCCBRK", "none", 0],
  ["TIOCEXCL", "none", 0],
  ["TIOCNXCL", "none", 0],
  ["TIOCGEXCL", "out", 4],
  ["TIOCSTI", "in", 1],
  ["TIOCPKT", "in", 4],
  ["TIOCGPKT", "out", 4],
  ["TIOCGPTLCK", "out", 4],
  ["TIOCSIG", "value", 0],
  ["TIOCGETD", "out", 4],
  ["TIOCSETD", "in", 4],
  ["TIOCGDEV", "out", 4],
  ["TIOCVHANGUP", "none", 0],
  ["TIOCCONS", "none", 0],
  ["TCFLSH", "value", 0],
  ["TCSBRK", "value", 0],
  ["TCXONC", "value", 0],
  ["PERF_EVENT_IOC_ENABLE", "value", 0],
  ["PERF_EVENT_IOC_DISABLE", "value", 0],
  ["PERF_EVENT_IOC_REFRESH", "value", 0],
  ["PERF_EVENT_IOC_RESET", "value", 0],
  ["PERF_EVENT_IOC_PERIOD", "in", 8],
  ["PERF_EVENT_IOC_SET_OUTPUT", "value", 0],
  ["PERF_EVENT_IOC_PAUSE_OUTPUT", "value", 0],
  ["PERF_EVENT_IOC_ID", "out", 8],
  ["LOOP_SET_FD", "value", 0],
  ["LOOP_CLR_FD", "none", 0],
  ["LOOP_SET_STATUS64", "in", 232],
  ["LOOP_GET_STATUS64", "out", 232],
  ["LOOP_CONFIGURE", "in", 304],
  ["LOOP_CTL_GET_FREE", "none", 0],
  ["BLKROGET", "out", 4],
  ["BLKGETSIZE", "out", 8],
  ["BLKSSZGET", "out", 4],
  ["BLKGETSIZE64", "out", 8],
  ["LOOP_CHANGE_FD", "value", 0],
  ["BLKRASET", "value", 0],
  ["BLKRAGET", "out", 8],
  ["LOOP_SET_CAPACITY", "none", 0],
  ["LOOP_SET_DIRECT_IO", "value", 0],
  ["LOOP_SET_BLOCK_SIZE", "value", 0],
  ["BLKROSET", "in", 4],
  ["BLKFLSBUF", "none", 0],
  ["BLKDISCARD", "in", 16],
  ["BLKIOMIN", "out", 4],
  ["BLKIOOPT", "out", 4],
  ["BLKALIGNOFF", "out", 4],
  ["BLKPBSZGET", "out", 4],
  ["BLKDISCARDZEROES", "out", 4],
  ["BLKROTATIONAL", "out", 2],
  ["BLKZEROOUT", "in", 16],
  ["BLKBSZGET", "out", 4],
  ["BLKBSZSET", "in", 4],
  ["NS_GET_USERNS", "none", 0],
  ["NS_GET_PARENT", "none", 0],
  ["NS_GET_NSTYPE", "none", 0],
  ["NS_GET_OWNER_UID", "out", 4],
  ["NS_GET_MNTNS_ID", "out", 8],
  ["FS_IOC_GETFLAGS", "out", 4],
  ["FS_IOC_SETFLAGS", "in", 4],
  ["FS_IOC_FSGETXATTR", "out", 28],
  ["FS_IOC_FSSETXATTR", "in", 28],
  ["RNDGETENTCNT", "out", 4],
  ["TUNSETIFF", "in", 40],
  ["TUNGETIFF", "out", 40],
  ["TUNGETFEATURES", "out", 4],
  ["TUNSETPERSIST", "value", 0],
  ["TUNSETOWNER", "value", 0],
  ["TUNSETGROUP", "value", 0],
  ["TUNSETOFFLOAD", "value", 0],
  ["SIOCSIFHWADDR", "in", 40],
  ["SIOCADDRT", "in", 120],
  ["SIOCDELRT", "in", 120],
  // Of a socket of IPv6; that of another names its interface as `NETDEVICE` does.
  ["SIOCSIFADDR", "in", 24],
  ["SIOCDIFADDR", "in", 24]
] as const;

const IOCTLS: ReadonlyMap<number, { readonly dir: "in" | "out" | "value" | "none"; readonly size: number }> = new Map(
  IOCTL_SHAPES.map(([name, dir, size]) => [IOCTL[name] >>> 0, { dir, size }])
);

/**
 * The `SIOCGIF` and `SIOCSIF` requests of a socket. Their argument is a `struct ifreq` the
 * kernel reads the interface from, with what to set, and writes its answer to, or for
 * `SIOCGIFCONF` a `struct ifconf` that points at room for one `ifreq` an interface.
 */
const NETDEVICE = {
  SIOCGIFNAME: 0x8910,
  SIOCGIFCONF: 0x8912,
  SIOCGIFFLAGS: 0x8913,
  SIOCSIFFLAGS: 0x8914,
  SIOCGIFADDR: 0x8915,
  SIOCSIFADDR: 0x8916,
  SIOCGIFBRDADDR: 0x8919,
  SIOCGIFNETMASK: 0x891b,
  SIOCSIFNETMASK: 0x891c,
  SIOCGIFMTU: 0x8921,
  SIOCSIFMTU: 0x8922,
  SIOCGIFHWADDR: 0x8927,
  SIOCGIFINDEX: 0x8933,
  SIOCGIFTXQLEN: 0x8942,
  SIOCSIFTXQLEN: 0x8943
} as const;
const NETDEVICES: ReadonlySet<number> = new Set(Object.values(NETDEVICE));
/**
 * `struct ifreq`: a name of `IFNAMSIZ` bytes and a union, whose first word is the index, or for
 * a `struct sockaddr_in` has the IPv4 address after it.
 */
const IFREQ = { size: 40, name: 16, address: 20 } as const;
const SIOCETHTOOL = 0x8946;
const SIOCDEVPRIVATE = 0x89f0;
const ETHTOOL_GLINK = 0xa;
/** In the first byte of the flags of an interface. */
const IFF_RUNNING = 0x40;
const SOL_PACKET = 263;
const PACKET_HDRLEN = 11;
/** `struct ifconf`: the bytes of room, and after padding the address of the room. */
const IFCONF = { size: 16, length: 0, buffer: 8 } as const;
/** `struct rtentry`, and where the address of the name of the interface is in it. */
const RTENTRY = { size: 120, device: 88 } as const;
/** More interfaces than a machine here has. */
const IFREQS = 16;

/**
 * The requests for the terminal settings in the `struct termio` of System V, whose flags are
 * the low halves of those of `struct termios` and which has fewer special characters.
 */
const TERMIO = {
  TCGETA: 0x5405,
  TCSETA: 0x5406,
  TCSETAW: 0x5407,
  TCSETAF: 0x5408
} as const;
const TERMIOS: ReadonlySet<number> = new Set(Object.values(TERMIO));
const TERMIO_SIZE = 18;
const TERMIOS_SIZE = 36;
/** Where the line discipline is in each; the special characters, 8 of them, follow it. */
const TERMIO_LINE = 8;
const TERMIOS_LINE = 16;

/** The names of the `ioctl` requests a program can make, for the table of what is supported. */
export const ELF_IOCTLS: readonly string[] = [
  ...IOCTL_SHAPES.map(([name]) => name),
  ...Object.keys(NETDEVICE),
  ...Object.keys(TERMIO),
  ...USERFAULT_IOCTLS.values(),
  "PAGEMAP_SCAN"
];

/** How an output is copied back: all of it, the first `ret` units, all when `ret` is positive, or in sequence up to `ret` bytes. */
/** With "next", as many as the output after it says, which is a number. */
export type Written = "all" | "ret" | "pos" | "seq" | "next";
export type Out = {
  readonly addr: number;
  readonly length: number;
  readonly written: Written;
  readonly unit: number;
  /** The runner fills memory the program has: what the program may do with it does not matter. */
  readonly filling?: true;
};

/** A length: fixed, or `unit` bytes for each of what another argument counts, which is `EINVAL` above `most`. */
type Size = number | { readonly arg: number; readonly unit?: number; readonly most?: number };

/**
 * What an argument is. `i`, `u` and `l` are an `int`, an `unsigned` and a `long`; a path is a C
 * string, `path?` one that may be null. The rest point at memory the kernel reads, writes, or both.
 */
type Kind =
  | "i"
  | "u"
  | "l"
  | "path"
  | "path?"
  | { readonly in: Size; readonly nullable?: true }
  | { readonly out: Size; readonly written?: Written; readonly nullable?: true }
  | { readonly inout: Size }
  | { readonly iov: "in" | "out"; readonly count: number };

export type Call = (host: ElfHost) => number | undefined;

/** A kernel call that was planned and not made: `ElfHost.plan`. */
export type Planned = { readonly nr: number; readonly args: readonly FrameArg[]; readonly outs: readonly Out[] };
/** Thrown to leave a call once the kernel call it would make is known. */
const PLANNED = Symbol("planned");

export class ElfHost {
  readonly machine: Machine;
  readonly space: Space;
  readonly #process: ElfProcess;
  /** The kernel's calls with typed arguments, for the calls made up of several. */
  readonly sys: Sys;
  /** The memory this process shares with others. */
  readonly window: Window;
  /** What this thread tells the kernel while it is traced. */
  readonly tracing: Tracing;
  /** What this thread does for the events of `perf_event_open`. */
  readonly perf: Perf;
  readonly clock: MonotonicClock;
  /** How the call that is to be made again was cut short, or 0. */
  #restart = 0;
  /** The milliseconds a sleep or a futex wait that was cut short had left, for when it is made again. */
  waitLeft: number | undefined;
  /** The alternate signal stack: its base, size and whether it is disabled. */
  #altstack = { sp: 0, size: 0, disabled: true };
  /** A page holding the code a handler returns to, which calls `rt_sigreturn`. */
  #trampoline = 0;
  /** Where this thread's end is announced: `set_tid_address`, or `clone`'s `CLONE_CHILD_CLEARTID`. */
  clearTid = 0;
  /** `set_robust_list`: the head of the list of the robust futexes this thread holds, or 0; the kernel has it too, for others. */
  robustList = 0;
  /** This thread's task id, once asked. */
  #tid = 0;
  #task = 0;
  /** The calls the kernel lacks that this thread was already told of. */
  readonly #reported = new Set<number>();
  /** The block of a thread's hart, to give back when it ends; 0 for the first thread. */
  block = 0;

  /**
   * A mapping `[address, length]` that is this thread's host's and not the program's: a fork
   * does not copy it, and it goes when the thread does.
   */
  scratch: readonly [number, number] | undefined;
  /** Its place among the threads that translate (`Space.joinTranslators`). */
  translator: number | undefined;

  /** The io_urings this thread has used, by descriptor: where their memory is. */
  readonly rings = new Map<number, Ring>();

  /** Set while `plan` runs a call: the kernel call it would make is kept here and not made. */
  #planned: Planned | null | undefined;

  constructor(machine: Machine, space: Space, process: ElfProcess) {
    this.machine = machine;
    this.space = space;
    this.#process = process;
    this.sys = syncSys(process.raw);
    this.window = new Window(process.arena, this);
    this.tracing = new Tracing(this);
    this.perf = new Perf(this);
    this.clock = new MonotonicClock(space);
  }

  get altstack(): { readonly sp: number; readonly size: number; readonly disabled: boolean } {
    return this.#altstack;
  }

  set altstack(stack: { readonly sp: number; readonly size: number; readonly disabled: boolean }) {
    this.#altstack = { ...stack };
  }

  /** What the child of a `vfork` that shares its memory has for its parent (elf/vfork.ts). */
  borrowed: Borrowed | undefined;

  /** What `clone` gives the child besides a copy: 0 from the call, and the stack, thread pointer and tid it asked for. */
  cloneChild({ flags, stack, tls, ctid }: Cloned, tid: number): void {
    const { machine } = this;
    machine.setNumber(REG.a0, 0);
    if (stack !== 0) machine.setNumber(REG.sp, stack);
    if ((flags & CLONE_SETTLS) !== 0) machine.setNumber(REG.tp, tls);
    if ((flags & CLONE_CHILD_SETTID) !== 0) this.tell(ctid, tid);
  }

  get process(): ElfProcess {
    return this.#process;
  }

  /**
   * The `exit` call: ends this thread. Whoever joins it waits on the futex at `clearTid`. The
   * first thread stays as the process while others run, since the process ends with it: the
   * last thread to leave ends the process, as libc has it do.
   */
  exit(code: number): never {
    this.#leaveRobust();
    this.#leaveOwned();
    this.borrowed?.give();
    syncAllShared(this);
    // Who joins this thread goes on before the kernel sees its end, and may ask for what takes
    // a process of one thread.
    if (this.#process.thread) this.#ask(NR.nuriteo_asleep, 2);
    const { clearTid } = this;
    const cell = this.allows(clearTid, 4, RIGHT.write) ? this.cell(clearTid) : undefined;
    if (cell !== undefined) {
      Atomics.store(cell.words, cell.index, 0);
      this.waiters(clearTid).wake(futexKey(clearTid), 1);
    }
    if (this.#process.thread) {
      // Nothing of the emulator is on the hart's stack here: `run` has returned.
      this.space.unmap(this.block, HART_BLOCK);
      if (this.scratch !== undefined) this.space.unmap(this.scratch[0], this.scratch[1]);
      if (this.translator !== undefined) this.space.leaveTranslators(this.translator);
      this.space.threads(-1);
      return this.#process.exit(code);
    }
    if (this.space.threads(0) === 0) return this.#process.exit(code);
    this.invoke(NR.rt_sigprocmask, [SIG.SIG_SETMASK, input(new Uint8Array(SIGSET_SIZE).fill(0xff)), 0, SIGSET_SIZE]);
    // Until another thread ends the process, which stops this worker.
    for (;;) this.invoke(NR.ppoll, [0, 0, 0, 0, SIGSET_SIZE]);
  }

  /** This thread's task id. */
  get tid(): number {
    if (this.#tid === 0) this.#tid = this.invoke(NR.gettid, []);
    return this.#tid;
  }

  /**
   * What the kernel does with a thread's robust list when the thread ends: every futex on it
   * that the thread still owns is marked `FUTEX_OWNER_DIED` and one waiter is woken, which
   * then gets `EOWNERDEAD` from libc. A list that is not in memory the program may use is left alone, as
   * a fault in it is on Linux.
   */
  #leaveRobust(): void {
    const head = this.robustList;
    const word = (addr: number): number | undefined => {
      if (addr % 8 !== 0 || !this.allows(addr, 8, RIGHT.read)) return undefined;
      const value = this.fields(addr, 8).getBigUint64(0, true);
      return value >> 32n === 0n || inWindow(Number(value)) ? Number(value) : undefined;
    };
    if (!this.allows(head, ROBUST_HEAD, RIGHT.read)) return;
    const first = word(head);
    if (first === undefined) return;
    // The word of a futex is often before its entry: the offset is signed.
    const offset = Number(this.fields(head + 8, 8).getBigInt64(0, true));
    const pending = word(head + 16);
    const { tid } = this;
    // The low bit of an entry marks a priority-inheritance futex.
    const at = (entry: number): number => entry - (entry % 2);
    const died = (entry: number): void => {
      const addr = at(entry) + offset;
      const cell = this.allows(addr, 4, RIGHT.write) ? this.cell(addr) : undefined;
      if (cell === undefined) return;
      const { words, index } = cell;
      for (;;) {
        const old = Atomics.load(words, index);
        if ((old & FUTEX_TID) !== tid) return;
        if (Atomics.compareExchange(words, index, old, (old & FUTEX_WAITERS) | FUTEX_OWNER_DIED) !== old) continue;
        // A plain futex wakes one waiter; those who wait to own one all look again, whether or
        // not the list says that it lends its priority: Linux has who waits from the owner too.
        const key = futexKey(addr);
        if (entry % 2 === 0) this.waiters(addr).wake(key, 1);
        for (const one of [key, futexKey(addr, false)]) {
          this.waiters(addr).wake(one | PI, Number.POSITIVE_INFINITY);
        }
        return;
      }
    };
    let entry = first;
    for (let count = 0; at(entry) !== head && count < ROBUST_LIMIT; count += 1) {
      const next = word(at(entry));
      if (next === undefined) break;
      if (entry !== pending) died(entry);
      entry = next;
    }
    if (pending !== undefined && pending !== 0) died(pending);
  }

  /**
   * Who waits to own a futex of this thread has it when the thread ends, whether or not a list
   * names it, as Linux's `exit_pi_state_list` has it. libc counts on that: it empties the list
   * itself as a thread ends, and its wake is not of the kind that finds them.
   */
  #leaveOwned(): void {
    for (const [waiters, base] of [
      [this.space.waiters, 0],
      [this.window.waiters, WINDOW]
    ] as const) {
      if (base !== 0 && !this.window.available) continue;
      for (const key of waiters.owning()) {
        const addr = base + ((key & ~3) >>> 0);
        const cell = this.allows(addr, 4, RIGHT.write) ? this.cell(addr) : undefined;
        if (cell !== undefined) {
          const old = Atomics.load(cell.words, cell.index);
          // Who waits marks the word as it starts to: one that changed is looked at by who did.
          if ((old & FUTEX_TID) === this.tid) {
            Atomics.compareExchange(cell.words, cell.index, old, (old & FUTEX_WAITERS) | FUTEX_OWNER_DIED);
          }
        }
        waiters.wake(key, Number.POSITIVE_INFINITY);
      }
    }
  }

  /** `clone` as a thread: a hart of its own on this memory, in a worker of its own. */
  startThread(flags: number, stack: number, ptid: number, tls: number, ctid: number): number {
    const block = this.space.map(HART_BLOCK);
    if (block === undefined) return -ERRNO.ENOMEM;
    this.machine.spawn(block, stack, (flags & CLONE_SETTLS) === 0 ? undefined : tls);
    const started = new SharedArrayBuffer(4);
    const cell = new Int32Array(started);
    if (this.tracing.active) this.tracing.at(POINT.clone, flags);
    this.space.threads(1);
    this.#process.startThread({
      kind: ELF_THREAD,
      memory: this.machine.memory,
      base: this.machine.base,
      limit: this.machine.limit,
      space: this.space.state,
      block,
      setTid: [(flags & CLONE_PARENT_SETTID) === 0 ? 0 : ptid, (flags & CLONE_CHILD_SETTID) === 0 ? 0 : ctid],
      clearTid: (flags & CLONE_CHILD_CLEARTID) === 0 ? 0 : ctid,
      trampoline: this.#returnCode(),
      traced: this.tracing.active,
      started
    });
    // The worker loads without this thread's help, so waiting here gives libc the real task id.
    // A worker that reports after the wait was given up finds -1 and ends without running.
    if (Atomics.wait(cell, 0, 0, THREAD_START_MS) === "timed-out") Atomics.compareExchange(cell, 0, 0, -1);
    const tid = Atomics.load(cell, 0);
    if (tid > 0) return tid;
    this.space.threads(-1);
    this.space.unmap(block, HART_BLOCK);
    return -ERRNO.EAGAIN;
  }

  get bytes(): Uint8Array {
    return this.machine.bytes;
  }

  get view(): DataView {
    return this.machine.view;
  }

  int(index: number): number {
    return this.machine.int(REG.a0 + index);
  }

  uint(index: number): number {
    return this.machine.uint(REG.a0 + index);
  }

  long(index: number): number {
    return this.machine.long(REG.a0 + index);
  }

  /** A `long` as the frame takes it: a number while it is exact. */
  wide(index: number): number | bigint {
    const value = this.long(index);
    return Number.isSafeInteger(value) ? value : BigInt.asIntN(64, this.machine.x(REG.a0 + index));
  }

  /** A pointer argument: an address of the process's own space, or 0. */
  near(index: number): number {
    if (this.machine.high(REG.a0 + index) !== 0) return fail(ERRNO.EFAULT);
    return this.uint(index);
  }

  /** A pointer argument that may never be used: one that is no address is past all there are. */
  anywhere(index: number): number {
    const addr = this.machine.high(REG.a0 + index) * 2 ** 32 + this.uint(index);
    return addr < 2 ** 32 || inWindow(addr) ? addr : WINDOW * 2;
  }

  /** A pointer argument: an address of the process's space or of the memory it shares, or 0. */
  ptr(index: number): number {
    const high = this.machine.high(REG.a0 + index);
    if (high === 0) return this.uint(index);
    const addr = high * 2 ** 32 + this.uint(index);
    return inWindow(addr) ? addr : fail(ERRNO.EFAULT);
  }

  /** An address that is only compared with what is mapped: one there is no memory at is no fault. */
  place(index: number): number {
    return this.machine.high(REG.a0 + index) * 2 ** 32 + this.uint(index);
  }

  /** The address a 64-bit field of the program's holds, as `ptr` has it. */
  address(value: bigint): number {
    const addr = Number(BigInt.asUintN(64, value));
    return addr < 2 ** 32 || inWindow(addr) ? addr : fail(ERRNO.EFAULT);
  }

  /** Whether the program has the `length` bytes at `addr` mapped. */
  mapped(addr: number, length: number): boolean {
    if (inWindow(addr)) return this.window.holds(addr, length);
    return addr >= PAGE && addr + length <= this.machine.limit && this.space.has(addr, length);
  }

  /**
   * The memory the futex at `addr` is a word of, and its index there; undefined for an address
   * that is no word of the program's memory.
   */
  cell(addr: number): { readonly words: Int32Array; readonly index: number } | undefined {
    if (addr % 4 !== 0) return undefined;
    if (inWindow(addr)) {
      return this.window.holds(addr, 4) ? { words: this.window.words, index: (addr - WINDOW) / 4 } : undefined;
    }
    return addr < PAGE || addr + 4 > this.machine.size ? undefined : { words: this.machine.words, index: addr / 4 };
  }

  /** Who waits on the futex at `addr` and its like: threads of this process or, in shared memory, any. */
  waiters(addr: number): Waiters {
    return inWindow(addr) ? this.window.waiters : this.space.waiters;
  }

  /** This thread's id as every PID namespace has it, for the futexes processes share. */
  get task(): number {
    if (this.#task === 0) this.#task = this.#ask(NR.nuriteo_task, 0);
    return this.#task;
  }

  /** Whether the thread that `task` gave as its id is still there. */
  lives(task: number): boolean {
    return this.#ask(NR.nuriteo_task, task) !== 0;
  }

  /** Tells the kernel that this thread sleeps where the kernel does not see it, or runs again. */
  asleep(asleep: boolean): void {
    this.#ask(NR.nuriteo_asleep, asleep ? 1 : 0);
  }

  /** A call of the runner's own, made at once. */
  #ask(nr: number, arg: number): number {
    return this.#process.raw.invoke(nr, [arg], (result) => result.value);
  }

  /**
   * The flags descriptor `fd` is open with, or the kernel's `EBADF`. The question is asked at
   * once, also while a call is only planned.
   */
  descriptor(fd: number): number {
    return this.#process.raw.invoke(NR.fcntl, [fd, F_GETFL, 0], (result) => result.value);
  }

  /** A size or count argument; one too large to be real is as large as anything here gets. */
  count(index: number): number {
    return this.machine.high(REG.a0 + index) !== 0 ? 0xffff_ffff : this.uint(index);
  }

  /**
   * `length` bytes of the program's memory at `addr`, for a call that reads them or, with
   * `RIGHT.write`, writes them; `EFAULT` when the program may not do that itself with them all.
   */
  span(addr: number, length: number, right: number = RIGHT.read): Uint8Array {
    if (length === 0) return new Uint8Array(0);
    return this.allows(addr, length, right) ? this.held(addr, length) : fail(ERRNO.EFAULT);
  }

  fields(addr: number, length: number, right: number = RIGHT.read): DataView {
    const bytes = this.span(addr, length, right);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /** Whether the program may do what `right` (`RIGHT`) says with all of the `length` bytes at `addr`. */
  allows(addr: number, length: number, right: number): boolean {
    return length >= 0 && this.reach(addr, length, right) === length;
  }

  /** How many of the `length` bytes at `addr`, from the first, the program may do that with. */
  reach(addr: number, length: number, right: number): number {
    const far = inWindow(addr);
    const [rights, start] = far ? [this.machine.windowRights, addr - WINDOW] : [this.machine.rights, addr];
    for (;;) {
      const page = rights.lacking(start, length, right);
      if (page === undefined) return length;
      if (!this.mend(page * PAGE + (far ? WINDOW : 0), right, true)) return Math.max(0, page * PAGE - start);
    }
  }

  /** The `length` bytes at `addr`, which are mapped, whatever the program may do with them: for the runner's own work. */
  held(addr: number, length: number): Uint8Array {
    if (inWindow(addr)) return this.window.held(addr, length) ?? fail(ERRNO.EFAULT);
    const { bytes } = this;
    return addr + length > bytes.byteLength ? fail(ERRNO.EFAULT) : bytes.subarray(addr, addr + length);
  }

  /**
   * The program, or with `inside` a call it made, may not use `addr` as `right` says: does what
   * Linux's handler of page faults would do about that, and says whether there is now something
   * to use. A mapping that grows down grows to it, what was past the end of a mapped file is
   * there when the file has become longer, and a page a userfaultfd watches is waited for.
   */
  mend(addr: number, right: number, inside: boolean): boolean {
    const far = inWindow(addr);
    const kind = far
      ? this.machine.windowRights.kind((pageDown(addr) - WINDOW) / PAGE)
      : this.machine.rights.kind(pageDown(addr) / PAGE);
    if ((kind & KIND.pastEnd) !== 0) return followFile(this, pageDown(addr));
    const { guarded } = far ? this.machine.windowRights : this.machine.rights;
    if (guarded && wouldAllow(kind, right)) return awaitPage(this, addr, right, inside);
    if (kind !== 0 || far || addr >= this.machine.limit || this.space.has(addr, 1)) return false;
    return this.space.growDown(addr, stackSize(this), STACK_GAP);
  }

  /** The signal and its `si_code` for an access at `addr`, by the instruction at the program counter, that `mend` could not help. */
  faultAt(addr: number): readonly [signal: number, code: number] {
    const { machine } = this;
    const far = inWindow(addr);
    const page = Math.floor((far ? addr - WINDOW : addr) / PAGE);
    const kind = (far ? machine.windowRights : machine.rights).kind(page);
    if ((kind & KIND.pastEnd) !== 0) return [SIG.SIGBUS, BUS_ADRERR];
    // `mend` found nobody to put the page there, or one that no one may have.
    const held = (far ? machine.windowRights : machine.rights).guards(page) & ~(GUARD.sealed | GUARD.watched);
    if (held !== 0 && wouldAllow(kind, rightOfFault(this, addr))) return [SIG.SIGBUS, BUS_ADRERR];
    if (!this.mapped(addr, 1)) return [SIG.SIGSEGV, SEGV_MAPERR];
    return this.misaligned(addr) ? [SIG.SIGBUS, BUS_ADRALN] : [SIG.SIGSEGV, SEGV_ACCERR];
  }

  /** Whether the instruction at the program counter is an atomic one, which takes an address that is a multiple of its width, and `addr` is not. */
  misaligned(addr: number): boolean {
    const { pc } = this.machine;
    if (!this.allows(pc, 4, RIGHT.exec)) return false;
    const insn = new DataView(this.held(pc, 4).slice().buffer).getUint32(0, true);
    return (insn & 0x7f) === OPCODE_ATOMIC && addr % (1 << ((insn >>> 12) & 7)) !== 0;
  }

  /** The C string at `addr`, with its NUL: `most` bytes, or it is `longer`. */
  cstring(addr: number, most = PATH_MAX, longer: number = ERRNO.ENAMETOOLONG): Uint8Array {
    for (let end = addr; end - addr < most;) {
      const room = Math.min(PAGE - (end % PAGE), most - (end - addr));
      const nul = this.span(end, room).indexOf(0);
      if (nul >= 0) return this.span(addr, end - addr + nul + 1);
      end += room;
    }
    return fail(longer);
  }

  /** Writes `bytes` to the program's memory at `addr`. */
  put(addr: number, bytes: Uint8Array): void {
    if (bytes.byteLength > 0) this.span(addr, bytes.byteLength, RIGHT.write).set(bytes);
  }

  /** Writes an `int` where a thread asked to be told one, if anywhere. Linux does not look at whether it could either. */
  tell(addr: number, value: number): void {
    if (addr !== 0 && this.allows(addr, 4, RIGHT.write)) this.fields(addr, 4, RIGHT.write).setInt32(0, value, true);
  }

  /**
   * What kernel call `call` would make with `args` as the arguments of the program's call, and
   * where its outputs would go, without making it; or the result, when it makes none. An
   * io_uring entry is submitted as the call that does the same work.
   */
  plan(call: Call, args: readonly bigint[]): Planned | number {
    return this.#instead(call, args, null);
  }

  /** What `call` returns with `args` as the arguments of the program's call, or the negative errno. */
  perform(call: Call, args: readonly bigint[]): number {
    const result = this.#instead(call, args, undefined);
    return typeof result === "number" ? result : 0;
  }

  #instead(call: Call, args: readonly bigint[], planned: null | undefined): Planned | number {
    const { machine } = this;
    const saved = [0, 1, 2, 3, 4, 5].map((index) => machine.x(REG.a0 + index));
    saved.forEach((_, index) => machine.setX(REG.a0 + index, args[index] ?? 0n));
    this.#planned = planned;
    try {
      return call(this) ?? 0;
    } catch (error) {
      if (error === PLANNED && this.#planned) return this.#planned;
      if (error instanceof Fault) return -error.errno;
      if (error instanceof SyscallError && error.constructor === SyscallError) return -error.errno;
      throw error;
    } finally {
      this.#planned = undefined;
      saved.forEach((value, index) => machine.setX(REG.a0 + index, value));
    }
  }

  /** One kernel call; `outs` says where each output of the reply goes. Returns the kernel's result. */
  invoke(nr: number, args: readonly FrameArg[], outs: readonly Out[] = []): number {
    if (this.#planned !== undefined) {
      this.#planned = { nr, args, outs };
      throw PLANNED;
    }
    return this.#receive(nr, args, (result: CallResult) => {
      let left = result.value;
      result.outputs.forEach((bytes, index) => {
        const out = outs[index];
        if (out === undefined) return;
        let length = out.length;
        if (out.written === "ret") length = Math.min(length, result.value * out.unit);
        else if (out.written === "next") {
          const said = result.outputs[index + 1];
          if (said !== undefined)
            length = Math.min(length, new DataView(said.buffer, said.byteOffset).getUint32(0, true));
        } else if (out.written === "pos") length = result.value > 0 ? length : 0;
        else if (out.written === "seq") {
          length = Math.min(length, left);
          left -= length;
        }
        if (length <= 0) return;
        if (out.filling === true) this.held(out.addr, length).set(bytes.subarray(0, length));
        else this.put(out.addr, bytes.subarray(0, length));
      });
      return result.value;
    });
  }

  /**
   * Makes a call and has `use` read the reply where it is. When a userfaultfd may have to put in
   * place what the reply is written to, that takes calls of its own, and a copy is read after this one.
   */
  #receive<T>(nr: number, args: readonly FrameArg[], use: (result: CallResult) => T): T {
    const { raw } = this.#process;
    if (!this.machine.rights.guarded) return raw.invoke(nr, args, use);
    return use(
      raw.invoke(nr, args, ({ value, outputs }: CallResult) => ({
        value,
        outputs: outputs.map((bytes) => bytes.slice())
      }))
    );
  }

  /** Runs a reading call whose buffer is the frame's first output, and returns the bytes read. */
  take(nr: number, args: readonly FrameArg[]): Uint8Array {
    return this.#process.raw.invoke(nr, args, (result: CallResult) =>
      (result.outputs[0] ?? new Uint8Array(0)).slice(0, Math.max(result.value, 0))
    );
  }

  /** Runs a call that fills its first output, whatever it returns, and returns that. */
  filled(nr: number, args: readonly FrameArg[]): Uint8Array {
    return this.#process.raw.invoke(nr, args, (result: CallResult) => (result.outputs[0] ?? new Uint8Array(0)).slice());
  }

  /**
   * Tells the kernel of a refusal made here, for `/proc/unsupported`: `kind` 0 is a system
   * call and 1 an `ioctl` request, and the arguments are the call's as the program gave them.
   */
  unsupported(kind: number, number: number): void {
    const args = new Uint8Array(48);
    const view = new DataView(args.buffer);
    for (let index = 0; index < 6; index += 1) view.setBigUint64(index * 8, this.machine.x(REG.a0 + index), true);
    this.invoke(NR.nuriteo_unsupported, [kind, number, input(args), args.length]);
  }

  /** What this thread last told the kernel was mapped, and not only reserved. */
  #told: readonly [number, number] = [-MEMORY_STEP, -MEMORY_STEP];

  /**
   * Tells the kernel how much is mapped, for `/proc/<pid>/stat` and the like, when it has
   * changed by enough to be worth a call.
   */
  noteMemory(): void {
    const usage = this.space.usage;
    if (Math.abs(usage[0] - this.#told[0]) < MEMORY_STEP && Math.abs(usage[1] - this.#told[1]) < MEMORY_STEP) return;
    this.#told = usage;
    this.invoke(NR.nuriteo_memory, [usage[0], usage[1], NOT_COUNTED]);
  }

  /**
   * Tells the kernel how much of that the program uses, for the limit of its control group: the
   * pages that hold something. One that was only read, or written with zeros, looks as if it
   * had not been touched, and is not counted.
   */
  #countMemory(): void {
    let touched = 0;
    for (const [start, end, reserved] of this.space.mapped) {
      if (reserved) continue;
      for (const [from, to] of dirty(this.machine.bytes, start, end)) touched += to - from;
    }
    this.#told = this.space.usage;
    this.invoke(NR.nuriteo_memory, [this.#told[0], this.#told[1], touched]);
  }

  /** Says once, when the program asked to be told, that it made call `nr`, which the kernel lacks. */
  #missing(nr: number): void {
    this.unsupported(0, nr);
    if (!this.space.reportCalls || this.#reported.has(nr)) return;
    this.#reported.add(nr);
    const name = CALL_NAMES.get(nr) ?? "unknown";
    try {
      this.sys.write(2, new TextEncoder().encode(`nuriteo: no system call ${name} (${nr})\n`));
    } catch {
      // A closed standard error has nowhere to say it.
    }
  }

  /**
   * Brings call `nr` to the seccomp mode of the thread before it is made: undefined to make it,
   * the errno to return in its place, or `TRAPPED` when the thread was sent `SIGSYS` instead.
   * A verdict that kills ends the thread inside the kernel's call.
   */
  #screen(nr: number): number | typeof TRAPPED | undefined {
    const { machine } = this;
    const data = new Uint8Array(SECCOMP_DATA);
    const view = new DataView(data.buffer);
    view.setInt32(0, nr | 0, true);
    view.setUint32(4, AUDIT_ARCH_RISCV64, true);
    // Where the call returns to, as Linux has it by now.
    view.setBigUint64(8, BigInt(machine.pc), true);
    for (let index = 0; index < 6; index += 1) {
      view.setBigUint64(16 + index * 8, BigInt.asUintN(64, machine.x(REG.a0 + index)), true);
    }
    const verdict = this.invoke(NR.nuriteo_seccomp, [input(data), SECCOMP_DATA]) >>> 0;
    const action = (verdict & SECCOMP_RET_ACTION) >>> 0;
    if (action === SECCOMP_RET_ALLOW) return undefined;
    if (action === SECCOMP_RET_ERRNO) return 0 - (verdict & SECCOMP_RET_DATA);
    return TRAPPED;
  }

  /**
   * Runs system call `a7` and puts its result in `a0`; a call that was cut short is set to run
   * again. A traced thread stops before and after it, and its tracer may change the call, or
   * have none made by making its number -1.
   */
  syscall(): void {
    const { machine, tracing } = this;
    if (this.#restart === 0) this.waitLeft = undefined;
    this.#restart = 0;
    if (tracing.active) {
      tracing.at(POINT.entry);
      const nr = machine.long(REG.a7);
      if (nr === NR.exit || nr === NR.exit_group) tracing.at(POINT.exiting, (this.int(0) & 0xff) << 8);
      if (nr !== -1) this.#call(nr);
    } else this.#call(machine.long(REG.a7));
    if (!tracing.active) {
      if (this.#restart !== 0) machine.pc -= 4;
      return;
    }
    if (this.#restart === 0) {
      tracing.at(POINT.exit);
      return;
    }
    // The tracer sees what Linux has there: the number inside the kernel for a call to be made
    // again, which only one that changes it keeps from happening.
    const [first, shown] = [machine.x(REG.a0), BigInt(-this.#restart)];
    machine.setNumber(REG.a0, -this.#restart);
    tracing.at(POINT.exit);
    if (BigInt.asIntN(64, machine.x(REG.a0)) !== shown) {
      this.#restart = 0;
      return;
    }
    machine.setX(REG.a0, first);
    machine.pc -= 4;
  }

  /** Runs `call`; what is about the program's own memory the kernel gives back to be done here. */
  #make(call: Call, nr: number): number | undefined {
    try {
      return call(this);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      if (![OWN_MEMORY, OWN_DETAILS, OWN_PAGES].includes(error.errno)) throw error;
      return ownMemory(this, nr, error.errno);
    }
  }

  /** Makes call `nr`; one that is to be made again leaves `a0` as it was, its first argument. */
  #call(nr: number): void {
    const { machine } = this;
    let result: number | undefined;
    try {
      const screened = this.space.screened ? this.#screen(nr) : undefined;
      if (screened === TRAPPED) return;
      const call = CALLS.get(nr);
      if (screened !== undefined) result = screened;
      else if (call === undefined) {
        this.#missing(nr);
        result = -ERRNO.ENOSYS;
      } else result = this.#make(call, nr);
      if (MEMORY_CALLS.has(nr)) this.noteMemory();
    } catch (error) {
      if (error instanceof Fault) result = -error.errno;
      else if (restarts(error)) {
        this.#restart = error.errno;
        return;
      } else if (error instanceof SyscallError && error.constructor === SyscallError) result = -error.errno;
      else if (error instanceof FrameError) result = -error.errno;
      else throw error;
    }
    if (result !== undefined) machine.setNumber(REG.a0, result);
  }

  /**
   * What a machine does at a trap: the thread is sent `signal` with `addr` in its `siginfo`. A
   * handler of the program runs next, with the program counter still at the instruction, so
   * that it may repair what faulted and return there, or return elsewhere. Without a handler,
   * or when the thread blocks the signal, the kernel ends the process inside the call. False
   * when no handler took the signal, and no tracer had the thread go on without it.
   */
  trap(signal: number, code: number, addr: bigint): boolean {
    this.invoke(NR.nuriteo_fault, [signal, code, BigInt.asIntN(64, addr)]);
    const traced = this.tracing.active;
    return this.deliverSignals() !== 0 || traced || this.tracing.active;
  }

  /** Whether `sp` is on the alternate signal stack. */
  #onAltstack(sp: number): boolean {
    const { sp: base, size, disabled } = this.#altstack;
    return !disabled && sp > base && sp <= base + size;
  }

  sigaltstack(): number {
    const [next, old] = [this.ptr(0), this.ptr(1)];
    const sp = this.machine.uint(REG.sp);
    const { sp: base, size: room, disabled } = this.#altstack;
    const mode = disabled ? SS_DISABLE : this.#onAltstack(sp) ? SS_ONSTACK : 0;
    if (next !== 0) {
      if (mode === SS_ONSTACK) return -ERRNO.EPERM;
      const fields = this.fields(next, 24);
      const flags = fields.getInt32(8, true) & ~SS_AUTODISARM;
      if (flags !== 0 && flags !== SS_ONSTACK && flags !== SS_DISABLE) return -ERRNO.EINVAL;
      if (flags === SS_DISABLE) this.#altstack = { sp: 0, size: 0, disabled: true };
      else {
        const size = Number(fields.getBigUint64(16, true));
        if (size < MINSIGSTKSZ) return -ERRNO.ENOMEM;
        this.#altstack = { sp: Number(fields.getBigUint64(0, true)), size, disabled: false };
      }
    }
    // What there was is told of a call that succeeds, after the new stack is taken.
    if (old !== 0) {
      const fields = this.fields(old, 24, RIGHT.write);
      fields.setBigUint64(0, BigInt(base), true);
      fields.setInt32(8, mode, true);
      fields.setBigUint64(16, BigInt(room), true);
    }
    return 0;
  }

  /**
   * Takes every signal the kernel has a handler waiting for and sets the guest up to run each:
   * a frame on its stack with the interrupted registers, the handler's arguments in `a0` to
   * `a2`, and a return address that calls `rt_sigreturn`. The last taken runs first, as nested
   * frames do. Returns how many were taken.
   */
  deliverSignals(): number {
    const { machine } = this;
    let taken = 0;
    for (;;) {
      if (this.tracing.active) this.tracing.at(POINT.check);
      let frameAt = 0;
      let [owed, framed] = [0, true];
      const signal = this.#receive(NR.nuriteo_sigtake, [output(TAKEN.size)], (result: CallResult) => {
        const reply = result.outputs[0];
        if (reply === undefined) return 0;
        const head = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
        // No signal, but a tracer or someone who reads this memory waits for the thread, a file
        // that is mapped was made shorter, or the kernel asks what the program uses.
        if (result.value === 0) owed = Number(head.getBigUint64(TAKEN.handler, true));
        if (result.value <= 0) return 0;
        const handler = head.getBigUint64(TAKEN.handler, true);
        const flags = Number(head.getBigUint64(TAKEN.flags, true));
        this.#endRestart(flags);
        let sp = machine.uint(REG.sp);
        const vectors = machine.vectors === VECTORS.used;
        const size = FRAME_SIZE + (vectors ? SC_V.size : 0);
        // A frame that does not fit on the signal stack any more is not put below it: what is
        // there is the program's.
        const overflows = this.#onAltstack(sp) && !this.#onAltstack(sp - size);
        if ((flags & SIG.SA_ONSTACK) !== 0 && !this.#altstack.disabled && !this.#onAltstack(sp)) {
          sp = this.#altstack.sp + this.#altstack.size;
        }
        frameAt = sp - size;
        frameAt -= frameAt % 16;
        if (overflows || !this.allows(frameAt, size, RIGHT.write)) {
          framed = false;
          return result.value;
        }
        const frame = this.held(frameAt, size);
        frame.fill(0);
        frame.set(reply.subarray(TAKEN.info, TAKEN.info + SIGINFO_SIZE));
        const fields = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
        const uc = SIGINFO_SIZE;
        fields.setBigUint64(uc + UC.stack, BigInt(this.#altstack.sp), true);
        fields.setInt32(uc + UC.stack + 8, this.#altstack.disabled ? SS_DISABLE : 0, true);
        fields.setBigUint64(uc + UC.stack + 16, BigInt(this.#altstack.size), true);
        fields.setBigUint64(uc + UC.sigmask, head.getBigUint64(TAKEN.mask, true), true);
        const state = machine.state;
        // The general registers with pc in x0's place, then the floating-point ones and fcsr.
        frame.set(state.subarray(CPU_STATE.x, CPU_STATE.x + 256), uc + UC.regs);
        frame.set(state.subarray(CPU_STATE.pc, CPU_STATE.pc + 8), uc + UC.regs);
        frame.set(state.subarray(CPU_STATE.f, CPU_STATE.f + 256), uc + UC.fp);
        frame.set(state.subarray(CPU_STATE.fcsr, CPU_STATE.fcsr + 4), uc + UC.fp + 256);
        if (vectors) {
          const at = uc + UC.more;
          fields.setUint32(at, SC_V.magic, true);
          fields.setUint32(at + 4, SC_V.size, true);
          frame.set(machine.vectorState.subarray(0, VECTOR_STATE.registers), at + SC_V.state);
          fields.setBigUint64(at + SC_V.vlenb, BigInt(VLENB), true);
          fields.setBigUint64(at + SC_V.datap, BigInt(frameAt + at + SC_V.registers), true);
          frame.set(machine.vectorState.subarray(VECTOR_STATE.registers), at + SC_V.registers);
        }
        machine.setNumber(REG.a0, result.value);
        machine.setNumber(REG.a1, frameAt);
        machine.setNumber(REG.a2, frameAt + uc);
        machine.setNumber(REG.ra, this.#returnCode());
        machine.setNumber(REG.sp, frameAt);
        machine.pc = Number(handler);
        return result.value;
      });
      if (!framed) this.#unframed(signal);
      else if (signal !== 0) taken += 1;
      else if (owed === 0) return taken;
      if ((owed & OWED.cut) !== 0) loseFiles(this);
      if ((owed & OWED.stale) !== 0) showWritten(this);
      if ((owed & OWED.perf) !== 0) this.perf.work();
      if ((owed & OWED.trace) !== 0) this.tracing.active = true;
      if ((owed & OWED.count) !== 0) this.#countMemory();
    }
  }

  /**
   * There is no room on the stack for the frame of `signal`, which is often the one a stack that
   * ran out was sent: the thread gets a `SIGSEGV`, and when that is what had no room it ends the
   * process.
   */
  #unframed(signal: number): void {
    if (signal === SIG.SIGSEGV) {
      const reset = input(new Uint8Array(KERNEL_SIGACTION));
      this.invoke(NR.rt_sigaction, [signal, reset, output(KERNEL_SIGACTION), SIGSET_SIZE]);
    }
    this.invoke(NR.nuriteo_fault, [SIG.SIGSEGV, SI_KERNEL, 0]);
  }

  /** A handler with `flags` is about to run: a call it does not let run again ends with `EINTR`. */
  #endRestart(flags: number): void {
    const how = this.#restart;
    this.#restart = 0;
    if (how === 0 || how === RESTART.intr) return;
    if (how === RESTART.sys && (flags & SIG.SA_RESTART) !== 0) return;
    this.machine.setNumber(REG.a0, -ERRNO.EINTR);
    this.machine.pc += 4;
  }

  /** `rt_sigreturn`: the registers and the mask of the frame at `sp`. */
  sigreturn(): undefined {
    const { machine } = this;
    const uc = machine.uint(REG.sp) + SIGINFO_SIZE;
    if (!this.allows(uc, UC.size, RIGHT.read)) {
      this.trap(SIG.SIGSEGV, SI_KERNEL, 0n);
      return undefined;
    }
    const frame = this.held(uc, UC.size);
    const state = machine.state;
    state.set(frame.subarray(UC.regs + 8, UC.regs + 256), CPU_STATE.x + 8);
    state.set(frame.subarray(UC.regs, UC.regs + 8), CPU_STATE.pc);
    state.set(frame.subarray(UC.fp, UC.fp + 256), CPU_STATE.f);
    state.set(frame.subarray(UC.fp + 256, UC.fp + 260), CPU_STATE.fcsr);
    const mended = this.#restoreMore(uc);
    this.invoke(NR.rt_sigprocmask, [SIG.SIG_SETMASK, input(frame.slice(UC.sigmask, UC.sigmask + 8)), 0, SIGSET_SIZE]);
    if (!mended) this.trap(SIG.SIGSEGV, SI_KERNEL, 0n);
    return undefined;
  }

  /** What the `ucontext_t` at `uc` has past the registers of every thread; false when Linux would not take it. */
  #restoreMore(uc: number): boolean {
    const { machine } = this;
    if (this.view.getUint32(uc + UC.reserved, true) !== 0) return false;
    let at = uc + UC.more;
    // The registers once at most, and then the end.
    for (;;) {
      if (!this.allows(at, 8, RIGHT.read)) return false;
      const head = this.held(at, 8);
      const fields = new DataView(head.buffer, head.byteOffset, 8);
      const [magic, size] = [fields.getUint32(0, true), fields.getUint32(4, true)];
      if (magic === 0) return size === 0;
      if (magic !== SC_V.magic || size !== SC_V.size || machine.vectors !== VECTORS.used) return false;
      if (!this.allows(at, SC_V.registers, RIGHT.read)) return false;
      const saved = this.held(at, SC_V.registers);
      const registers = Number(new DataView(saved.buffer, saved.byteOffset).getBigUint64(SC_V.datap, true));
      const length = VECTOR_STATE.size - VECTOR_STATE.registers;
      if (!this.allows(registers, length, RIGHT.read)) return false;
      machine.vectorState.set(saved.subarray(SC_V.state, SC_V.vlenb));
      machine.vectorState.set(this.held(registers, length), VECTOR_STATE.registers);
      at += size;
    }
  }

  #returnCode(): number {
    if (this.#trampoline === 0) {
      const at = this.space.map(PAGE);
      if (at === undefined) return 0;
      // li a7, 139 (rt_sigreturn); ecall
      this.view.setUint32(at, 0x08b0_0893, true);
      this.view.setUint32(at + 4, 0x0000_0073, true);
      this.space.protect(at, PAGE, PROT.read | PROT.exec);
      this.#trampoline = at;
    }
    return this.#trampoline;
  }

  /** The trampoline's address, for a fork's child to keep. */
  get trampoline(): number {
    return this.#trampoline;
  }

  set trampoline(at: number) {
    this.#trampoline = at;
  }
}

/** Calls whose first argument is a descriptor, which Linux looks up before it reads any memory. */
const DESCRIPTOR_FIRST: ReadonlySet<number> = new Set([
  NR.bind,
  NR.connect,
  NR.epoll_ctl,
  NR.fgetxattr,
  NR.flistxattr,
  NR.fsetxattr,
  NR.fstat,
  NR.fstatfs,
  NR.getdents64,
  NR.mq_timedreceive,
  NR.mq_timedsend,
  NR.pidfd_send_signal,
  NR.pread64,
  NR.preadv,
  NR.pwrite64,
  NR.pwritev,
  NR.read,
  NR.readv,
  NR.sendto,
  NR.setsockopt,
  NR.timerfd_gettime,
  NR.write,
  NR.writev
]);

/** `call`, whose first argument is a descriptor: one that is not open is `EBADF` whatever the memory is. */
const descriptorFirst =
  (call: Call): Call =>
  (host) => {
    try {
      return call(host);
    } catch (error) {
      if (error instanceof Fault && error.errno === ERRNO.EFAULT) host.descriptor(host.int(0));
      throw error;
    }
  };

/** A call that passes through: argument `n` of the guest is argument `n` of the kernel, as `kinds[n]`. */
function pass(nr: number, ...kinds: readonly Kind[]): Call {
  const call = forwarded(nr, kinds);
  return DESCRIPTOR_FIRST.has(nr) ? descriptorFirst(call) : call;
}

type Span = { readonly addr: number; readonly length: number };

/**
 * `spans` up to the first byte the program may not read, or with `RIGHT.write` write: a transfer
 * goes as far as the memory does. When that is nowhere it is `EFAULT`.
 */
function reachable(host: ElfHost, spans: readonly Span[], right: number): readonly Span[] {
  let [total, cut] = [0, false];
  // The kernel is told of as many vectors as the program did; the rest have nothing in them.
  const found = spans.map(({ addr, length }) => {
    const there = cut ? 0 : host.reach(addr, length, right);
    cut ||= there < length;
    total += there;
    return { addr, length: there };
  });
  return cut && total === 0 ? fail(ERRNO.EFAULT) : found;
}

function forwarded(nr: number, kinds: readonly Kind[]): Call {
  return (host) => {
    const frame: FrameArg[] = [];
    const outs: Out[] = [];
    /** Counts cut to the room, by the argument that holds them. */
    const counts = new Map<number, number>();
    let room = ROOM;
    const lengthOf = (size: Size): number => {
      if (typeof size === "number") return size;
      const unit = size.unit ?? 1;
      if (size.most !== undefined && host.count(size.arg) > size.most) return fail(ERRNO.EINVAL);
      // A negative `int` is no count: the kernel is given it as it is, with no room.
      if (kinds[size.arg] === "i" && host.int(size.arg) < 0) return 0;
      const count = Math.min(counts.get(size.arg) ?? host.count(size.arg), Math.floor(room / unit));
      counts.set(size.arg, count);
      return count * unit;
    };
    kinds.forEach((kind, index) => {
      if (typeof kind === "string") return;
      const addr = host.ptr(index);
      if ("iov" in kind) {
        const count = host.count(kind.count);
        if (count > IOV_MAX) return fail(ERRNO.EINVAL);
        const vectors = host.fields(addr, count * IOVEC_SIZE);
        const spans: Span[] = [];
        for (let at = 0; at < count; at += 1) {
          const base = vectors.getBigUint64(at * IOVEC_SIZE, true);
          const asked = vectors.getBigUint64(at * IOVEC_SIZE + 8, true);
          const length = Math.min(Number(BigInt.asUintN(32, asked)), room);
          // The kernel's `ssize_t` has no such length.
          if (asked >> 63n !== 0n) return fail(ERRNO.EINVAL);
          if (asked >> 32n !== 0n) return fail(ERRNO.EFAULT);
          room -= length;
          spans.push({ addr: host.address(base), length });
        }
        counts.set(kind.count, count);
        if (kind.iov === "in") {
          const held = reachable(host, spans, RIGHT.read).map(({ addr, length }) => host.span(addr, length));
          frame[index] = iovecIn(held);
        } else {
          const held = reachable(host, spans, RIGHT.write);
          for (const span of held) outs.push({ ...span, written: "seq", unit: 1 });
          frame[index] = iovecOut(held.map((span) => span.length));
        }
        return;
      }
      if (addr === 0 && "nullable" in kind) {
        frame[index] = 0;
        return;
      }
      if ("in" in kind) {
        const length = lengthOf(kind.in);
        room -= length;
        frame[index] = input(host.span(addr, length));
      } else if ("out" in kind) {
        const unit = typeof kind.out === "number" ? 1 : (kind.out.unit ?? 1);
        let length = lengthOf(kind.out);
        // Room for more than the kernel has to say may go past the end of the memory.
        const there = Math.floor(host.reach(addr, length, RIGHT.write) / unit) * unit;
        if (there < length) {
          if (typeof kind.out === "number" || there === 0) return fail(ERRNO.EFAULT);
          length = there;
          counts.set(kind.out.arg, length / unit);
        }
        room -= length;
        outs.push({ addr, length, written: kind.written ?? "all", unit });
        frame[index] = output(length);
      } else {
        const length = lengthOf(kind.inout);
        room -= length;
        outs.push({ addr, length, written: "all", unit: 1 });
        frame[index] = inout(host.span(addr, length, RIGHT.write));
      }
    });
    kinds.forEach((kind, index) => {
      if (typeof kind !== "string") return;
      const counted = counts.get(index);
      if (counted !== undefined) frame[index] = counted;
      else if (kind === "i") frame[index] = host.int(index);
      else if (kind === "u") frame[index] = host.uint(index);
      else if (kind === "l") frame[index] = host.wide(index);
      else {
        const addr = host.ptr(index);
        frame[index] = addr === 0 && kind === "path?" ? 0 : input(host.cstring(addr));
      }
    });
    return host.invoke(nr, frame, outs);
  };
}

const buffer = (arg: number): Kind => ({ out: { arg }, written: "ret" });
const data = (arg: number): Kind => ({ in: { arg } });
/** A socket address, whose length is looked at before its bytes are. */
const sockaddr = (arg: number): { readonly in: Size } => ({ in: { arg, most: SOCKADDR_ROOM } });
const SIGMASK: Kind = { in: SIGSET_SIZE, nullable: true };
const TIMESPEC: Kind = { in: 16, nullable: true };

/**
 * A read of more than a frame holds: of a regular file it goes on until it has all there is, as
 * on Linux, where only the end of the file cuts one short. Of anything else what one frame
 * brought is what was there to read.
 */
function readAll(nr: number, positioned: boolean): Call {
  const first = positioned ? pass(nr, "i", buffer(2), "u", "l") : pass(nr, "i", buffer(2), "u");
  return (host) => {
    const [fd, addr, count] = [host.int(0), host.ptr(1), Math.min(host.count(2), COUNT_MAX)];
    let done = first(host) ?? 0;
    if (done < ROOM || count <= ROOM || (host.sys.fstat(fd).st_mode & S_IFMT) !== S_IFREG) return done;
    while (done < count) {
      const want = host.reach(addr + done, Math.min(count - done, ROOM), RIGHT.write);
      if (want === 0) break;
      const at = positioned ? [host.long(3) + done] : [];
      let got: number;
      try {
        got = host.invoke(
          nr,
          [fd, output(want), want, ...at],
          [{ addr: addr + done, length: want, written: "ret", unit: 1 }]
        );
      } catch (error) {
        // An error after the first frame ends the read with the bytes already there.
        if (error instanceof SyscallError && error.constructor === SyscallError) break;
        throw error;
      }
      done += got;
      if (got < want) break;
    }
    return done;
  };
}

/** A write goes out in as many frames as it takes, stopping at the first one the kernel cut short. */
function writeAll(nr: number, positioned: boolean): Call {
  return descriptorFirst((host) => {
    const [fd, addr, asked] = [host.int(0), host.ptr(1), host.count(2)];
    const count = reachable(host, [{ addr, length: asked }], RIGHT.read)[0]?.length ?? 0;
    const bytes = host.span(addr, count);
    let offset = positioned ? host.long(3) : 0;
    let done = 0;
    do {
      const chunk = bytes.subarray(done, done + ROOM);
      let wrote: number;
      try {
        wrote = host.invoke(
          nr,
          positioned ? [fd, input(chunk), chunk.byteLength, offset] : [fd, input(chunk), chunk.byteLength]
        );
      } catch (error) {
        // An error after the first frame ends the write with the bytes already written.
        if (done > 0 && error instanceof SyscallError && error.constructor === SyscallError) break;
        throw error;
      }
      done += wrote;
      offset += wrote;
      if (wrote < chunk.byteLength) break;
    } while (done < count);
    return done;
  });
}

/** One end of a copy between descriptors: its descriptor, and where in the file, or `undefined` for where the descriptor is. */
type End = {
  readonly fd: number;
  at: number | undefined;
  /** Where the source is written to as it is read, when it is the target too. */
  readonly grows?: number | undefined;
};

/**
 * Moves up to `count` bytes from one descriptor to another and returns how many, as
 * `sendfile`, `copy_file_range` and `splice` do. With `whole`, it goes on until `count` or
 * the end of the source; without, it moves what one read gives.
 *
 * A source with a position is read at it and never past what was written, so an error or a
 * full destination loses nothing. A source without one (a pipe) is read first, and what was
 * read and could not be written goes back into it.
 */
function move(host: ElfHost, from: End, to: End, count: number, whole: boolean): number {
  let done = 0;
  const failed = (error: unknown): boolean =>
    done > 0 && error instanceof SyscallError && error.constructor === SyscallError;
  while (done < count) {
    const want = Math.min(count - done, ROOM);
    let chunk: Uint8Array;
    try {
      chunk =
        from.at === undefined
          ? host.take(NR.read, [from.fd, output(want), want])
          : host.take(NR.pread64, [from.fd, output(want), want, from.at]);
    } catch (error) {
      if (failed(error)) break;
      throw error;
    }
    if (chunk.byteLength === 0) break;
    // What is written next is read next: the same bytes over and over, which need not be read
    // as few at a time as there were at first.
    if (
      from.grows !== undefined &&
      from.grows + done === (from.at ?? 0) + chunk.byteLength &&
      chunk.byteLength < want
    ) {
      const once = chunk;
      chunk = new Uint8Array(want);
      for (let at = 0; at < want; at += once.byteLength) chunk.set(once.subarray(0, want - at), at);
    }
    let wrote = 0;
    try {
      while (wrote < chunk.byteLength) {
        const rest = chunk.subarray(wrote);
        const args: FrameArg[] = [to.fd, input(rest), rest.byteLength];
        const some = to.at === undefined ? host.invoke(NR.write, args) : host.invoke(NR.pwrite64, [...args, to.at]);
        wrote += some;
        if (to.at !== undefined) to.at += some;
        // A source with a position keeps what a short write left, and a file is set back to it.
        if (some < rest.byteLength) break;
      }
      if (from.at === undefined && wrote < chunk.byteLength) unread(host, from.fd, chunk.subarray(wrote));
    } catch (error) {
      if (from.at === undefined && error instanceof SyscallError) unread(host, from.fd, chunk.subarray(wrote));
      done += wrote;
      if (from.at !== undefined) from.at += wrote;
      if (failed(error)) break;
      throw error;
    }
    done += wrote;
    if (from.at !== undefined) from.at += wrote;
    if (!whole || wrote < chunk.byteLength) break;
  }
  return done;
}

/** Puts bytes read from the file `fd` back where they were; of a socket they are lost. */
function unread(host: ElfHost, fd: number, bytes: Uint8Array): void {
  const { raw } = host.process;
  errnoOf(() => raw.invoke(NR.lseek, [fd, -bytes.byteLength, SEEK_CUR], ({ value }) => value));
}

const SEEK_SET = 0;
const SEEK_CUR = 1;

/** Where descriptor `fd` is in its file; a descriptor with no position is `ESPIPE`. */
function position(host: ElfHost, fd: number): number {
  return host.invoke(NR.lseek, [fd, 0, SEEK_CUR]);
}

/** The `loff_t` at `addr`, an offset the program passes by pointer. */
function offsetAt(host: ElfHost, addr: number): number {
  const offset = Number(host.fields(addr, 8).getBigInt64(0, true));
  if (offset < 0) throw new Fault(ERRNO.EINVAL);
  return offset;
}

function putOffset(host: ElfHost, addr: number, offset: number): void {
  host.fields(addr, 8, RIGHT.write).setBigInt64(0, BigInt(offset), true);
}

/** `EBADF` unless `source` is open for reading and `target` for writing. */
function requireAccess(host: ElfHost, source: number, target: number): void {
  if ((host.descriptor(source) & O_ACCMODE) === O_WRONLY) fail(ERRNO.EBADF);
  if ((host.descriptor(target) & O_ACCMODE) === O_RDONLY) fail(ERRNO.EBADF);
}

/** `sendfile(out, in, offset, count)`: the source is a file, read at `*offset` or where `in` is. */
function sendfile(host: ElfHost): number {
  const [out, source, pointer, count] = [host.int(0), host.int(1), host.ptr(2), host.count(3)];
  requireAccess(host, source, out);
  // What is appended to has no place of its own, and a directory nothing to send.
  if (host.long(3) < 0 || (host.descriptor(out) & O.O_APPEND) !== 0) return -ERRNO.EINVAL;
  if ((host.sys.fstat(source).st_mode & S_IFMT) === S_IFDIR) return -ERRNO.EINVAL;
  const start = pointer === 0 ? position(host, source) : offsetAt(host, pointer);
  const [a, b] = [host.sys.fstat(source), host.sys.fstat(out)];
  const same = a.st_ino === b.st_ino && a.st_dev === b.st_dev && (a.st_mode & S_IFMT) === S_IFREG;
  const from: End = { fd: source, at: start, grows: same ? position(host, out) : undefined };
  const done = move(host, from, { fd: out, at: undefined }, count, true);
  if (pointer === 0) host.invoke(NR.lseek, [source, start + done, SEEK_SET]);
  else putOffset(host, pointer, start + done);
  return done;
}

/** `copy_file_range(in, off_in, out, off_out, len, flags)`: both are files. */
function copyFileRange(host: ElfHost): number {
  const [source, sourceAt, target, targetAt] = [host.int(0), host.ptr(1), host.int(2), host.ptr(3)];
  if (host.int(5) !== 0) return -ERRNO.EINVAL;
  // Of anything but two files it says EINVAL, by which a program knows to copy by itself.
  const kinds = [source, target].map((fd) => host.sys.fstat(fd).st_mode & S_IFMT);
  if (kinds.includes(S_IFDIR)) return -ERRNO.EISDIR;
  if (kinds.some((kind) => kind !== S_IFREG)) return -ERRNO.EINVAL;
  requireAccess(host, source, target);
  if ((host.descriptor(target) & O.O_APPEND) !== 0) return -ERRNO.EBADF;
  const start = (fd: number, at: number): number =>
    at === 0 ? position(host, fd) : Number(host.fields(at, 8).getBigInt64(0, true));
  const [fromStart, toStart] = [start(source, sourceAt), start(target, targetAt)];
  // A range that goes round is told of before one that begins nowhere.
  const asked = BigInt.asUintN(64, BigInt(host.wide(4)));
  const round = (at: number): boolean => (BigInt.asUintN(64, BigInt(at)) + asked) >> 64n !== 0n;
  if (round(fromStart) || round(toStart)) return -ERRNO.EOVERFLOW;
  if (fromStart < 0 || toStart < 0) return -ERRNO.EINVAL;
  const [a, b] = [host.sys.fstat(source), host.sys.fstat(target)];
  const count = Math.min(host.count(4), Math.max(0, Number(a.st_size) - fromStart));
  const same = a.st_ino === b.st_ino && a.st_dev === b.st_dev;
  if (same && toStart + count > fromStart && toStart < fromStart + count) return -ERRNO.EINVAL;
  const done = move(host, { fd: source, at: fromStart }, { fd: target, at: toStart }, count, true);
  if (sourceAt === 0) host.invoke(NR.lseek, [source, fromStart + done, SEEK_SET]);
  else putOffset(host, sourceAt, fromStart + done);
  if (targetAt === 0) host.invoke(NR.lseek, [target, toStart + done, SEEK_SET]);
  else putOffset(host, targetAt, toStart + done);
  return done;
}

/** The number of `/dev/fuse`, 10:229. */
const DEV_FUSE = 0xae5n;

/** `SPLICE_F_MOVE`, `NONBLOCK`, `MORE` and `GIFT`. */
const SPLICE_FLAGS = 0xf;

/** Whether `fd` is a pipe: only a pipe has a size to ask for. */
const isPipe = (host: ElfHost, fd: number): boolean => errnoOf(() => host.invoke(NR.fcntl, [fd, F_GETPIPE_SZ, 0])) >= 0;

/** Has the kernel write up to `count` bytes of what the pipe `source` holds to an end. */
function emptied(host: ElfHost, source: number, to: End, count: number): number {
  const done = host.invoke(NR.nuriteo_splice, [source, to.fd, to.at ?? -1, count, host.uint(5)]);
  if (to.at !== undefined) to.at += done;
  return done;
}

/**
 * `splice(in, off_in, out, off_out, len, flags)`: one end is a pipe, which has no offset.
 * The bytes are copied, not moved by page, which a program cannot tell.
 */
function splice(host: ElfHost): number {
  const [source, sourceAt, target, targetAt] = [host.int(0), host.ptr(1), host.int(2), host.ptr(3)];
  if (host.count(4) === 0) return 0;
  if ((host.uint(5) & ~SPLICE_FLAGS) !== 0) return -ERRNO.EINVAL;
  requireAccess(host, source, target);
  const [fromPipe, toPipe] = [isPipe(host, source), isPipe(host, target)];
  if ((fromPipe && sourceAt !== 0) || (toPipe && targetAt !== 0)) return -ERRNO.ESPIPE;
  if (!fromPipe && !toPipe) return -ERRNO.EINVAL;
  const other = host.sys.fstat(fromPipe ? target : source);
  // An epoll, an eventfd and their like have no type and are not spliced: known before either end is waited for.
  if ((other.st_mode & S_IFMT) === 0) return -ERRNO.EINVAL;
  // What is appended to has no place of its own to splice to.
  if (!toPipe && (host.descriptor(target) & O.O_APPEND) !== 0) return -ERRNO.EINVAL;
  const from: End = { fd: source, at: sourceAt === 0 ? undefined : offsetAt(host, sourceAt) };
  const to: End = { fd: target, at: targetAt === 0 ? undefined : offsetAt(host, targetAt) };
  let count = host.count(4);
  const nonblock = (host.uint(5) & SPLICE_F_NONBLOCK) !== 0;
  const answers = fromPipe && other.st_rdev === DEV_FUSE;
  if (answers && nonblock && !readable(host, source)) return -ERRNO.EAGAIN;
  if (toPipe) {
    // What fits is moved and the rest is not waited for; only a full pipe is.
    count = Math.min(count, host.invoke(NR.nuriteo_pipe_room, [target, host.uint(5)]));
  }
  let done: number;
  try {
    done = answers
      ? answer(host, source, target, count)
      : fromPipe
        ? emptied(host, from.fd, to, count)
        : move(host, from, to, count, false);
  } catch (error) {
    // A directory is no file to splice from, whatever `read` says of it.
    if (error instanceof SyscallError && error.errno === ERRNO.EISDIR) return -ERRNO.EINVAL;
    throw error;
  }
  if (from.at !== undefined) putOffset(host, sourceAt, from.at);
  if (to.at !== undefined) putOffset(host, targetAt, to.at);
  return done;
}

/** What `call` returns, or the negative errno of the system call that failed in it. */
export function errnoOf(call: () => number): number {
  try {
    return call();
  } catch (error) {
    if (error instanceof SyscallError && error.constructor === SyscallError) return -error.errno;
    throw error;
  }
}

/** `io_pgetevents`, which the kernel's table does not have. */
const IO_PGETEVENTS = 292;
/** `sizeof(struct iocb)` and `sizeof(struct io_event)`. */
const IOCB = 64;
const IO_EVENT = 32;
const IOCB_CMD = { PREAD: 0, PWRITE: 1, FSYNC: 2, FDSYNC: 3, POLL: 5, NOOP: 6, PREADV: 7, PWRITEV: 8 } as const;
const IOCB_FLAG_RESFD = 1;

/**
 * `io_setup(nr_events, ctxp)`: the context's id is the address of a page of zeroes, as libaio
 * expects of it: it looks there for a ring of events it could read without a call, and finds none.
 */
function ioSetup(host: ElfHost): number {
  const slot = host.fields(host.ptr(1), 8, RIGHT.write);
  if (slot.getBigUint64(0, true) !== 0n) return -ERRNO.EINVAL;
  const page = host.space.map(PAGE);
  if (page === undefined) return -ERRNO.ENOMEM;
  host.space.protect(page, PAGE, PROT.read | PROT.write);
  const made = errnoOf(() => host.invoke(NR.io_setup, [host.uint(0), page]));
  if (made < 0) {
    host.space.unmap(page, PAGE);
    return made;
  }
  slot.setBigUint64(0, BigInt(page), true);
  return 0;
}

function ioDestroy(host: ElfHost): number {
  const id = host.wide(0);
  host.invoke(NR.io_destroy, [id]);
  if (Number(id) < 2 ** 32) host.space.unmap(Number(id), PAGE);
  return 0;
}

/** Reads or writes `length` bytes of memory at `addr`, at `offset` of `fd`; a file with no position takes them in order. */
function transfer(host: ElfHost, writes: boolean, fd: number, addr: number, length: number, offset: number): number {
  host.span(addr, length, writes ? RIGHT.read : RIGHT.write);
  let [done, seekable] = [0, true];
  while (done < length) {
    const want = Math.min(length - done, ROOM);
    const data = writes ? input(host.span(addr + done, want)) : output(want);
    const outs: Out[] = writes ? [] : [{ addr: addr + done, length: want, written: "ret", unit: 1 }];
    let moved: number;
    try {
      moved = seekable
        ? host.invoke(writes ? NR.pwrite64 : NR.pread64, [fd, data, want, offset + done], outs)
        : host.invoke(writes ? NR.write : NR.read, [fd, data, want], outs);
    } catch (error) {
      if (seekable && done === 0 && error instanceof SyscallError && error.errno === ERRNO.ESPIPE) {
        seekable = false;
        continue;
      }
      if (done > 0 && error instanceof SyscallError && error.constructor === SyscallError) break;
      throw error;
    }
    done += moved;
    if (moved < want) break;
  }
  return done;
}

/** One submitted operation, done now: its result as an `io_event` reports it. */
function operate(host: ElfHost, iocb: DataView): number {
  const [opcode, fd] = [iocb.getUint16(16, true), iocb.getInt32(20, true)];
  const [buffer, length, offset] = [
    iocb.getBigUint64(24, true),
    iocb.getBigUint64(32, true),
    iocb.getBigInt64(40, true)
  ];
  if (opcode === IOCB_CMD.NOOP) return 0;
  if (opcode === IOCB_CMD.FSYNC) return host.invoke(NR.fsync, [fd]);
  if (opcode === IOCB_CMD.FDSYNC) return host.invoke(NR.fdatasync, [fd]);
  if (buffer > 0xffff_ffffn) return fail(ERRNO.EFAULT);
  if (length > 0x7fff_ffffn || offset < 0n || offset > BigInt(Number.MAX_SAFE_INTEGER)) return fail(ERRNO.EINVAL);
  const [addr, size, at] = [Number(buffer), Number(length), Number(offset)];
  if (opcode === IOCB_CMD.PREAD || opcode === IOCB_CMD.PWRITE) {
    return transfer(host, opcode === IOCB_CMD.PWRITE, fd, addr, size, at);
  }
  if (opcode !== IOCB_CMD.PREADV && opcode !== IOCB_CMD.PWRITEV) return fail(ERRNO.EINVAL);
  // The buffer is an array of `struct iovec` and the length their number.
  if (size > IOV_MAX) return fail(ERRNO.EINVAL);
  const vectors = host.fields(addr, size * 16);
  let done = 0;
  for (let index = 0; index < size; index += 1) {
    const [base, span] = [vectors.getBigUint64(index * 16, true), vectors.getBigUint64(index * 16 + 8, true)];
    if (base > 0xffff_ffffn || span > 0x7fff_ffffn) return fail(ERRNO.EFAULT);
    const moved = transfer(host, opcode === IOCB_CMD.PWRITEV, fd, Number(base), Number(span), at + done);
    done += moved;
    if (moved < Number(span)) break;
  }
  return done;
}

/**
 * `io_submit(ctx, nr, iocbpp)`: each operation is done as it is submitted, with the ordinary
 * calls, and the kernel queues the events. A program sees I/O that completed quickly.
 */
function ioSubmit(host: ElfHost): number {
  const [id, count] = [host.wide(0), host.long(1)];
  if (count < 0) return -ERRNO.EINVAL;
  const room = host.invoke(NR.io_submit, [id, input(new Uint8Array(0)), 0]);
  if (count === 0) return 0;
  if (room === 0) return -ERRNO.EAGAIN;
  const wanted = Math.min(count, room, Math.floor(ROOM / IO_EVENT));
  const list = host.fields(host.ptr(2), wanted * 8);
  const events = new DataView(new ArrayBuffer(wanted * IO_EVENT));
  let done = 0;
  /** How many of them the kernel has. */
  let sent = 0;
  let failure = 0;
  const queue = (): void => {
    const bytes = new Uint8Array(events.buffer, sent * IO_EVENT, (done - sent) * IO_EVENT);
    if (bytes.length > 0) host.invoke(NR.io_submit, [id, input(bytes), bytes.length]);
    sent = done;
  };
  for (; done < wanted; done += 1) {
    const at = list.getBigUint64(done * 8, true);
    let result: number;
    try {
      if (at > 0xffff_ffffn) fail(ERRNO.EFAULT);
      const iocb = host.fields(Number(at), IOCB);
      if (iocb.getUint16(16, true) === IOCB_CMD.POLL) {
        // The events of those before it go first.
        queue();
        submitPoll(host, id, at, iocb);
        sent = done + 1;
        continue;
      }
      // The operations run where the call is made: one that must not wait cannot be promised.
      if ((iocb.getInt32(12, true) & ~(RWF.HIPRI | RWF.DSYNC | RWF.SYNC)) !== 0) fail(ERRNO.EOPNOTSUPP);
      // What the operation itself answers is its event's; what stops it from starting is the call's.
      try {
        result = operate(host, iocb);
      } catch (error) {
        if (!(error instanceof SyscallError) || error.constructor !== SyscallError) throw error;
        if (error.errno === ERRNO.EBADF || error.errno === ERRNO.EINVAL || error.errno === ERRNO.EFAULT) throw error;
        result = -error.errno;
      }
      events.setBigUint64(done * IO_EVENT, iocb.getBigUint64(0, true), true);
      events.setBigUint64(done * IO_EVENT + 8, at, true);
      events.setBigInt64(done * IO_EVENT + 16, BigInt(result), true);
      if ((iocb.getUint32(56, true) & IOCB_FLAG_RESFD) !== 0) {
        const one = new Uint8Array(8);
        one[0] = 1;
        errnoOf(() => host.invoke(NR.write, [iocb.getInt32(60, true), input(one), 8]));
      }
    } catch (error) {
      if (error instanceof Fault) failure = -error.errno;
      else if (error instanceof SyscallError && error.constructor === SyscallError) failure = -error.errno;
      else throw error;
      break;
    }
  }
  queue();
  return done > 0 ? done : failure;
}

/**
 * `IOCB_CMD_POLL`: the kernel watches the file, and its event comes when one of those asked for
 * does. What the kernel takes is an event of 32 bytes that says what to watch.
 */
function submitPoll(host: ElfHost, id: number | bigint, at: bigint, iocb: DataView): void {
  const [events, rest] = [iocb.getBigUint64(24, true), [iocb.getBigUint64(32, true), iocb.getBigUint64(40, true)]];
  if (events > 0xffffn || rest.some((value) => value !== 0n) || iocb.getInt32(12, true) !== 0) fail(ERRNO.EINVAL);
  const poll = new DataView(new ArrayBuffer(IO_EVENT));
  poll.setBigUint64(0, iocb.getBigUint64(0, true), true);
  poll.setBigUint64(8, at, true);
  poll.setInt32(16, iocb.getInt32(20, true), true);
  poll.setUint32(20, (iocb.getUint32(56, true) & IOCB_FLAG_RESFD) !== 0 ? iocb.getInt32(60, true) + 1 : 0, true);
  poll.setUint32(24, Number(events), true);
  poll.setUint32(28, 1, true);
  host.invoke(NR.io_submit, [id, input(new Uint8Array(poll.buffer)), IO_EVENT]);
}

/** Has the next wait for events made under the signal mask of `length` bytes at `addr`. */
export function keepMask(host: ElfHost, addr: number, length: number): void {
  if (addr === 0) return;
  if (length !== SIGSET_SIZE) fail(ERRNO.EINVAL);
  host.invoke(NR.nuriteo_next_mask, [input(host.span(addr, SIGSET_SIZE)), SIGSET_SIZE]);
}

/** `io_getevents(ctx, min_nr, nr, events, timeout)`, and `io_pgetevents` with a signal mask after it. */
function ioGetevents(host: ElfHost): number {
  const [id, least, most, at, timeout] = [host.wide(0), host.long(1), host.long(2), host.ptr(3), host.ptr(4)];
  if (least < 0 || most < 0 || least > most) return -ERRNO.EINVAL;
  const room = Math.min(most, Math.floor(ROOM / IO_EVENT)) * IO_EVENT;
  host.span(at, room, RIGHT.write);
  const bytes = host.invoke(
    NR.io_getevents,
    [id, Math.min(least, room / IO_EVENT), output(room), room, timeout === 0 ? 0 : timespecAt(host, timeout)],
    [{ addr: at, length: room, written: "ret", unit: 1 }]
  );
  return bytes / IO_EVENT;
}

function ioPgetevents(host: ElfHost): number {
  const at = host.ptr(5);
  if (at !== 0) {
    // `struct __aio_sigset`: where the mask is, and its size.
    const mask = host.fields(at, 16);
    keepMask(host, host.address(mask.getBigUint64(0, true)), Number(mask.getBigUint64(8, true)));
  }
  return ioGetevents(host);
}

/** `io_cancel`: only a poll is ever in flight; the kernel knows it by its `iocb`. */
function ioCancel(host: ElfHost): number {
  const at = host.ptr(1);
  host.span(at, IOCB);
  return host.invoke(NR.io_cancel, [host.wide(0), at]);
}

const F_GETPIPE_SZ = 1032;
const FIONREAD = 0x541b;
const SPLICE_F_NONBLOCK = 2;
const O_ACCMODE = 3;
const O_RDONLY = 0;
const O_WRONLY = 1;

/**
 * `vmsplice(fd, iov, count, flags)`: memory to a pipe, or what a pipe holds to memory. The bytes
 * are copied, which a program cannot tell; `SPLICE_F_NONBLOCK` is the descriptor's `O_NONBLOCK`.
 */
function vmsplice(host: ElfHost): number {
  const fd = host.int(0);
  if ((host.uint(3) & ~SPLICE_FLAGS) !== 0) return -ERRNO.EINVAL;
  if (!isPipe(host, fd)) return -ERRNO.EBADF;
  const writes = (host.invoke(NR.fcntl, [fd, F_GETFL, 0]) & O_ACCMODE) === O_WRONLY;
  const nonblock = (host.uint(3) & SPLICE_F_NONBLOCK) !== 0;
  if (!writes) {
    if (nonblock && held(host, fd) === 0) return -ERRNO.EAGAIN;
    return readv(host) ?? 0;
  }
  // What fits is written and the rest is not waited for; only a full pipe is.
  const room = host.invoke(NR.nuriteo_pipe_room, [fd, host.uint(3)]);
  const count = host.count(2);
  if (count > IOV_MAX) return -ERRNO.EINVAL;
  const vectors = host.fields(host.ptr(1), count * IOVEC_SIZE);
  const data = new Uint8Array(Math.min(room, ROOM));
  let filled = 0;
  for (let at = 0; at < count && filled < data.length; at += 1) {
    const [base, length] = [low(vectors, at * IOVEC_SIZE), low(vectors, at * IOVEC_SIZE + 8)];
    const part = host.span(base, Math.min(length, data.length - filled));
    data.set(part, filled);
    filled += part.length;
  }
  return host.invoke(NR.write, [fd, input(data.subarray(0, filled)), filled]);
}

/** Whether a read of `fd` would not wait. */
function readable(host: ElfHost, fd: number): boolean {
  const pollfd = new DataView(new ArrayBuffer(POLLFD_SIZE));
  pollfd.setInt32(0, fd, true);
  pollfd.setInt16(4, POLLIN, true);
  const now = input(new Uint8Array(16));
  return host.invoke(NR.ppoll, [inout(new Uint8Array(pollfd.buffer)), 1, now, 0, SIGSET_SIZE]) > 0;
}

/**
 * Passes an answer a server put in a pipe to `/dev/fuse`, which takes it in one piece. What
 * `vmsplice` puts in a pipe on Linux is still the memory of the program, and libfuse counts on
 * it: where a file ended early it corrects the length in the header that is in the pipe already.
 * Here that was copied, so a length that is too much is made what there is.
 */
function answer(host: ElfHost, source: number, device: number, count: number): number {
  const bytes = host.take(NR.read, [source, output(Math.min(count, ROOM)), Math.min(count, ROOM)]);
  if (bytes.byteLength === 0) return 0;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength >= 16 && header.getUint32(0, true) > bytes.byteLength) {
    header.setUint32(0, bytes.byteLength, true);
  }
  return host.invoke(NR.write, [device, input(bytes), bytes.byteLength]);
}

/** How many bytes the pipe `fd` holds. */
function held(host: ElfHost, fd: number): number {
  return host.process.raw.invoke(NR.ioctl, [fd, FIONREAD, output(4)], ({ outputs: [bytes] }) =>
    bytes === undefined ? 0 : new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, true)
  );
}

/** Calls that report an address: the buffer and the `socklen_t` the kernel reads as its size and rewrites. */
function sized(
  nr: number,
  bufferAt: number,
  lead: (host: ElfHost, room: number) => { args: FrameArg[]; outs: Out[] }
): Call {
  return socketFirst((host) => {
    const late = nr === NR.recvfrom;
    const [addr, lengthAt] = [late ? host.anywhere(bufferAt) : host.ptr(bufferAt), host.ptr(bufferAt + 1)];
    const size = addr === 0 || lengthAt === 0 ? 0 : host.fields(lengthAt, 4).getInt32(0, true);
    if (size < 0) {
      host.descriptor(host.int(0));
      return -ERRNO.EINVAL;
    }
    const wanted = Math.min(size, ROOM);
    // What was received has an address or none, and only then is it looked at where that goes.
    const capacity = late || addr === 0 || lengthAt === 0 ? wanted : host.reach(addr, wanted, RIGHT.write);
    if (capacity === 0 && wanted > 0) return fail(ERRNO.EFAULT);
    const { args, outs } = lead(host, ROOM - capacity - 4);
    if (addr === 0 || lengthAt === 0) return host.invoke(nr, [...args, 0, 0, ...trailing(host, nr)], outs);
    const tail: Out[] = [
      { addr, length: capacity, written: "next", unit: 1 },
      { addr: lengthAt, length: 4, written: "all", unit: 1 }
    ];
    return host.invoke(
      nr,
      [...args, output(capacity), inout(host.span(lengthAt, 4, RIGHT.write)), ...trailing(host, nr)],
      [...outs, ...tail]
    );
  });
}

const SOL_SOCKET = 1;
const SO_DOMAIN = 39;
const SO_ACCEPTCONN = 30;

/** `call` on a socket: what is wrong with the descriptor is told before what is wrong with the memory. */
function socketFirst(call: Call): Call {
  return (host) => {
    try {
      return call(host);
    } catch (error) {
      if (!(error instanceof Fault) || error.errno !== ERRNO.EFAULT) throw error;
      const listening = host.process.raw.invoke(
        NR.getsockopt,
        [host.int(0), SOL_SOCKET, SO_ACCEPTCONN, output(4), inout(new Uint8Array([4, 0, 0, 0]))],
        (result) => result.outputs[0]?.[0] === 1
      );
      const nr = host.uint(REG.a7 - REG.a0);
      if ((nr === NR.accept || nr === NR.accept4) && !listening) return -ERRNO.EINVAL;
      throw error;
    }
  };
}

/** The option `getsockopt` asks for. `PACKET_HDRLEN` is asked about a version, which is where the answer goes. */
function optionName(host: ElfHost): number {
  const [level, name] = [host.int(1), host.int(2)];
  if (level !== SOL_PACKET || name !== PACKET_HDRLEN) return name;
  const version = host.fields(host.ptr(3), 4).getUint32(0, true);
  return name | (Math.min(version, 0x7fff) << 16);
}

/** `accept4`'s flags come after the address. */
function trailing(host: ElfHost, nr: number): FrameArg[] {
  return nr === NR.accept4 ? [host.int(3)] : [];
}

const fdOnly = (host: ElfHost): { args: FrameArg[]; outs: Out[] } => ({ args: [host.int(0)], outs: [] });

function fcntl(host: ElfHost): number {
  const [fd, cmd] = [host.int(0), host.int(1)];
  if ((cmd >= F_GETLK && cmd <= F_SETLKW) || (cmd >= F_OFD_GETLK && cmd <= F_OFD_SETLKW)) {
    const at = host.ptr(2);
    const asks = cmd === F_GETLK || cmd === F_OFD_GETLK;
    if ((host.descriptor(fd) & O.O_PATH) !== 0) return -ERRNO.EBADF;
    const lock = host.span(at, FLOCK_SIZE, asks ? RIGHT.write : RIGHT.read);
    return host.invoke(
      NR.nuriteo_fcntl_lock,
      [fd, cmd, input(lock), output(FLOCK_SIZE)],
      [{ addr: at, length: asks ? FLOCK_SIZE : 0, written: "all", unit: 1 }]
    );
  }
  if (cmd === F_SETOWN_EX || cmd === F_GETOWN_EX) {
    // The kernel has the kind of the owner above its id, in one number.
    if ((host.descriptor(fd) & O.O_PATH) !== 0) return -ERRNO.EBADF;
    const owner = host.fields(host.ptr(2), 8, cmd === F_SETOWN_EX ? RIGHT.read : RIGHT.write);
    if (cmd === F_SETOWN_EX) {
      const packed = (BigInt(owner.getInt32(0, true)) << 32n) | BigInt(owner.getUint32(4, true));
      return host.invoke(NR.fcntl, [fd, cmd, packed]);
    }
    const held = host.invoke(NR.fcntl, [fd, cmd, 0]);
    owner.setInt32(0, Math.floor(held / 2 ** 32), true);
    owner.setInt32(4, held % 2 ** 32, true);
    return 0;
  }
  if (cmd === F_SETFL) return host.invoke(NR.fcntl, [fd, cmd, openFlagsIn(host.int(2))]);
  const result = host.invoke(NR.fcntl, [fd, cmd, host.wide(2)]);
  return cmd === F_GETFL ? openFlagsOut(result) : result;
}

/** Whether `fd` is a socket of IPv6. */
function ofV6(host: ElfHost, fd: number): boolean {
  const args = [fd, SOL_SOCKET, SO_DOMAIN, output(4), inout(new Uint8Array([4, 0, 0, 0]))];
  try {
    return host.process.raw.invoke(
      NR.getsockopt,
      args,
      ({ outputs: [bytes] }) => bytes?.[0] === SYSCALL_FLAGS.socket.AF_INET6
    );
  } catch (error) {
    if (error instanceof SyscallError) return false;
    throw error;
  }
}

/** A `SIOCGIF` or `SIOCSIF` request: `nuriteo_netdevice` with the interface the `ifreq` names. */
function netdevice(host: ElfHost, fd: number, request: number): number {
  const at = host.ptr(2);
  if (request === NETDEVICE.SIOCGIFCONF) {
    const conf = host.fields(at, IFCONF.size, RIGHT.write);
    const buffer = Number(conf.getBigUint64(IFCONF.buffer, true));
    // With nowhere to put them, the call says how many bytes there are.
    const asked = buffer === 0 ? IFREQS * IFREQ.size : Math.max(0, conf.getInt32(IFCONF.length, true));
    const room = Math.min(asked, IFREQS * IFREQ.size);
    const written = host.invoke(
      NR.nuriteo_netdevice,
      [fd, request, input(new Uint8Array(1)), 0, output(room), room],
      buffer === 0 ? [] : [{ addr: buffer, length: room, written: "ret", unit: 1 }]
    );
    conf.setInt32(IFCONF.length, written, true);
    return 0;
  }
  const ifreq = host.span(at, IFREQ.size, RIGHT.write);
  const end = ifreq.subarray(0, IFREQ.name).indexOf(0);
  const name = new Uint8Array((end < 0 ? IFREQ.name : end) + 1);
  name.set(ifreq.subarray(0, name.length - 1));
  const fields = host.fields(at, IFREQ.size);
  const addressed = request === NETDEVICE.SIOCSIFADDR || request === NETDEVICE.SIOCSIFNETMASK;
  // The flags are 16 bits, and what is after them is not theirs.
  const value =
    request === NETDEVICE.SIOCSIFFLAGS
      ? fields.getUint16(IFREQ.name, true)
      : fields.getUint32(addressed ? IFREQ.address : IFREQ.name, true);
  host.invoke(
    NR.nuriteo_netdevice,
    [fd, request, input(name), value, output(IFREQ.size), IFREQ.size],
    [{ addr: at, length: IFREQ.size, written: "ret", unit: 1 }]
  );
  return 0;
}

/**
 * `SIOCADDRT` and `SIOCDELRT`: the interface is there by the address of its name, and for the
 * kernel by its index.
 */
function changeRoute(host: ElfHost, fd: number, request: number): number {
  const entry = host.span(host.ptr(2), RTENTRY.size, RIGHT.read).slice();
  const fields = new DataView(entry.buffer);
  const device = Number(fields.getBigUint64(RTENTRY.device, true));
  if (device !== 0) {
    const name = host.cstring(device);
    const index = host.process.raw.invoke(
      NR.nuriteo_netdevice,
      [fd, NETDEVICE.SIOCGIFINDEX, input(name), 0, output(IFREQ.size), IFREQ.size],
      ({ outputs: [answer] }) => answer?.slice(IFREQ.name, IFREQ.name + 4)
    );
    fields.setBigUint64(RTENTRY.device, 0n, true);
    entry.set(index ?? [], RTENTRY.device);
  }
  return host.invoke(NR.ioctl, [fd, request, input(entry)]);
}

/** The flags of the interface that the `ifreq` of a request names. */
function interfaceFlags(host: ElfHost, fd: number): number {
  const name = host.span(host.ptr(2), IFREQ.name).slice();
  name[IFREQ.name - 1] = 0;
  return host.process.raw.invoke(
    NR.nuriteo_netdevice,
    [fd, NETDEVICE.SIOCGIFFLAGS, input(name.subarray(0, name.indexOf(0) + 1)), 0, output(IFREQ.size), IFREQ.size],
    ({ outputs: [answer] }) => answer?.[IFREQ.name] ?? 0
  );
}

/**
 * `SIOCETHTOOL`: whether there is a carrier, and nothing else of the hardware there is none of.
 * The structure of the request is where the `ifreq` says, and begins with what is asked.
 */
function ethtool(host: ElfHost, fd: number): number {
  const ifreq = host.fields(host.ptr(2), IFREQ.size);
  const flags = interfaceFlags(host, fd);
  const asked = Number(ifreq.getBigUint64(IFREQ.name, true));
  if (host.fields(asked, 4).getUint32(0, true) !== ETHTOOL_GLINK) return -ERRNO.EOPNOTSUPP;
  host.fields(asked, 8, RIGHT.write).setUint32(4, (flags & IFF_RUNNING) === 0 ? 0 : 1, true);
  return 0;
}

/** `TUNSETIFF`: the kernel takes the name that is asked for, and then says the one it gave. */
function attachTun(host: ElfHost, fd: number): number {
  const ifreq = host.span(host.ptr(2), IFREQ.size, RIGHT.write);
  host.invoke(NR.ioctl, [fd, IOCTL.TUNSETIFF >>> 0, input(ifreq)]);
  const named = host.process.raw.invoke(NR.ioctl, [fd, IOCTL.TUNGETIFF >>> 0, output(IFREQ.size)], (result) =>
    result.outputs[0]?.slice(0, IFREQ.name)
  );
  ifreq.set(named ?? []);
  return 0;
}

/**
 * `LOOP_SET_STATUS` and `LOOP_GET_STATUS`, whose `struct loop_info` Linux takes as another
 * layout of `struct loop_info64`. The offsets are of the fields of each that have a use here.
 */
const LOOP_STATUS = { set: 0x4c02, get: 0x4c03, size: 160, size64: 232 } as const;
const LOOP_INFO = { number: 0, inode: 8, offset: 20, flags: 32, name: 36 } as const;
const LOOP_INFO64 = { inode: 8, offset: 24, number: 40, flags: 52, name: 56 } as const;
const LOOP_NAME = 64;

function loopStatus(host: ElfHost, fd: number, request: number): number {
  const at = host.ptr(2);
  const right = request === LOOP_STATUS.set ? RIGHT.read : RIGHT.write;
  const old = host.fields(at, LOOP_STATUS.size, right);
  const oldBytes = host.span(at, LOOP_STATUS.size, right);
  if (request === LOOP_STATUS.set) {
    const status = new Uint8Array(LOOP_STATUS.size64);
    const fields = new DataView(status.buffer);
    fields.setBigUint64(LOOP_INFO64.offset, BigInt(old.getUint32(LOOP_INFO.offset, true)), true);
    fields.setUint32(LOOP_INFO64.flags, old.getUint32(LOOP_INFO.flags, true), true);
    status.set(oldBytes.subarray(LOOP_INFO.name, LOOP_INFO.name + LOOP_NAME), LOOP_INFO64.name);
    return host.invoke(NR.ioctl, [fd, IOCTL.LOOP_SET_STATUS64, input(status)]);
  }
  const status = host.process.raw.invoke(
    NR.ioctl,
    [fd, IOCTL.LOOP_GET_STATUS64, output(LOOP_STATUS.size64)],
    (result) => result.outputs[0]?.slice()
  );
  if (status === undefined) return -ERRNO.EIO;
  const fields = new DataView(status.buffer, status.byteOffset, status.byteLength);
  const offset = fields.getBigUint64(LOOP_INFO64.offset, true);
  if (offset >> 31n !== 0n) return -ERRNO.EOVERFLOW;
  oldBytes.fill(0);
  old.setBigUint64(LOOP_INFO.inode, fields.getBigUint64(LOOP_INFO64.inode, true), true);
  old.setUint32(LOOP_INFO.number, fields.getUint32(LOOP_INFO64.number, true), true);
  old.setUint32(LOOP_INFO.offset, Number(offset), true);
  old.setUint32(LOOP_INFO.flags, fields.getUint32(LOOP_INFO64.flags, true), true);
  oldBytes.set(status.subarray(LOOP_INFO64.name, LOOP_INFO64.name + LOOP_NAME), LOOP_INFO.name);
  return 0;
}

/** `FICLONE`, `FICLONERANGE` and `FIDEDUPERANGE`. */
const CLONE_REQUESTS: ReadonlySet<number> = new Set([0x40049409, 0x4020940d, 0xc0189436]);
const SIOCATMARK = 0x8905;
const SO_TYPE = 3;
const SOCK_STREAM = 1;

/** An option of the socket `fd` whose value is a small number, or an error. */
function socketOption(host: ElfHost, fd: number, option: number): number {
  const args = [fd, SOL_SOCKET, option, output(4), inout(new Uint8Array([4, 0, 0, 0]))];
  return errnoOf(() => host.process.raw.invoke(NR.getsockopt, args, ({ outputs: [bytes] }) => bytes?.[0] ?? 0));
}

/** Whether `fd` is a stream socket. */
const isStream = (host: ElfHost, fd: number): boolean => socketOption(host, fd, SO_TYPE) === SOCK_STREAM;

const MSG_TRUNC = 0x20;
const SO_PROTOCOL = 38;
const IPPROTO_TCP = 6;

/** Whether a receive drops what it takes, as `MSG_TRUNC` of TCP asks: the program's memory stays as it is. */
const drops = (host: ElfHost, flags: number): boolean =>
  (flags & MSG_TRUNC) !== 0 && socketOption(host, host.int(0), SO_PROTOCOL) === IPPROTO_TCP;

/** `getcwd`: that the path is too long for the room is told before that the room is not there. */
function getcwd(host: ElfHost): number {
  const path = host.take(NR.getcwd, [output(PAGE), PAGE]);
  if (path.length > host.count(1)) return -ERRNO.ERANGE;
  host.put(host.ptr(0), path);
  return path.length;
}

/** `TCGETA` and the `TCSETA` requests: `TCGETS` and `TCSETS` by the smaller structure. */
function termio(host: ElfHost, fd: number, request: number): number {
  const at = host.ptr(2);
  const termios = host.filled(NR.ioctl, [fd, IOCTL.TCGETS >>> 0, output(TERMIOS_SIZE)]);
  const right = request === TERMIO.TCGETA ? RIGHT.write : RIGHT.read;
  const [old, now] = [host.fields(at, TERMIO_SIZE, right), new DataView(termios.buffer)];
  const bytes = host.span(at, TERMIO_SIZE, right);
  if (request === TERMIO.TCGETA) {
    for (let flag = 0; flag < 4; flag += 1) old.setUint16(flag * 2, now.getUint32(flag * 4, true) & 0xffff, true);
    bytes.set(termios.subarray(TERMIOS_LINE, TERMIOS_LINE + TERMIO_SIZE - TERMIO_LINE - 1), TERMIO_LINE);
    return 0;
  }
  for (let flag = 0; flag < 4; flag += 1) now.setUint16(flag * 4, old.getUint16(flag * 2, true), true);
  termios.set(bytes.subarray(TERMIO_LINE, TERMIO_SIZE - 1), TERMIOS_LINE);
  // The three ways to set them are in the same order.
  return host.invoke(NR.ioctl, [fd, (IOCTL.TCSETS >>> 0) + request - TERMIO.TCSETA, input(termios)]);
}

function ioctl(host: ElfHost): number {
  const [fd, request] = [host.int(0), host.uint(1)];
  const v6 = request === IOCTL.SIOCSIFADDR && ofV6(host, fd);
  if (NETDEVICES.has(request) && !v6) return netdevice(host, fd, request);
  if (TERMIOS.has(request)) return termio(host, fd, request);
  if (request === LOOP_STATUS.set || request === LOOP_STATUS.get) return loopStatus(host, fd, request);
  if (request === PAGEMAP_SCAN) return scanPages(host, fd, host.ptr(2));
  if (USERFAULT_IOCTLS.has(request)) return userfaultRequest(host, fd, request, host.ptr(2));
  if (request === IOCTL.TUNSETIFF >>> 0) return attachTun(host, fd);
  if (request === SIOCETHTOOL) return ethtool(host, fd);
  if (request >= SIOCDEVPRIVATE && request < SIOCDEVPRIVATE + 16) {
    // What the driver of an interface has for itself, if there is one: those here have nothing.
    interfaceFlags(host, fd);
    return -ERRNO.EOPNOTSUPP;
  }
  if (request === IOCTL.SIOCADDRT || request === IOCTL.SIOCDELRT) return changeRoute(host, fd, request);
  const shape = IOCTLS.get(request);
  if (shape === undefined) {
    if ((host.descriptor(fd) & O.O_PATH) !== 0) return -ERRNO.EBADF;
    // No filesystem here shares the blocks of one file with another.
    if (CLONE_REQUESTS.has(request)) return -ERRNO.EOPNOTSUPP;
    if (request === SIOCATMARK && isStream(host, fd)) {
      // Without urgent data there is no mark to be at.
      host.fields(host.ptr(2), 4, RIGHT.write).setInt32(0, 0, true);
      return 0;
    }
    host.unsupported(1, request);
    return -ERRNO.ENOTTY;
  }
  if (shape.dir === "none") return host.invoke(NR.ioctl, [fd, request, 0]);
  if (shape.dir === "value") return host.invoke(NR.ioctl, [fd, request, host.wide(2)]);
  const at = host.ptr(2);
  if (shape.dir === "in") return host.invoke(NR.ioctl, [fd, request, input(host.span(at, shape.size))]);
  // A file that knows no such request is `ENOTTY` wherever the answer was to go, which is looked at last.
  return host.invoke(
    NR.ioctl,
    [fd, request, output(shape.size)],
    [{ addr: at, length: shape.size, written: "all", unit: 1 }]
  );
}

/**
 * The `prctl` options the kernel's `prctl` lacks: those that are calls of their own in the kernel,
 * for the name they take or give is in the memory of the program, and riscv64's.
 */
const PRCTL_CALLS: readonly (readonly [name: string, option: number, call: (host: ElfHost) => number])[] = [
  [
    "PR_SET_NAME",
    15,
    (host) => {
      // The kernel takes what comes before a zero byte.
      const name = host.cstring(host.ptr(1)).subarray(0, COMM_SIZE);
      return host.invoke(NR.nuriteo_set_comm, [input(name), name.length]);
    }
  ],
  [
    "PR_GET_NAME",
    16,
    (host) => {
      const at = host.span(host.ptr(1), COMM_SIZE, RIGHT.write);
      const name = host.take(NR.nuriteo_get_comm, [output(COMM_SIZE), COMM_SIZE]);
      at.fill(0);
      at.set(name);
      return 0;
    }
  ],
  [
    "PR_RISCV_SET_ICACHE_FLUSH_CTX",
    71,
    (host) => {
      // On or off, for the process or the thread. Another hart sees what one wrote after its own
      // `fence.i` whether or not the program said that it would do so itself.
      const [context, scope] = [host.long(1), host.long(2)];
      return (context === 0 || context === 1) && (scope === 0 || scope === 1) ? 0 : -ERRNO.EINVAL;
    }
  ]
];
/** `PR_RISCV_V_SET_CONTROL` and `PR_RISCV_V_GET_CONTROL`: whether the thread may use vector instructions, and programs it runs. */
const VECTOR_CONTROL = { set: 69, get: 70, now: 3, on: 2 } as const;

/** Tells the hart what the kernel keeps of them, which is the thread's and outlives its program. */
export function learnVectors(host: ElfHost): void {
  const may = (host.invoke(NR.prctl, [VECTOR_CONTROL.get, 0, 0, 0, 0]) & VECTOR_CONTROL.now) === VECTOR_CONTROL.on;
  if (!may) host.machine.vectors = VECTORS.denied;
  else if (host.machine.vectors === VECTORS.denied) host.machine.vectors = VECTORS.allowed;
}

const PRCTLS = new Map(PRCTL_CALLS.map(([, option, call]) => [option, call]));

/** The names of the `prctl` options done here, for the table of what is supported. */
export const ELF_PRCTLS: readonly string[] = PRCTL_CALLS.map(([name]) => name);

/** Reads `length` bytes of `fd` from `offset` into memory at `addr`, and returns how many the file has; the rest stays zero. */
function loadFile(host: ElfHost, fd: number, offset: number, addr: number, length: number): number {
  for (let done = 0; done < length;) {
    const want = Math.min(length - done, ROOM);
    const got = host.invoke(
      NR.pread64,
      [fd, output(want), want, offset + done],
      [{ addr: addr + done, length: want, written: "ret", unit: 1, filling: true }]
    );
    if (got === 0) return done;
    done += got;
  }
  return length;
}

/**
 * Reads the file mapped at `addr`, which the kernel was told of (elf/files.ts), into the
 * `length` bytes there, and returns how many it has; the rest stays as it is.
 */
function loadMapped(host: ElfHost, addr: number, length: number): number {
  for (let done = 0; done < length;) {
    const want = Math.min(length - done, ROOM);
    const got = host.invoke(
      NR.nuriteo_map_read,
      [addr + done, output(want), want],
      [{ addr: addr + done, length: want, written: "ret", unit: 1, filling: true }]
    );
    if (got === 0) return done;
    done += got;
  }
  return length;
}

/** `loadMapped`, where the kernel may not know of the file, as it does not of a device: that is zeros then. */
function reloadMapped(host: ElfHost, addr: number, length: number): void {
  try {
    loadMapped(host, addr, length);
  } catch (error) {
    if (!(error instanceof SyscallError) || error.constructor !== SyscallError) throw error;
  }
}

/** Marks the pages of a mapping at `addr` that are past the end of its file, which has `there` bytes of it. */
function markPastEnd(host: ElfHost, addr: number, length: number, there: number): void {
  const [from, end] = [addr + pageUp(there), addr + pageUp(length)];
  if (from < end) markPages(host, from, end - from, KIND.pastEnd, true);
}

const markPages = (host: ElfHost, addr: number, length: number, mark: number, on: boolean): void =>
  (inWindow(addr) ? host.window : host.space).mark(addr, length, mark, on);

/**
 * The program touched the page at `page`, past the end of the file mapped there. When the file
 * has become longer, as one that is mapped first and then given its size, the pages it now has
 * are read and this is true.
 */
function followFile(host: ElfHost, page: number): boolean {
  try {
    return inWindow(page) ? followShared(host, page) : followOwn(host, page);
  } catch (error) {
    // No file is mapped there as far as the kernel knows: what it does not follow does not grow.
    if (error instanceof SyscallError && error.constructor === SyscallError) return false;
    throw error;
  }
}

/** `followFile` in the memory processes share, where one of them reads the file for all. */
function followShared(host: ElfHost, page: number): boolean {
  const got = host.window.refill(page);
  if (got === undefined) return false;
  const { end, from } = got;
  if (from !== undefined) {
    const { bytes } = host.window;
    const copy = copyBehind(host, page);
    try {
      for (let at = from; at < end; at += ROOM) {
        const length = Math.min(ROOM, end - at);
        // Another thread may unmap it meanwhile, and then the file is not found there.
        const held = host.sys.nuriteo_map_read(at, length);
        const to = at - WINDOW;
        bytes.fill(0, to, to + length);
        bytes.set(held, to);
        if (copy !== undefined) bytes.copyWithin(copy - WINDOW + at - page, to, to + length);
      }
    } finally {
      host.window.ready(from);
    }
  }
  host.window.mark(page, end - page, KIND.pastEnd, false);
  return true;
}

/** `followFile` in the process's own memory. */
function followOwn(host: ElfHost, page: number): boolean {
  const end = host.space.lostFrom(page);
  const behind = fileBehind(host, page);
  for (let at = page; at < end;) {
    const held = host.sys.nuriteo_map_read(at, Math.min(ROOM, end - at));
    for (let done = 0; done < held.byteLength; done += PAGE) {
      const data = held.subarray(done, done + PAGE);
      const start = at + done;
      host.space.gainPage(start, () => {
        const copies = behind === undefined ? [start] : [start, behind.copy + start - behind.start];
        for (const copy of copies) {
          host.bytes.fill(0, copy, copy + PAGE);
          host.bytes.set(data, copy);
        }
      });
    }
    if (held.byteLength < PAGE || held.byteLength % PAGE !== 0) return at > page || held.byteLength > 0;
    at += held.byteLength;
  }
  return true;
}

/** The bytes of one part of a mapping `nuriteo_map_stale` and `nuriteo_map_over` tell of, and how many are asked for. */
const PART = 16;
const PARTS = 64;

/** The parts of mappings in `records`: the address and the length of each, in whole pages. */
function partsIn(records: Uint8Array): (readonly [addr: number, length: number])[] {
  const fields = new DataView(records.buffer, records.byteOffset, records.byteLength);
  return Array.from({ length: records.byteLength / PART }, (_, index) => {
    const from = pageDown(Number(fields.getBigUint64(index * PART, true)));
    return [from, pageUp(Number(fields.getBigUint64(index * PART + 8, true))) - from] as const;
  });
}

/** Files the program has mapped shared were written: its memory shows that. */
function showWritten(host: ElfHost): void {
  for (;;) {
    const parts = partsIn(host.sys.nuriteo_map_stale(PART * PARTS));
    for (const [addr, length] of parts) refreshShared(host, addr, length);
    if (parts.length < PARTS) return;
  }
}

/**
 * `call`, which reads or writes the file of its argument `fdAt`, at its argument `at` or where
 * the descriptor is, as many bytes as its argument `count` says or else any: what the program
 * stored to mappings of those bytes is in the file first.
 */
function coherent(call: Call, fdAt = 0, at?: number, count?: number): Call {
  return (host) => {
    if (host.space.sharedTable !== 0) {
      const offset = at === undefined ? -1 : host.wide(at);
      const length = count === undefined ? Number.MAX_SAFE_INTEGER : host.count(count);
      const args = [host.int(fdAt), offset, length, output(PART * PARTS), PART * PARTS];
      const parts = host.process.raw.invoke(NR.nuriteo_map_over, args, ({ value, outputs: [records] }) =>
        value > 0 && records !== undefined ? records.slice(0, value) : new Uint8Array(0)
      );
      for (const [addr, size] of partsIn(parts)) syncShared(host, addr, size);
    }
    return call(host);
  };
}

/** The bytes of one record of `nuriteo_map_cuts`, and how many are asked for at once. */
const CUT = 24;
const CUTS = 64;

/**
 * Files the program has mapped were made shorter: the rest of the last page each still has is
 * zeros, and the pages past that are past the end of the file, as when they were mapped so.
 */
function loseFiles(host: ElfHost): void {
  const records = host.sys.nuriteo_map_cuts(CUT * CUTS);
  const fields = new DataView(records.buffer, records.byteOffset, records.byteLength);
  const [table, kept] = [filesOf(host), new Map<number, number>()];
  for (let at = 0; at < records.byteLength; at += CUT) {
    const [tail, start, end] = [0, 8, 16].map((field) => Number(fields.getBigUint64(at + field, true))) as [
      number,
      number,
      number
    ];
    if (inWindow(tail)) {
      if (start > tail) kept.set(tail, start);
      host.window.mark(start, end - start, KIND.pastEnd, true);
      continue;
    }
    // A page of a private mapping that the program stored to is its own, and keeps what it has.
    // Which those are is not known, so it is so for every one that it may store to.
    const file = table.find((other) => tail >= other.start && tail < other.end);
    if (start > tail && (file === undefined || file.shared || !file.changed)) kept.set(tail, start);
    host.space.losePages(start, end);
  }
  for (const [tail, start] of kept) {
    if (!host.mapped(tail, start - tail)) continue;
    host.held(tail, start - tail).fill(0);
    const behind = fileBehind(host, tail);
    if (behind === undefined) continue;
    const copy = behind.copy + tail - behind.start;
    const [bytes, base] = inWindow(copy) ? [host.window.bytes, WINDOW] : [host.bytes, 0];
    bytes.fill(0, copy - base, copy - base + start - tail);
  }
}

const F_GET_SEALS = 1034;
/** `F_SEAL_WRITE | F_SEAL_FUTURE_WRITE`. */
const SEALED_WRITES = 8 | 16;

/** Whether `fd` is a file `memfd_create` made that was sealed against writing. */
function writeSealed(host: ElfHost, fd: number): boolean {
  try {
    return (host.invoke(NR.fcntl, [fd, F_GET_SEALS, 0]) & SEALED_WRITES) !== 0;
  } catch (error) {
    // No memfd: it has no seals.
    if (error instanceof SyscallError && error.constructor === SyscallError) return false;
    throw error;
  }
}

const MAP_PRIVATE = 2;
const MAP_SHARED_VALIDATE = 3;
const MAP_TYPE = 0xf;
/** The flags of Linux's `LEGACY_MAP_MASK`, all that `MAP_SHARED_VALIDATE` lets through here. */
const MAP_LOCKED = 0x2000;
const MAP_KNOWN = 0x17f93f;

/** The first page of `[addr, addr + length)` that is sealed (`mseal`), or undefined. */
function sealedFrom(host: ElfHost, addr: number, length: number): number | undefined {
  const far = inWindow(addr);
  const [rights, base] = far ? [host.machine.windowRights, WINDOW] : [host.machine.rights, 0];
  if (!rights.guarded || length <= 0) return undefined;
  const [first, end] = [pageDown(addr - base) / PAGE, Math.min(pageUp(addr - base + length) / PAGE, rights.pages)];
  const run = rights.guardRuns(first, end).find(([, , guards]) => (guards & GUARD.sealed) !== 0);
  return run === undefined ? undefined : base + run[0] * PAGE;
}

/** Whether any page of `[addr, addr + length)` is sealed. */
function isSealed(host: ElfHost, addr: number, length: number): boolean {
  return sealedFrom(host, addr, length) !== undefined;
}

/**
 * `mseal`: what is mapped there stays as it is. It is this runner that changes mappings, and so
 * this runner that keeps to it; a child has its parent's seals, and another program none.
 */
function mseal(host: ElfHost): number {
  const [addr, length] = [host.place(0), pageUp(host.count(1))];
  if (host.long(2) !== 0 || addr % PAGE !== 0 || host.machine.high(REG.a0 + 1) !== 0) return -ERRNO.EINVAL;
  if (length === 0) return 0;
  if (!host.mapped(addr, length)) return -ERRNO.ENOMEM;
  (inWindow(addr) ? host.window : host.space).guard(addr, length, GUARD.sealed, true);
  return 0;
}

/** What is mapped in a range, if anything, is no file's any more, and no userfaultfd watches it. */
function forgetMapped(host: ElfHost, addr: number, length: number): void {
  forgetFiles(host, addr, length);
  forgetWatched(host, addr, length);
}

/** `brk`: what the heap grows by is locked when all that is mapped is. */
function brk(host: ElfHost): number {
  const { space } = host;
  const [, end] = space.breaks;
  // No heap reaches where no memory is.
  if (host.machine.high(REG.a0) !== 0) return end;
  const [to, from] = [host.near(0), pageUp(end)];
  const more = pageUp(to) - from;
  if (more < 0 && to >= space.breaks[0]) {
    if (isSealed(host, pageUp(to), -more)) return end;
    space.unlock(pageUp(to), -more);
    forgetWatched(host, pageUp(to), -more);
  }
  if (more <= 0 || !space.locksNew) return space.brk(to);
  try {
    askLocked(host, more);
  } catch (error) {
    if (error instanceof SyscallError) return end;
    throw error;
  }
  const at = space.brk(to);
  if (at === to) space.lock(from, more);
  return at;
}

function mmap(host: ElfHost): number {
  const [length, flags] = [pageUp(host.count(1)), host.int(3)];
  const locks = (flags & MAP_LOCKED) !== 0 || host.space.locksNew;
  return mapLocked(host, locks ? length : 0, () => {
    const at = mapMemory(host);
    if (at < 0) return at;
    // What was locked at the address is no longer there.
    host.space.unlock(at, length);
    if (locks) host.space.lock(at, length);
    return at;
  });
}

const S_IFMT = 0o170000;
const S_IFIFO = 0o010000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFBLK = 0o060000;
const S_IFCHR = 0o020000;
const S_IFSOCK = 0o140000;
/** The device `/dev/zero` is, and where the offsets of a file end. */
const DEV_ZERO = (1 << 8) | 5;
const MAX_OFFSET = 2 ** 63;
const NO_PAGES: ReadonlySet<number> = new Set([S_IFCHR, S_IFDIR, S_IFIFO, S_IFSOCK]);

/** The device number of what `fd` has open when that has no pages of its own, 0 for what is no device. */
function deviceOf(host: ElfHost, fd: number): number | undefined {
  const { st_mode: mode, st_rdev: device } = host.sys.fstat(fd);
  if (!NO_PAGES.has(mode & S_IFMT)) return undefined;
  return (mode & S_IFMT) === S_IFCHR ? Number(device) : 0;
}

function mapMemory(host: ElfHost): number {
  const [length, prot, flags, fd, offset] = [host.count(1), host.int(2), host.int(3), host.int(4), host.long(5)];
  const fixed = (flags & (MAP_FIXED | MAP_FIXED_NOREPLACE)) !== 0;
  const unnamed = (flags & MAP_ANONYMOUS) !== 0;
  const access = unnamed ? undefined : host.descriptor(fd) & O_ACCMODE;
  // /dev/zero shared is memory that is shared and of no file.
  const device = unnamed || length === 0 ? undefined : deviceOf(host, fd);
  const anonymous = unnamed || (device === DEV_ZERO && (flags & MAP_SHARED) !== 0);
  // Without MAP_FIXED the address is a hint, which may be anywhere in 64 bits and is not taken.
  if (fixed && host.machine.high(REG.a0) !== 0 && !inWindow(host.place(0))) return -ERRNO.ENOMEM;
  if (fixed && host.uint(0) % PAGE !== 0) return -ERRNO.EINVAL;
  const hint = fixed ? host.uint(0) : 0;
  if (length === 0 || offset % PAGE !== 0) return -ERRNO.EINVAL;
  // The end is past what an offset can be, which a negative one is as well.
  if (!unnamed && (offset < 0 || offset + pageUp(length) > MAX_OFFSET)) return -ERRNO.EOVERFLOW;
  const type = flags & MAP_TYPE;
  if (type !== MAP_SHARED && type !== MAP_PRIVATE && (anonymous || type !== MAP_SHARED_VALIDATE)) return -ERRNO.EINVAL;
  if (type === MAP_SHARED_VALIDATE && (flags & ~MAP_KNOWN) !== 0) return -ERRNO.EOPNOTSUPP;
  const [sharing, writes] = [(flags & MAP_SHARED) !== 0, (prot & PROT.write) !== 0];
  const growsDown = (flags & MAP_GROWSDOWN) !== 0;
  if (growsDown && sharing) return -ERRNO.EINVAL;
  // A file is mapped only when it can be read, and shared for writing when it can be written too.
  if (access === O_WRONLY) return -ERRNO.EACCES;
  if (access === O_RDONLY && sharing && writes) return -ERRNO.EACCES;
  // A directory, a pipe, a socket and most devices have no pages.
  if (device !== undefined && device !== DEV_ZERO) return -ERRNO.ENODEV;
  if (length > host.machine.limit) return -ERRNO.ENOMEM;
  if (!anonymous && !fixed && sharing) {
    const ring = mapRing(host, fd, offset, length);
    if (ring !== undefined) return ring;
  }
  if (access === O.O_RDWR && !fixed && sharing && offset === 0) {
    const kept = prot & PROT.all;
    const records = mapRecords(host, fd, length, kept) ?? mapFrames(host, fd, length, kept);
    if (records !== undefined) return records;
  }
  // A memfd sealed against writing is not mapped shared for writing either.
  const sealed = !anonymous && sharing && access === O.O_RDWR && writeSealed(host, fd);
  if (sealed && writes) return -ERRNO.EPERM;
  // What the program writes to a shared mapping of a file goes back to the file (elf/shared.ts),
  // now or once `mprotect` lets it.
  const shared = !anonymous && sharing && access === O.O_RDWR && !sealed;
  // Address space kept for later: nothing is written there until `mprotect` gives access.
  const reserved = anonymous && (prot & PROT.all) === 0;
  // At an address in the window, which the program got there by a shared mapping of it, there is
  // only what is shared.
  const chosen = fixed ? host.place(0) : 0;
  const far = inWindow(chosen);
  const replaces = fixed && (flags & MAP_FIXED_NOREPLACE) === 0;
  if (replaces && isSealed(host, chosen, length)) return -ERRNO.EPERM;
  if (far && (!sharing || (flags & MAP_FIXED_NOREPLACE) !== 0)) return -ERRNO.ENOMEM;
  // Shared with no file: what a forked child shares with its parent (elf/window.ts). At an
  // address the program chose outside the window it is the process's own, and a child gets a copy.
  if (anonymous && sharing && (far || (!fixed && !reserved)) && host.window.available) {
    if (far) releaseWindow(host, chosen, length);
    const at = host.window.map(length, { at: chosen });
    if (at >= 0) host.window.protect(at, length, prot & PROT.all);
    // Of a /dev/zero that is open to be read: `mprotect` does not make it writable.
    if (at >= 0 && access === O_RDONLY) host.window.mark(at, length, KIND.readOnly, true);
    return at;
  }
  // A file mapped shared for writing is there too, with every process that maps it.
  if (shared && (far || !fixed)) {
    if (far) releaseWindow(host, chosen, length);
    const fill = (addr: number): void => void loadMapped(host, addr, length);
    const got = mapFar(host, fd, offset, length, fill, { at: chosen });
    if (typeof got === "number") return got;
    if (got !== undefined) {
      return settleFar(host, got, length, prot & PROT.all);
    }
  }
  // One that is only read is there when others have it there, to see what they store.
  if (sharing && !shared && !anonymous && !fixed && !writes && (prot & PROT.exec) === 0) {
    const got = mapFar(host, fd, offset, length, () => {}, { writable: false, join: true });
    if (got !== undefined && typeof got !== "number") {
      const at = settleFar(host, got, length, prot & PROT.all);
      // `mprotect` does not make it writable.
      host.window.mark(at, length, KIND.readOnly, true);
      return at;
    }
  }
  if (far) return -ERRNO.ENOMEM;
  let at: number | undefined;
  if (fixed) {
    if ((flags & MAP_FIXED_NOREPLACE) !== 0 && !host.space.free(hint, hint + pageUp(length))) return -ERRNO.EEXIST;
    releaseShared(host, hint, length);
    if (!host.space.mapAt(hint, length, reserved)) return -ERRNO.ENOMEM;
    forgetMapped(host, hint, length);
    at = hint;
  } else at = host.space.map(length, 0, reserved);
  if (at === undefined) return -ERRNO.ENOMEM;
  if (!anonymous) {
    const start = at;
    const load = (addr: number): void => void loadMapped(host, addr, length);
    const runs = (prot & PROT.exec) === 0 ? 0 : MAPPED.runs;
    let there: number | undefined;
    try {
      if (shared) there = mapShared(host, fd, offset, start, length, load);
      else {
        there = tellMapped(host, fd, offset, start, length, (sharing ? MAPPED.readOnly : MAPPED.private) + runs);
        if (there === undefined) {
          const read = loadFile(host, fd, offset, start, length);
          // A device has no end, and what Linux does with one that does is its own affair.
          there = (host.sys.fstat(fd).st_mode & S_IFMT) === S_IFREG ? read : length;
        } else if (there > 0) load(start);
      }
    } catch (error) {
      host.space.unmap(start, length);
      host.sys.nuriteo_mapped(-1, start, pageUp(length), 0, MAPPED.nothing, 0);
      throw error;
    }
    if (there < 0) {
      host.space.unmap(start, length);
      return there;
    }
    const path = pathOf(host.sys, fd);
    if (path === undefined) host.space.noteFilesLost();
    else noteFile(host, { path, start, end: start + pageUp(length), offset, shared: sharing, changed: writes });
    markPastEnd(host, start, length, there);
    if (sharing && !shared) host.space.mark(start, length, KIND.readOnly, true);
  }
  if (growsDown) host.space.mark(at, length, KIND.growsDown, true);
  if (anonymous && access === O_RDONLY) host.space.mark(at, length, KIND.readOnly, true);
  if (sharing) host.space.mark(at, length, KIND.shared, true);
  // Only now that the file is there may anything use it.
  host.space.protect(at, length, prot & PROT.all);
  return at;
}

/** Gives the program its rights to a mapping of a file in the memory processes share, with those it had by another. */
function settleFar(host: ElfHost, { addr, there, joined, had }: Far, length: number, prot: number): number {
  host.window.protect(addr, length, prot);
  for (const [at, bytes, kind] of had) host.window.protect(at, bytes, prot | (kind & PROT.all));
  markPastEnd(host, addr, length, there);
  // Whoever had the pages may have mapped fewer of them.
  if (joined && there > 0) followFile(host, addr + pageUp(there) - PAGE);
  return addr;
}

/** What is mapped of the window at `addr` goes: what changed is written back first. */
function releaseWindow(host: ElfHost, addr: number, length: number): number {
  releaseShared(host, addr, length);
  const result = unmapFar(host, addr, length);
  forgetWatched(host, addr, length);
  return result;
}

const RLIMIT_DATA = 2;
const RLIMIT_AS = 9;
/** Room kept for the main stack, which counts toward no limit until the program uses it. */
const STACK_SIZE = 8 << 20;
/** As much as a program gets that asked for more, by `RLIMIT_STACK`: the room is kept from all else. */
const STACK_MOST = 64 << 20;

/** The rooms to try for the main stack of a program that starts, the one its limit asks for first. */
export function stackRooms(host: ElfHost): number[] {
  const limit = Number(host.sys.prlimit64(0, RLIMIT_STACK, null).rlim_cur);
  return limit > STACK_SIZE ? [pageUp(Math.min(limit, STACK_MOST)), STACK_SIZE] : [STACK_SIZE];
}

/** The room of this program's main stack, which is above that of the heap (elf-runner.ts). */
function stackSize(host: ElfHost): number {
  const [, , heapLimit, , stackTop] = host.space.breaks;
  return stackTop === 0 ? STACK_SIZE : stackTop - heapLimit - PAGE;
}

/** What a mapping that grows down leaves between it and the next below (`stack_guard_gap`). */
const STACK_GAP = 256 * PAGE;

/**
 * Takes the limits on memory from the kernel, which keeps them: `RLIMIT_AS` bounds what `mmap`,
 * `mremap` and `brk` map, `RLIMIT_DATA` the heap `brk` grows. A limit another process sets with
 * `prlimit` is seen at the next `execve`.
 */
export function adoptLimits(host: ElfHost): void {
  const soft = (resource: number): number | undefined => {
    const limit = host.process.raw.invoke(NR.getrlimit, [resource, output(16)], (result) => result.outputs[0]);
    if (limit === undefined) return undefined;
    const bytes = new DataView(limit.buffer, limit.byteOffset, limit.byteLength).getBigUint64(0, true);
    return bytes > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(bytes);
  };
  host.space.limits(soft(RLIMIT_AS), soft(RLIMIT_DATA), stackSize(host));
}

/** A call that may have set a limit: `limitAt` is the argument with the new one, if it can be null. */
function limited(call: Call, limitAt?: number): Call {
  return (host) => {
    const result = call(host);
    if ((result ?? 0) === 0 && (limitAt === undefined || host.ptr(limitAt) !== 0)) adoptLimits(host);
    return result;
  };
}

/** `mprotect`: what the program may do with the pages from now on, in the table every access looks at (elf/rights.ts). */
function mprotect(host: ElfHost): number {
  const asked = host.int(2);
  let [addr, length] = [host.place(0), host.count(1)];
  const [down, up] = [(asked & PROT_GROWSDOWN) !== 0, (asked & PROT_GROWSUP) !== 0];
  if (addr % PAGE !== 0 || (down && up)) return -ERRNO.EINVAL;
  if (length === 0) return 0;
  if ((asked & ~(PROT.all | PROT_SEM | PROT_GROWSDOWN | PROT_GROWSUP)) !== 0) return -ERRNO.EINVAL;
  if (!host.mapped(addr, length)) return -ERRNO.ENOMEM;
  // Nothing grows up on this machine.
  if (up || (down && inWindow(addr))) return -ERRNO.EINVAL;
  if (down) {
    const start = host.space.growsFrom(addr);
    if (start === undefined) return -ERRNO.EINVAL;
    [addr, length] = [start, length + addr - start];
  }
  // As on Linux, what comes before a mapping that is sealed has changed by then.
  const sealed = sealedFrom(host, addr, length);
  const result = sealed === addr ? 0 : protect(host, addr, sealed === undefined ? length : sealed - addr, asked);
  return result === 0 && sealed !== undefined ? -ERRNO.EPERM : result;
}

/** `mprotect` of pages that are mapped and not sealed. */
function protect(host: ElfHost, addr: number, length: number, asked: number): number {
  const prot = asked & PROT.all;
  const writes = (prot & PROT.write) !== 0;
  if (inWindow(addr)) {
    const kept = host.window.has(addr, length, KIND.readOnly) || onlyReads(host, addr);
    if (writes && kept) return -ERRNO.EACCES;
    host.window.protect(addr, length, prot);
    return 0;
  }
  const kinds = writes ? host.space.kinds(addr, addr + pageUp(length)) : [];
  if (kinds.some(([, , kind]) => (kind & KIND.readOnly) !== 0)) return -ERRNO.EACCES;
  if (prot !== 0 && !host.space.access(addr, length)) return -ERRNO.ENOMEM;
  host.space.protect(addr, length, prot);
  if (writes) changedFiles(host, addr, length);
  return 0;
}

const MREMAP_FIXED = 2;

/** Gives `newLength` bytes at `at` what the program may do with the `oldLength` at `old`; the last page's goes for all past them. */
function protectAs(host: ElfHost, old: number, oldLength: number, at: number, newLength: number): void {
  let kind = 0;
  let end = at;
  for (const [from, to, held] of host.space.kinds(old, old + Math.min(oldLength, newLength))) {
    kind = held;
    end = at + to - old;
    host.space.assign(at + from - old, end, kind);
  }
  host.space.assign(end, at + newLength, kind);
}

/**
 * Maps the shared file mapping around `old` at `old + from` on, `length` bytes of it, anew: at
 * `target`, or with 0 where there is room. What the program stored is in the file by then, and
 * the old mapping stays until the caller lets go of it. Returns the address or a negative errno,
 * or undefined when no such mapping is there.
 */
function mapAgain(host: ElfHost, old: number, length: number, target: number, offset?: number): number | undefined {
  const behind = fileBehind(host, old);
  if (behind === undefined) return undefined;
  syncShared(host, behind.start, behind.end - behind.start);
  const from = offset ?? behind.offset + old - behind.start;
  const rights = inWindow(old) ? host.window.kindAt(old) : (host.space.kinds(old, old + PAGE)[0]?.[2] ?? 0);
  const fill = (addr: number): void => void loadMapped(host, addr, length);
  const kind = { behind: old, segment: behind.segment };
  const finish = (at: number, there: number): number => {
    (inWindow(at) ? host.window : host.space).protect(at, length, rights & PROT.all);
    markPastEnd(host, at, length, there);
    return at;
  };
  if (target === 0 || inWindow(target)) {
    const far = mapFar(host, -1, from, length, fill, { ...kind, at: target });
    if (far !== undefined) return typeof far === "number" ? far : finish(far.addr, far.there);
    // A segment that another process has too is not taken away from it.
    if (target !== 0 || behind.segment >= 0) return -ERRNO.ENOMEM;
  }
  const at = target === 0 ? host.space.map(length) : host.space.mapAt(target, length) ? target : undefined;
  if (at === undefined) return -ERRNO.ENOMEM;
  const there = mapShared(host, -1, from, at, length, fill, kind);
  if (there < 0) {
    host.space.unmap(at, length);
    return there;
  }
  const path = host.sys.nuriteo_map_path(at, PATH_MAX);
  noteFile(host, { path, start: at, end: at + length, offset: from, shared: true, changed: true });
  host.space.mark(at, length, KIND.shared, true);
  return finish(at, there);
}

/** Lets go of `length` bytes at `addr`, wherever they are. */
function letGo(host: ElfHost, addr: number, length: number): void {
  if (inWindow(addr)) {
    releaseWindow(host, addr, length);
    return;
  }
  releaseShared(host, addr, length);
  host.space.unmap(addr, length);
  forgetMapped(host, addr, length);
}

/** The files mapped at the `oldLength` bytes at `old` are so at `at` too, where the first `newLength` of them went. */
function moveFiles(host: ElfHost, old: number, oldLength: number, at: number, newLength: number): void {
  const end = old + Math.min(oldLength, newLength);
  for (const file of filesOf(host)) {
    const [from, to] = [Math.max(file.start, old), Math.min(file.end, end)];
    // One that is shared for writing was mapped anew.
    if (from >= to) continue;
    const offset = file.offset + from - file.start;
    const [start, kind] = [at + from - old, file.shared ? MAPPED.readOnly : MAPPED.private];
    tellMapped(host, FILE_BEHIND, offset, start, to - from, kind, from);
    noteFile(host, { ...file, start, end: start + to - from, offset });
  }
}

/** `mremap` to the address of its fifth argument, over whatever is mapped there. */
function moveTo(host: ElfHost, old: number, oldLength: number, newLength: number, flags: number): number {
  const target = host.place(4);
  if ((flags & MREMAP_MAYMOVE) === 0 || target % PAGE !== 0) return -ERRNO.EINVAL;
  const far = inWindow(target);
  if (far ? target + newLength > WINDOW + WINDOW_SIZE : target + newLength > host.machine.limit) return -ERRNO.EINVAL;
  if (target < old + oldLength && old < target + newLength) return -ERRNO.EINVAL;
  if (!host.mapped(old, oldLength)) return -ERRNO.EFAULT;
  if (isSealed(host, old, oldLength) || isSealed(host, target, newLength)) return -ERRNO.EPERM;
  if (fileBehind(host, old) !== undefined) {
    letGo(host, target, newLength);
    const at = mapAgain(host, old, newLength, target) ?? -ERRNO.EINVAL;
    if (at >= 0) letGo(host, old, oldLength);
    return at;
  }
  if (inWindow(old) && far) {
    letGo(host, target, newLength);
    return moveShared(host, old, oldLength, newLength, target);
  }
  // Memory with no file is shared at the addresses of the window, or is the process's alone.
  if (inWindow(old) || far) return -ERRNO.EINVAL;
  releaseShared(host, target, newLength);
  if (!host.space.mapAt(target, newLength)) return -ERRNO.ENOMEM;
  host.bytes.copyWithin(target, old, old + Math.min(oldLength, newLength));
  protectAs(host, old, oldLength, target, newLength);
  forgetMapped(host, target, newLength);
  moveFiles(host, old, oldLength, target, newLength);
  moveWatched(host, old, oldLength, target, newLength);
  forgetMapped(host, old, oldLength);
  host.space.unmap(old, oldLength);
  return target;
}

/**
 * Shared memory with no file moves to `target`, or with 0 to where there is room, when no other
 * process has it: one that has goes on with the old pages. What it is longer by is past the end
 * of it, as on Linux.
 */
function moveShared(host: ElfHost, old: number, oldLength: number, newLength: number, target: number): number {
  const kind = host.window.kindAt(old);
  const at = host.window.map(newLength, { at: target, behind: old });
  if (at < 0) return -ERRNO.ENOMEM;
  const { bytes } = host.window;
  const kept = Math.min(oldLength, newLength);
  bytes.copyWithin(at - WINDOW, old - WINDOW, old - WINDOW + kept);
  host.window.protect(at, newLength, kind & PROT.all);
  markPastEnd(host, at, newLength, kept);
  moveWatched(host, old, oldLength, at, newLength);
  host.window.unmap(old, oldLength);
  forgetWatched(host, old, oldLength);
  return at;
}

function mremap(host: ElfHost): number {
  const [old, oldLength, newLength] = [host.ptr(0), pageUp(host.count(1)), pageUp(host.count(2))];
  // A mapping that is locked is so wherever and however long it is.
  const locked = host.space.lockedWithin(old, oldLength).length > 0;
  // And so is one that is kept out of core dumps.
  const hidden = host.space.hiddenWithin(old, oldLength).length > 0;
  return mapLocked(host, locked ? newLength - oldLength : 0, () => {
    const at = remap(host);
    if (at >= 0 && hidden) host.space.hide(at, newLength, true);
    if (at < 0 || !locked) return at;
    host.space.unlock(old, oldLength);
    host.space.lock(at, newLength);
    return at;
  });
}

function remap(host: ElfHost): number {
  const [old, oldLength, newLength, flags] = [host.ptr(0), pageUp(host.count(1)), pageUp(host.count(2)), host.int(3)];
  if (old % PAGE !== 0 || newLength === 0 || (flags & ~(MREMAP_MAYMOVE | MREMAP_FIXED)) !== 0) return -ERRNO.EINVAL;
  if ((flags & MREMAP_FIXED) !== 0) return moveTo(host, old, oldLength, newLength, flags);
  if (!host.mapped(old, Math.max(oldLength, 1))) return -ERRNO.EFAULT;
  if (isSealed(host, old, Math.max(oldLength, 1))) return -ERRNO.EPERM;
  // With no length a mapping of a shared file is made once more, and nothing else is.
  if (oldLength === 0 && fileBehind(host, old) === undefined) return -ERRNO.EINVAL;
  if (newLength <= oldLength) {
    if (newLength < oldLength) letGo(host, old + newLength, oldLength - newLength);
    return old;
  }
  const movable = (flags & MREMAP_MAYMOVE) !== 0;
  if (fileBehind(host, old) !== undefined) {
    // The pages of a file are as many as were mapped at once: a longer mapping is another one.
    if (!movable) return -ERRNO.ENOMEM;
    const at = mapAgain(host, old, newLength, 0) ?? -ERRNO.ENOMEM;
    if (at >= 0) letGo(host, old, oldLength);
    return at;
  }
  if (inWindow(old)) return movable ? moveShared(host, old, oldLength, newLength, 0) : -ERRNO.ENOMEM;
  if (host.space.free(old + oldLength, old + newLength) && host.space.mapAt(old + oldLength, newLength - oldLength)) {
    protectAs(host, old, oldLength, old, newLength);
    moveWatched(host, old, oldLength, old, newLength);
    return old;
  }
  if ((flags & MREMAP_MAYMOVE) === 0) return -ERRNO.ENOMEM;
  const at = host.space.map(newLength, oldLength);
  if (at === undefined) return -ERRNO.ENOMEM;
  host.bytes.copyWithin(at, old, old + oldLength);
  protectAs(host, old, oldLength, at, newLength);
  moveFiles(host, old, oldLength, at, newLength);
  moveWatched(host, old, oldLength, at, newLength);
  forgetMapped(host, old, oldLength);
  host.space.unmap(old, oldLength);
  return at;
}

/**
 * `remap_file_pages`: the pages at an address show another part of the file that is mapped
 * shared there. Linux too does it by mapping that part anew.
 */
function remapFilePages(host: ElfHost): number {
  const [start, size, offset] = [pageDown(host.place(0)), pageDown(host.count(1)), host.long(3)];
  if (host.long(2) !== 0) return -ERRNO.EINVAL;
  if (size === 0 || offset < 0 || offset * PAGE + size > Number.MAX_SAFE_INTEGER) return -ERRNO.EINVAL;
  const behind = host.mapped(start, size) ? fileBehind(host, start) : undefined;
  if (behind === undefined || behind.segment >= 0) return -ERRNO.EINVAL;
  // All of it is of the one file.
  for (let at = behind.end; at < start + size;) {
    const next = fileBehind(host, at);
    if (next === undefined) return -ERRNO.EINVAL;
    at = next.end;
  }
  if (isSealed(host, start, size)) return -ERRNO.EPERM;
  // Mapped elsewhere first: the file is found by where it is mapped.
  const beside = mapAgain(host, start, size, 0, offset * PAGE) ?? -ERRNO.EINVAL;
  if (beside < 0) return beside;
  letGo(host, start, size);
  const at = mapAgain(host, beside, size, start) ?? -ERRNO.EINVAL;
  letGo(host, beside, size);
  return Math.min(at, 0);
}

/** The advice Linux knows when it is built without merging equal pages. */
const MADVICES: ReadonlySet<number> = new Set([
  0, 1, 2, 3, 4, 8, 9, 10, 11, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25
]);

/** The advice that loses what memory holds, now or in a child. */
const LOSING: ReadonlySet<number> = new Set([
  MADV.DONTNEED,
  MADV.FREE,
  MADV.REMOVE,
  MADV.DONTFORK,
  MADV.WIPEONFORK,
  MADV.DONTNEED_LOCKED
]);

/**
 * Whether the seal of any page of a range forbids `advice`: a program could write zeros itself
 * where it may write, and so only what it may not write, of no file, is kept from it.
 */
function keepsSealed(host: ElfHost, addr: number, length: number, advice: number): boolean {
  if (inWindow(addr) || !LOSING.has(advice) || !isSealed(host, addr, length)) return false;
  const files = filesOf(host);
  return host.space.kinds(addr, addr + pageUp(length)).some(([from, to, kind]) => {
    if ((kind & (PROT.write | KIND.shared)) !== 0 || !isSealed(host, from, to - from)) return false;
    return !files.some(({ start, end }) => from < end && to > start);
  });
}

/** `MADV_DONTNEED`: what is the process's alone is as it was mapped, zeros or what the file holds. */
function dropPages(host: ElfHost, addr: number, length: number): void {
  const files = filesOf(host);
  for (const [from, to, kind] of host.space.kinds(addr, addr + pageUp(length))) {
    // What is shared keeps what it holds, as on Linux.
    if ((kind & KIND.shared) !== 0) continue;
    // What is only reserved may be past the memory there is, where there is nothing to clear.
    host.bytes.fill(0, from, to);
    for (const { start, end } of files) {
      const [low, high] = [Math.max(from, start), Math.min(to, end)];
      if (low < high) reloadMapped(host, low, high - low);
    }
  }
  dropWatched(host, addr, length);
}

/** What Linux answers to `advice` about memory as what is at `addr` is, or 0 when it may be given. */
function unadvisable(host: ElfHost, addr: number, length: number, advice: number): number {
  const kind = inWindow(addr) ? KIND.shared : host.space.kinds(addr, addr + PAGE)[0]?.[2];
  const shared = ((kind ?? 0) & KIND.shared) !== 0;
  // Locked memory is not given back.
  const gives = advice === MADV.DONTNEED || advice === MADV.FREE || advice === MADV.REMOVE;
  if (gives && host.space.lockedWithin(addr, length).length > 0) return -ERRNO.EINVAL;
  if (advice === MADV.REMOVE && !shared) return -ERRNO.EINVAL;
  // These are for memory that is the process's alone, and no file's.
  if (advice !== MADV.FREE && advice !== MADV.WIPEONFORK) return 0;
  return shared || filesOf(host).some(({ start, end }) => addr < end && addr + length > start) ? -ERRNO.EINVAL : 0;
}

function madvise(host: ElfHost): number {
  const [addr, length, advice] = [host.place(0), host.count(1), host.int(2)];
  if (addr % PAGE !== 0 || !MADVICES.has(advice)) return -ERRNO.EINVAL;
  if (length === 0) return 0;
  // A length that goes round when it is made whole pages is none.
  if (host.long(1) < 0 && host.long(1) > -PAGE) return -ERRNO.EINVAL;
  // What is mapped is looked at from the front, so its error comes before that of a hole behind it.
  const refused = host.mapped(addr, 1) ? unadvisable(host, addr, length, advice) : 0;
  if (refused !== 0) return refused;
  if (!host.mapped(addr, length)) return -ERRNO.ENOMEM;
  if (keepsSealed(host, addr, length, advice)) return -ERRNO.EPERM;
  if (advice === MADV.DONTNEED || advice === MADV.FREE || advice === MADV.REMOVE) losesWatched(host, addr, length);
  if (inWindow(addr)) {
    // What is shared with no file is nowhere else; a file keeps what it holds.
    if (advice === MADV.REMOVE && fileBehind(host, addr) === undefined) host.held(addr, pageUp(length)).fill(0);
    if (advice === MADV.DONTNEED || advice === MADV.REMOVE) dropWatched(host, addr, length);
    return 0;
  }
  if (advice === MADV.DONTNEED) dropPages(host, addr, length);
  if (advice === MADV.DONTDUMP || advice === MADV.DODUMP) {
    return host.space.hide(addr, length, advice === MADV.DONTDUMP) ? 0 : -ERRNO.ENOMEM;
  }
  if (advice === MADV.WIPEONFORK || advice === MADV.KEEPONFORK)
    host.space.mark(addr, length, KIND.wiped, advice === MADV.WIPEONFORK);
  return 0;
}

/** The `membarrier` command that has the other threads also see code that was changed. */
const PRIVATE_EXPEDITED_SYNC_CORE = 32;

/** `membarrier`: the kernel has the threads come by. Code is only ever stale where it is translated, which is here. */
function membarrier(host: ElfHost): number {
  const command = host.int(0);
  if (command === PRIVATE_EXPEDITED_SYNC_CORE) host.space.invalidateCode();
  return host.invoke(NR.membarrier, [command, host.uint(1), host.int(2)]);
}

/** A timespec in memory as the bytes of one frame argument. */
export function timespecAt(host: ElfHost, addr: number): FrameArg {
  return input(host.span(addr, 16));
}

const TIMER_ABSTIME = 1;

/**
 * A sleep for the time at `request`. The reply of a call that failed has no outputs, so what a
 * signal left of the sleep is reckoned here, and put at `rest` unless that is null.
 */
function sleep(host: ElfHost, request: number, rest: number, call: (time: FrameArg) => number): number {
  const time = timespecAt(host, request);
  if (rest === 0) return call(time);
  const fields = host.fields(request, 16);
  const whole = fields.getBigInt64(0, true) * NANOS + fields.getBigInt64(8, true);
  // One that goes on after a stop for a tracer has less to go than it asked for.
  const wanted = host.waitLeft === undefined ? whole : BigInt(Math.round(host.waitLeft * 1e6));
  host.waitLeft = undefined;
  const started = monotonic(host);
  try {
    return call(time);
  } catch (error) {
    // A traced thread stops before the handler that makes it `EINTR` runs.
    const again = error instanceof SyscallError && error.errno === RESTART.block;
    if (!(error instanceof SyscallError) || (error.errno !== ERRNO.EINTR && !again)) throw error;
    const passed = wanted - (monotonic(host) - started);
    const left = passed > 0n ? passed : 0n;
    if (again) host.waitLeft = Number(left) / 1e6;
    const out = host.fields(rest, 16, RIGHT.write);
    out.setBigInt64(0, left / NANOS, true);
    out.setBigInt64(8, left % NANOS, true);
    throw error;
  }
}

const NANOS = 1_000_000_000n;

/** The flags of `getrandom`. */
const GRND = { NONBLOCK: 1, RANDOM: 2, INSECURE: 4 } as const;

/** The time on the monotonic clock, in nanoseconds. */
function monotonic(host: ElfHost): bigint {
  const now = host.sys.clock_gettime(CLOCK_MONOTONIC);
  return BigInt(now.tv_sec) * NANOS + BigInt(now.tv_nsec);
}

/** Milliseconds until the time at `addr`: a length, or a point on `clock` when `absolute`. */
function millisUntil(host: ElfHost, addr: number, absolute: number | undefined): number {
  const fields = host.fields(addr, 16);
  let left = Number(fields.getBigInt64(0, true)) * 1000 + Number(fields.getBigInt64(8, true)) / 1e6;
  if (absolute !== undefined) {
    const now = host.sys.clock_gettime(absolute);
    left -= Number(now.tv_sec) * 1000 + Number(now.tv_nsec) / 1e6;
  }
  return left;
}

/**
 * Sleeps until a wake picks one of `waits` and returns which, or `ETIMEDOUT`; the entries are
 * given back. It stops each `slice` milliseconds to see whether a signal came, and ends as
 * `interrupted` says when one did, with the time that was left. The kernel is told of a wait once `FUTEX_SLICE_MS` of it went by, and again when it
 * ends: `/proc` then says that the thread sleeps, and its time is no CPU time. A wait that is
 * over sooner, as most are, costs no call.
 */
function sleepOn(
  host: ElfHost,
  waits: readonly Wait[],
  time: number,
  slice: number,
  interrupted: (left: number) => number
): number {
  const first = waits[0] as Wait;
  let [left, slept, told] = [time, 0, false];
  let [ended, cut] = [-ERRNO.ETIMEDOUT, false];
  try {
    while (left > 0 && !waits.some((wait) => wait.waiters.woken(wait))) {
      if (host.process.pending()) {
        cut = true;
        break;
      }
      const wait = Math.min(left, slice);
      first.waiters.sleep(first, wait);
      left -= wait;
      slept += wait;
      if (slept < FUTEX_SLICE_MS || told || left <= 0 || first.waiters.woken(first)) continue;
      host.asleep(true);
      told = true;
    }
  } finally {
    // A wake that came as the time ran out or with the signal is this wait's: it ends with that.
    for (const [index, wait] of waits.entries()) {
      if (wait.waiters.leave(wait) && ended < 0) ended = index;
    }
    if (told) host.asleep(false);
  }
  return cut && ended < 0 ? interrupted(left) : ended;
}

/**
 * Futexes are words of the memory every thread of the process shares, so waiting and waking
 * are the engine's, without the kernel; elf/waiters.ts has who waits. A wait stops every
 * `FUTEX_SLICE_MS` to see whether a signal came; the call is then cut short as one of the
 * kernel's is, and made again after a handler with `SA_RESTART`, or when the thread only
 * stopped for a tracer.
 *
 * As on Linux a wait ends by a wake, its time, or a signal, and not because the word changed:
 * a thread left waiting on a word that something else now uses stays asleep.
 */
function futex(host: ElfHost): number {
  const [addr, op, value] = [host.ptr(0), host.int(1), host.int(2)];
  const command = op & FUTEX_CMD;
  if (addr % 4 !== 0) return -ERRNO.EINVAL;
  const owned = command === FUTEX_LOCK_PI || command === FUTEX_TRYLOCK_PI || command === FUTEX_UNLOCK_PI;
  const shared = (op & FUTEX_PRIVATE) === 0;
  const [waiters, key] = [host.waiters(addr), futexKey(addr, shared)];
  // Who waits for one of the process alone is found by the address, whatever is or is not there.
  const looks = shared || command === FUTEX_WAIT || command === FUTEX_WAIT_BITSET || command === FUTEX_CMP_REQUEUE;
  if (looks || owned) host.span(addr, 4, owned ? RIGHT.write : RIGHT.read);
  // The bits a wait is for, which only the calls with a set of them say.
  const bits = command === FUTEX_WAIT_BITSET || command === FUTEX_WAKE_BITSET ? host.int(5) : ANY_BIT;
  if (bits === 0) return -ERRNO.EINVAL;
  if (command === FUTEX_WAKE || command === FUTEX_WAKE_BITSET) {
    // As on Linux, the count is looked at after a waiter was woken.
    return waiters.wake(key, Math.max(value, 1), bits);
  }
  if (command === FUTEX_WAKE_OP) return wakeOp(host, waiters, key, shared);
  if (command === FUTEX_REQUEUE || command === FUTEX_CMP_REQUEUE) {
    const [moves, to] = [host.int(3), host.ptr(4)];
    if (value < 0 || moves < 0 || to % 4 !== 0) return -ERRNO.EINVAL;
    if (shared) host.span(to, 4);
    if (command === FUTEX_CMP_REQUEUE) {
      const { words, index } = host.cell(addr) ?? fail(ERRNO.EFAULT);
      if (Atomics.load(words, index) !== host.int(5)) return -ERRNO.EAGAIN;
    }
    const woken = waiters.wake(key, value);
    if (woken < 0) return woken;
    // Between a futex of the process and one that processes share nobody can be moved: those
    // are woken, find what they waited for held, and wait again.
    if (host.waiters(to) !== waiters) return woken + waiters.wake(key, moves);
    return woken + waiters.move(key, futexKey(to, shared), moves);
  }
  if (command === FUTEX_LOCK_PI || command === FUTEX_TRYLOCK_PI) {
    return lockPi(host, addr, command === FUTEX_LOCK_PI, shared);
  }
  const { words, index } = host.cell(addr) ?? fail(ERRNO.EFAULT);
  if (command === FUTEX_UNLOCK_PI) {
    const old = Atomics.load(words, index);
    if ((old & FUTEX_TID) !== host.tid) return -ERRNO.EPERM;
    if (waiters.waits(key)) return -ERRNO.EINVAL;
    // Whoever waits takes the futex itself when it looks again, and leaves the mark of waiters on it.
    Atomics.store(words, index, 0);
    waiters.wake(key | PI, Number.POSITIVE_INFINITY);
    return 0;
  }
  if (command !== FUTEX_WAIT && command !== FUTEX_WAIT_BITSET) return -ERRNO.ENOSYS;
  // Most waits that find the word changed do at once.
  if (Atomics.load(words, index) !== value) return -ERRNO.EAGAIN;
  // FUTEX_WAIT's time is a length, FUTEX_WAIT_BITSET's a point on the clock the flag names.
  const timeout = host.ptr(3);
  const clock = (op & FUTEX_CLOCK_REALTIME) !== 0 ? CLOCK_REALTIME : CLOCK_MONOTONIC;
  let left =
    timeout === 0
      ? Number.POSITIVE_INFINITY
      : ((command === FUTEX_WAIT ? host.waitLeft : undefined) ??
        millisUntil(host, timeout, command === FUTEX_WAIT_BITSET ? clock : undefined));
  host.waitLeft = undefined;
  const wait = enter(host, addr, key, bits);
  if (wait === undefined) return 0;
  // A wake that already picked this wait is for a change it did not see.
  if (Atomics.load(words, index) !== value) return waiters.leave(wait) ? 0 : -ERRNO.EAGAIN;
  // Most waits are over soon, and are spared what a long one needs.
  if (left >= FUTEX_SLICE_MS && !host.process.pending()) {
    waiters.sleep(wait, QUICK_WAIT_MS);
    if (waiters.done(wait)) return 0;
    left -= QUICK_WAIT_MS;
  }
  const ended = sleepOn(host, [wait], left, FUTEX_SLICE_MS, (rest) => {
    host.waitLeft = rest;
    return cutShort(NR.futex, timeout === 0 ? RESTART.sys : RESTART.block);
  });
  return Math.min(ended, 0);
}

/**
 * `FUTEX_WAKE_OP`: changes the word at the second address, wakes who waits on the first, and who
 * waits on the second if what was there compares as asked.
 */
function wakeOp(host: ElfHost, waiters: Waiters, key: number, shared: boolean): number {
  const [second, asked] = [host.ptr(4), host.int(5)];
  if (second % 4 !== 0) return -ERRNO.EINVAL;
  host.span(second, 4, RIGHT.write);
  const { words, index } = host.cell(second) ?? fail(ERRNO.EFAULT);
  // Both arguments are signed numbers of twelve bits; the top bit of the operation makes the first a shift.
  const [given, compared] = [(asked << 8) >> 20, (asked << 20) >> 20];
  const arg = asked < 0 ? 1 << (given & 31) : given;
  const change = FUTEX_OPS[(asked >>> 28) & 7];
  if (change === undefined) return -ERRNO.ENOSYS;
  let old = Atomics.load(words, index);
  for (;;) {
    const found = Atomics.compareExchange(words, index, old, change(old, arg));
    if (found === old) break;
    old = found;
  }
  const compares = FUTEX_COMPARES[(asked >>> 24) & 15];
  if (compares === undefined) return -ERRNO.ENOSYS;
  const woken = waiters.wake(key, Math.max(host.int(2), 1));
  if (woken < 0 || !compares(old, compared)) return woken;
  const others = host.waiters(second).wake(futexKey(second, shared), Math.max(host.int(3), 1));
  return others < 0 ? others : woken + others;
}

/**
 * Starts to wait on the futex at `addr`. With more waiters than there is room for this only
 * takes a moment: the program is told that it was woken, looks, and waits again.
 */
function enter(host: ElfHost, addr: number, key: number, bits = ANY_BIT): Wait | undefined {
  const wait = host.waiters(addr).enter(key, bits, inWindow(addr) ? host.task : 0);
  if (wait === undefined) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  return wait;
}

/**
 * `FUTEX_LOCK_PI` and `FUTEX_TRYLOCK_PI`: the word holds its owner's task id, and the kernel
 * is asked only when it is taken. The caller gets the futex when the word has no owner; it
 * keeps `FUTEX_OWNER_DIED`, from which libc reports `EOWNERDEAD`. A caller that had to wait
 * leaves `FUTEX_WAITERS` in the word, so that the unlock comes here and wakes the others.
 *
 * No task has a priority to lend here, so nothing is inherited. An owner that had ended
 * before the call is waited for, where Linux answers `ESRCH`.
 */
function lockPi(host: ElfHost, addr: number, wait: boolean, shared: boolean): number {
  const { words, index } = host.cell(addr) ?? fail(ERRNO.EFAULT);
  const { tid } = host;
  const key = futexKey(addr, shared);
  const timeout = wait ? host.ptr(3) : 0;
  let waited = false;
  for (;;) {
    const old = Atomics.load(words, index);
    const owner = old & FUTEX_TID;
    if (owner === tid) return -ERRNO.EDEADLK;
    // It cannot be given to one that waits for a change of the word.
    if (host.waiters(addr).waits(key)) return -ERRNO.EINVAL;
    if (owner === 0) {
      const mine = tid | (old & (FUTEX_OWNER_DIED | FUTEX_WAITERS)) | (waited ? FUTEX_WAITERS : 0);
      if (Atomics.compareExchange(words, index, old, mine) === old) return 0;
      continue;
    }
    if (!wait) return -ERRNO.EAGAIN;
    const marked = old | FUTEX_WAITERS;
    // The time is a point on the realtime clock.
    const left = timeout === 0 ? Number.POSITIVE_INFINITY : millisUntil(host, timeout, CLOCK_REALTIME);
    // Who finds the mark of waiters in the word finds the one that waits.
    const entry = enter(host, addr, key | PI);
    waited = true;
    if (entry === undefined) continue;
    if (Atomics.compareExchange(words, index, old, marked) !== old) {
      entry.waiters.leave(entry);
      continue;
    }
    // The mark of waiters stays in the word, for the call when it is made again.
    const ended = sleepOn(host, [entry], left, FUTEX_SLICE_MS, () => cutShort(NR.futex, RESTART.intr));
    if (ended < 0) return ended;
  }
}

function sigaction(host: ElfHost): number {
  const [signal, act, old] = [host.int(0), host.ptr(1), host.ptr(2)];
  if (host.count(3) !== SIGSET_SIZE) return -ERRNO.EINVAL;
  let next: FrameArg = 0;
  if (act !== 0) {
    const guest = host.span(act, GUEST_SIGACTION);
    const kernel = new Uint8Array(KERNEL_SIGACTION);
    kernel.set(guest.subarray(0, 16));
    kernel.set(guest.subarray(16, 24), 24);
    next = input(kernel);
  }
  if (old !== 0) host.span(old, GUEST_SIGACTION, RIGHT.write);
  return host.process.raw.invoke(NR.rt_sigaction, [signal, next, output(KERNEL_SIGACTION), SIGSET_SIZE], (result) => {
    const kernel = result.outputs[0];
    if (old !== 0 && kernel !== undefined) {
      host.put(old, kernel.subarray(0, 16));
      host.put(old + 16, kernel.subarray(24, 32));
    }
    return result.value;
  });
}

const pollAll = pass(NR.ppoll, { inout: { arg: 1, unit: POLLFD_SIZE } }, "u", TIMESPEC, SIGMASK, "u");

/**
 * `call`, which waits for the time at `addr`: what is left of it is there afterwards, however the
 * call ended, as Linux leaves it. No time, and one that is no time, stay as they are, and so does
 * one in memory that the program may only read.
 */
function leavesTime<T>(host: ElfHost, addr: number, call: () => T): T {
  if (addr === 0 || !host.allows(addr, 16, RIGHT.write)) return call();
  const time = host.fields(addr, 16);
  const [seconds, nanos] = [time.getBigInt64(0, true), time.getBigInt64(8, true)];
  if (seconds < 0n || nanos < 0n || nanos >= NANOS || (seconds === 0n && nanos === 0n)) return call();
  const started = performance.now();
  try {
    return call();
  } finally {
    const spent = BigInt(Math.ceil((performance.now() - started) * 1e6));
    const left = seconds * NANOS + nanos - spent;
    const now = host.fields(addr, 16, RIGHT.write);
    now.setBigInt64(0, left > 0n ? left / NANOS : 0n, true);
    now.setBigInt64(8, left > 0n ? left % NANOS : 0n, true);
  }
}

/** `ppoll`: more descriptors than the process may open are `EINVAL`, wherever they are said to be. */
function ppoll(host: ElfHost): number | undefined {
  const count = host.count(1);
  // Only asked when it matters: the kernel looks itself at a list that is there.
  if (!host.allows(host.ptr(0), count * POLLFD_SIZE, RIGHT.write)) {
    const limit = host.filled(NR.prlimit64, [0, RLIMIT_NOFILE, 0, output(16)]);
    if (BigInt(count) > new DataView(limit.buffer).getBigUint64(0, true)) return -ERRNO.EINVAL;
  }
  return leavesTime(host, host.ptr(2), () => pollAll(host));
}

/**
 * A call that waits for descriptors: before it the kernel learns what was read of the memory for
 * records, and before and after it frames are brought to theirs.
 */
function looked(call: Call): Call {
  return (host) => {
    host.perf.look();
    bringFrames(host);
    const result = call(host);
    bringFrames(host);
    return result;
  };
}

/** `pselect6` as the `ppoll` it is: the kernel has only the latter. */
function pselect(host: ElfHost): number {
  const count = host.int(0);
  if (count < 0 || count > FD_SETSIZE) return -ERRNO.EINVAL;
  const sets = [host.ptr(1), host.ptr(2), host.ptr(3)];
  const events = [POLLIN, POLLOUT, POLLPRI];
  const width = Math.ceil(count / 64) * 8;
  const wanted = sets.map((at) => (at === 0 ? undefined : host.span(at, width).slice()));
  const polled: { readonly fd: number; readonly events: number }[] = [];
  for (let fd = 0; fd < count; fd += 1) {
    let mask = 0;
    wanted.forEach((set, index) => {
      if (set !== undefined && ((set[fd >> 3] ?? 0) & (1 << (fd & 7))) !== 0) mask |= events[index] ?? 0;
    });
    if (mask !== 0) polled.push({ fd, events: mask });
  }
  const fds = new Uint8Array(polled.length * 8);
  const fields = new DataView(fds.buffer);
  polled.forEach(({ fd, events: mask }, index) => {
    fields.setInt32(index * 8, fd, true);
    fields.setInt16(index * 8 + 4, mask, true);
  });
  const [timeout, sigmask] = [host.ptr(4), host.ptr(5)];
  // The sixth argument points at the mask's address and its size.
  const given = sigmask === 0 ? undefined : host.fields(sigmask, 16);
  const maskAt = given === undefined ? 0 : Number(given.getBigUint64(0, true));
  if (maskAt !== 0 && given?.getBigUint64(8, true) !== BigInt(SIGSET_SIZE)) return -ERRNO.EINVAL;
  let ready = 0;
  const results = wanted.map((set) => (set === undefined ? undefined : new Uint8Array(set.byteLength)));
  let invalid = false;
  const poll = () =>
    host.process.raw.invoke(
      NR.ppoll,
      [
        inout(fds),
        polled.length,
        timeout === 0 ? 0 : timespecAt(host, timeout),
        maskAt === 0 ? 0 : input(host.span(maskAt, SIGSET_SIZE)),
        SIGSET_SIZE
      ],
      (result) => {
        const reply = result.outputs[0];
        if (reply === undefined) return 0;
        const out = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
        polled.forEach(({ fd }, index) => {
          const revents = out.getInt16(index * 8 + 6, true);
          if ((revents & POLLNVAL) !== 0) invalid = true;
          const hits = [revents & (POLLIN | POLLHUP | POLLERR), revents & (POLLOUT | POLLERR), revents & POLLPRI];
          hits.forEach((hit, which) => {
            const [asked, set] = [wanted[which], results[which]];
            if (hit === 0 || asked === undefined || set === undefined) return;
            if (((asked[fd >> 3] ?? 0) & (1 << (fd & 7))) === 0) return;
            set[fd >> 3] = (set[fd >> 3] ?? 0) | (1 << (fd & 7));
            ready += 1;
          });
        });
        return result.value;
      }
    );
  leavesTime(host, timeout, poll);
  if (invalid) return -ERRNO.EBADF;
  results.forEach((set, index) => {
    if (set !== undefined) host.put(sets[index] ?? 0, set);
  });
  return ready;
}

/**
 * The buffers a guest `msghdr` names: the address, the vectors without the first `past` bytes
 * in them and no more than a frame holds, and the control bytes. `more` says that there is more.
 */
function message(
  host: ElfHost,
  at: number,
  past = 0
): {
  name: number;
  nameLength: number;
  spans: { addr: number; length: number }[];
  control: number;
  controlLength: number;
  more: boolean;
} {
  const head = host.fields(at, MSGHDR_SIZE);
  const small = (offset: number): number => {
    const value = head.getBigUint64(offset, true);
    return value >> 32n === 0n ? Number(value) : fail(ERRNO.EFAULT);
  };
  if (head.getInt32(8, true) < 0) return fail(ERRNO.EINVAL);
  if (head.getBigUint64(24, true) > BigInt(IOV_MAX)) return fail(ERRNO.EMSGSIZE);
  const count = small(24);
  const vectors = host.fields(small(16), count * IOVEC_SIZE);
  let [room, skip, more] = [ROOM, past, false];
  const spans = Array.from({ length: count }, (_, index) => {
    const base = vectors.getBigUint64(index * IOVEC_SIZE, true);
    const asked = vectors.getBigUint64(index * IOVEC_SIZE + 8, true);
    if (base >> 32n !== 0n || asked >> 32n !== 0n) return fail(ERRNO.EFAULT);
    const skipped = Math.min(Number(asked), skip);
    skip -= skipped;
    const left = Number(asked) - skipped;
    const length = Math.min(left, room);
    room -= length;
    more ||= length < left;
    return { addr: Number(base) + skipped, length };
  });
  return {
    more,
    name: small(0),
    nameLength: head.getUint32(8, true),
    spans,
    control: small(32),
    controlLength: small(40)
  };
}

/**
 * `sendmsg` of the guest `msghdr` at `at`. What a stream is sent goes on until all of it is
 * there, however much that is; what goes with it goes with its beginning.
 */
function sendOne(host: ElfHost, at: number, flags: number): number {
  const { name, nameLength, spans, control, controlLength, more } = message(host, at);
  const parts = (of: typeof spans): Uint8Array[] => of.map(({ addr, length }) => host.span(addr, length));
  const frame = msghdrIn(
    name === 0 ? null : host.span(name, nameLength),
    parts(spans),
    host.span(control, control === 0 ? 0 : controlLength)
  );
  const fd = host.int(0);
  const sent = host.invoke(NR.sendmsg, [fd, frame, flags]);
  if (!more || sent < ROOM || !isStream(host, fd)) return sent;
  return onwards(sent, (done) => {
    const rest = message(host, at, done);
    const wrote = host.invoke(NR.sendmsg, [fd, msghdrIn(null, parts(rest.spans), new Uint8Array(0)), flags]);
    return { wrote, more: rest.more && wrote === ROOM };
  });
}

/** Goes on with a write of which `done` bytes are written; an error then ends it with what is written. */
function onwards(done: number, next: (done: number) => { wrote: number; more: boolean }): number {
  for (let more = true; more;) {
    let wrote: number;
    try {
      ({ wrote, more } = next(done));
    } catch (error) {
      // So does memory the program has not, as on Linux.
      if (refused(error) || error instanceof Fault) break;
      throw error;
    }
    done += wrote;
  }
  return done;
}

/** The `count` vectors at `addr` without the first `past` bytes in them, and no more than a frame holds. */
function vectorsPast(host: ElfHost, addr: number, count: number, past: number): Span[] {
  const vectors = host.fields(addr, count * IOVEC_SIZE);
  let [skip, room] = [past, ROOM];
  return Array.from({ length: count }, (_, at) => {
    const length = low(vectors, at * IOVEC_SIZE + 8);
    const skipped = Math.min(length, skip);
    skip -= skipped;
    const taken = Math.min(length - skipped, room);
    room -= taken;
    return { addr: low(vectors, at * IOVEC_SIZE) + skipped, length: taken };
  }).filter(({ length }) => length > 0);
}

const WRITEV = pass(NR.writev, "i", { iov: "in", count: 2 }, "i");
const READV = pass(NR.readv, "i", { iov: "out", count: 2 }, "i");

/** `writev`, which goes on until all that is more than a frame holds is written, as one call of Linux's does. */
function writev(host: ElfHost): number {
  const [fd, addr, count] = [host.int(0), host.ptr(1), host.count(2)];
  const first = WRITEV(host) ?? 0;
  if (first < ROOM) return first;
  return onwards(first, (done) => {
    const spans = vectorsPast(host, addr, count, done);
    if (spans.length === 0) return { wrote: 0, more: false };
    const parts = reachable(host, spans, RIGHT.read).map((span) => host.span(span.addr, span.length));
    const wrote = host.invoke(NR.writev, [fd, iovecIn(parts), parts.length]);
    return { wrote, more: wrote === ROOM };
  });
}

/** `readv`, which goes on in a regular file as `read` does. */
function readv(host: ElfHost): number {
  const [fd, addr, count] = [host.int(0), host.ptr(1), host.count(2)];
  const first = READV(host) ?? 0;
  if (first < ROOM || (host.sys.fstat(fd).st_mode & S_IFMT) !== S_IFREG) return first;
  return onwards(first, (done) => {
    const spans = reachable(host, vectorsPast(host, addr, count, done), RIGHT.write);
    if (spans.length === 0) return { wrote: 0, more: false };
    const outs: Out[] = spans.map((span) => ({ ...span, written: "seq", unit: 1 }));
    const lengths = iovecOut(spans.map(({ length }) => length));
    const wrote = host.invoke(NR.readv, [fd, lengths, spans.length], outs);
    return { wrote, more: wrote === ROOM };
  });
}

/** `sendto`, which goes on as `sendmsg` does. */
function sendto(host: ElfHost): number {
  const [fd, addr, count] = [host.int(0), host.ptr(1), host.count(2)];
  const sent = SENDTO(host) ?? 0;
  if (count <= ROOM || sent < ROOM || !isStream(host, fd)) return sent;
  return onwards(sent, (done) => {
    const length = Math.min(count - done, ROOM);
    const wrote = host.invoke(NR.sendto, [fd, input(host.span(addr + done, length)), length, host.uint(3), 0, 0]);
    return { wrote, more: wrote === ROOM && done + wrote < count };
  });
}
const SENDTO = pass(NR.sendto, "i", data(2), "u", "u", { ...sockaddr(5), nullable: true }, "u");

function sendmsg(host: ElfHost): number {
  return sendOne(host, host.ptr(1), host.uint(2));
}

function recvmsg(host: ElfHost): number {
  return receiveOne(host, host.ptr(1), host.uint(2));
}

/** Whether `error` is the kernel's refusal of a call, which ends a run of calls that began well. */
const refused = (error: unknown): boolean => error instanceof SyscallError && error.constructor === SyscallError;

/** A guest `mmsghdr`: a `msghdr`, then the length of what was sent or received. */
const MMSGHDR_SIZE = 64;
const MSG_DONTWAIT = 0x40;
const MSG_WAITFORONE = 0x10000;
/** Linux's `UIO_MAXIOV`, the most messages one call takes. */
const MMSG_MAX = 1024;

/**
 * `sendmmsg`: `sendmsg` of each message in turn, until one is refused. The messages sent are the
 * result; the refusal is, when it was the first.
 */
function sendmmsg(host: ElfHost): number {
  const [vector, count, flags] = [host.ptr(1), Math.min(host.uint(2), MMSG_MAX), host.uint(3)];
  let sent = 0;
  for (; sent < count; sent += 1) {
    const at = vector + sent * MMSGHDR_SIZE;
    try {
      const length = sendOne(host, at, flags);
      host.fields(at, MMSGHDR_SIZE, RIGHT.write).setUint32(MSGHDR_SIZE, length, true);
    } catch (error) {
      if (sent > 0 && refused(error)) break;
      throw error;
    }
  }
  return sent;
}

/**
 * `recvmmsg`: `recvmsg` into each message in turn. `MSG_WAITFORONE` waits for the first only, and
 * the time allowed is looked at after each message, as Linux does.
 */
function recvmmsg(host: ElfHost): number {
  const [vector, count, timeout] = [host.ptr(1), Math.min(host.uint(2), MMSG_MAX), host.ptr(4)];
  let flags = host.uint(3);
  const allowed = timeout === 0 ? undefined : millisUntil(host, timeout, undefined);
  if (timeout !== 0) {
    const nanos = host.fields(timeout, 16).getBigInt64(8, true);
    if (nanos < 0n || nanos >= NANOS) return -ERRNO.EINVAL;
  }
  if (allowed !== undefined && allowed < 0) return -ERRNO.EINVAL;
  const started = performance.now();
  let received = 0;
  while (received < count) {
    const at = vector + received * MMSGHDR_SIZE;
    try {
      const length = receiveOne(host, at, flags & ~MSG_WAITFORONE);
      host.fields(at, MMSGHDR_SIZE, RIGHT.write).setUint32(MSGHDR_SIZE, length, true);
    } catch (error) {
      if (received > 0 && refused(error)) break;
      throw error;
    }
    received += 1;
    if (flags & MSG_WAITFORONE) flags |= MSG_DONTWAIT;
    if (allowed !== undefined && performance.now() - started >= allowed) break;
  }
  return received;
}

/** Where a `recvmsg` puts what arrives: the guest's `msghdr`, and what of it the kernel was told. */
export type Receiving = {
  readonly at: number;
  readonly name: number;
  readonly nameRoom: number;
  readonly spans: readonly Span[];
  readonly control: number;
  readonly controlRoom: number;
};

/** What the guest `msghdr` at `at` asks for, with the memory it names looked at. */
export function receiving(host: ElfHost, at: number): Receiving {
  const { name, nameLength, spans, control, controlLength } = message(host, at);
  for (const { addr, length } of spans) host.span(addr, length, RIGHT.write);
  return {
    at,
    name,
    nameRoom: name === 0 ? 0 : Math.min(nameLength, SOCKADDR_ROOM),
    spans,
    control,
    controlRoom: control === 0 ? 0 : Math.min(controlLength, PAGE)
  };
}

export const receivingFrame = ({ nameRoom, spans, controlRoom }: Receiving): FrameArg =>
  msghdrOut(
    nameRoom,
    spans.map(({ length }) => length),
    controlRoom
  );

/** Puts the outputs of a `recvmsg` of `value` bytes where `asked` says, but not the bytes that were `dropped`. */
export function received(
  host: ElfHost,
  asked: Receiving,
  value: number,
  outputs: readonly Uint8Array[],
  dropped = false
): number {
  const { at, name, nameRoom, spans, control, controlRoom } = asked;
  const [header, ...rest] = outputs;
  if (header === undefined) return value;
  const head = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const guest = host.fields(at, MSGHDR_SIZE, RIGHT.write);
  const gotName = head.getUint32(8, true);
  const gotControl = Number(head.getBigUint64(40, true));
  const nameBytes = nameRoom > 0 ? rest.shift() : undefined;
  const controlBytes = controlRoom > 0 ? rest.pop() : undefined;
  if (nameBytes !== undefined) host.put(name, nameBytes.subarray(0, Math.min(gotName, nameRoom)));
  if (controlBytes !== undefined) host.put(control, controlBytes.subarray(0, Math.min(gotControl, controlRoom)));
  let left = dropped ? 0 : value;
  rest.forEach((bytes, index) => {
    const span = spans[index];
    if (span === undefined) return;
    const length = Math.min(span.length, left);
    left -= length;
    host.put(span.addr, bytes.subarray(0, length));
  });
  guest.setUint32(8, gotName, true);
  guest.setBigUint64(40, BigInt(gotControl), true);
  guest.setInt32(48, head.getInt32(48, true), true);
  return value;
}

/** `recvmsg` into the guest `msghdr` at `at`. */
function receiveOne(host: ElfHost, at: number, flags: number): number {
  const asked = receiving(host, at);
  const dropped = drops(host, flags);
  return host.process.raw.invoke(NR.recvmsg, [host.int(0), receivingFrame(asked), flags], ({ value, outputs }) =>
    received(host, asked, value, outputs, dropped)
  );
}

/**
 * `sethostname` and `setdomainname`. Linux refuses the caller before it refuses the length, and
 * the length before it reads the name: a length no name has goes to the kernel as a name one
 * byte too long, with nothing read.
 */
/**
 * `seccomp(operation, flags, args)`. The kernel takes what `args` points to: for a filter the
 * instructions of the `struct sock_fprog`, for `SECCOMP_GET_ACTION_AVAIL` the action. Once a
 * thread has a mode, every call of the process is brought to the kernel first.
 */
function seccomp(host: ElfHost, operation: number, flags: number, addr: number): number {
  let args: Uint8Array = new Uint8Array(0);
  if (operation === SECCOMP_SET_MODE_FILTER) {
    // Flags that there are not are refused before the program is looked at.
    if ((flags & ~SECCOMP_FILTER_FLAGS) !== 0) return fail(ERRNO.EINVAL);
    const program = host.fields(addr, 16);
    const length = program.getUint16(0, true);
    if (length === 0 || length > SECCOMP_MAX_PROGRAM) return fail(ERRNO.EINVAL);
    args = host.span(host.address(program.getBigUint64(8, true)), length * 8);
  } else if (operation === SECCOMP_GET_ACTION_AVAIL) args = host.span(addr, 4);
  else if (addr !== 0) return fail(ERRNO.EINVAL);
  const result = host.invoke(NR.seccomp, [operation, flags, input(args), args.length]);
  if (operation !== SECCOMP_GET_ACTION_AVAIL && result === 0) host.space.screened = true;
  return result;
}

/** The numbers of `SO_ATTACH_FILTER` and of `struct sock_fprog`, as `SECCOMP_MAX_PROGRAM`. */
const SO_ATTACH_FILTER = 26;
const SOCK_FPROG = 16;

/**
 * The value of an option a program sets, as the kernel takes it: of a filter the instructions,
 * which the program's struct points to, and none for a struct that is no filter.
 */
export function optionValue(host: ElfHost, level: number, name: number, addr: number, length: number): Uint8Array {
  if (level !== SOL_SOCKET || name !== SO_ATTACH_FILTER) return host.span(addr, length);
  const none = new Uint8Array(0);
  if (length !== SOCK_FPROG) return none;
  const program = host.fields(addr, SOCK_FPROG);
  const [count, insns] = [program.getUint16(0, true), program.getBigUint64(8, true)];
  return count <= SECCOMP_MAX_PROGRAM && insns !== 0n ? host.span(host.address(insns), count * 8) : none;
}

function setsockopt(host: ElfHost): number {
  const [fd, level, name] = [host.int(0), host.int(1), host.int(2)];
  const value = optionValue(host, level, name, host.ptr(3), host.uint(4));
  return host.invoke(NR.setsockopt, [fd, level, name, input(value), value.length]);
}

const askClock = pass(NR.clock_gettime, "i", { out: 16 });

/** `clock_gettime`: the clock everything is measured by without the kernel, unless a filter is to see the call. */
function clockGettime(host: ElfHost): ReturnType<Call> {
  if (host.int(0) !== CLOCK_MONOTONIC || host.space.screened || host.tracing.active) return askClock(host);
  const time = host.fields(host.ptr(1), 16, RIGHT.write);
  const now = host.clock.now(() => {
    askClock(host);
    return time.getBigInt64(0, true) * NANOS + time.getBigInt64(8, true);
  });
  time.setBigInt64(0, now / NANOS, true);
  time.setBigInt64(8, now % NANOS, true);
  return 0;
}

const enterNamespace = pass(NR.setns, "i", "u");
function setns(host: ElfHost): ReturnType<Call> {
  const entered = enterNamespace(host);
  host.clock.forget();
  return entered;
}

/** `PERF_ATTR_SIZE_VER0`, the shortest `struct perf_event_attr`, and the longest taken. */
const PERF_ATTR = { shortest: 64, longest: 4096, size: 4 } as const;

/**
 * `perf_event_open(attr, pid, cpu, group_fd, flags)`. The struct says its own size in its
 * second word, zero for the first version's; the kernel takes that many bytes.
 */
function perfEventOpen(host: ElfHost): number {
  const addr = host.ptr(0);
  const size = host.fields(addr, 8).getUint32(PERF_ATTR.size, true) || PERF_ATTR.shortest;
  if (size < PERF_ATTR.shortest || size > PERF_ATTR.longest) return fail(ERRNO.E2BIG);
  const attr = host.span(addr, size);
  return host.invoke(NR.perf_event_open, [input(attr), size, host.int(1), host.int(2), host.int(3), host.uint(4)]);
}

/** The calls that change how much is mapped, and the change the kernel is told of. */
const MEMORY_CALLS: ReadonlySet<number> = new Set([NR.brk, NR.mmap, NR.munmap, NR.mremap, NR.mprotect]);
const MEMORY_STEP = 64 * 1024;
/** What is said to be used when that was not counted. */
const NOT_COUNTED = -1;

/** The longest `struct landlock_ruleset_attr` taken: a page, as Linux takes. */
const LANDLOCK_ATTR_MAX = 4096;
const LANDLOCK_RULE_PATH_BENEATH = 1;
/** `sizeof(struct landlock_path_beneath_attr)`, which is packed. */
const LANDLOCK_PATH_BENEATH = 12;

/**
 * `landlock_create_ruleset(attr, size, flags)`. The kernel takes the bytes `attr` points to.
 * With a flag (the version question) there must be no struct.
 */
function landlockCreateRuleset(host: ElfHost): number {
  const [addr, size, flags] = [host.ptr(0), host.long(1), host.uint(2)];
  if (flags !== 0) {
    if (addr !== 0 || size !== 0) return fail(ERRNO.EINVAL);
    return host.invoke(NR.landlock_create_ruleset, [input(new Uint8Array(0)), 0, flags]);
  }
  if (size > LANDLOCK_ATTR_MAX) return fail(ERRNO.E2BIG);
  const attr = host.span(addr, size);
  return host.invoke(NR.landlock_create_ruleset, [input(attr), attr.length, flags]);
}

/** The longest name of a type of keys with its NUL, and the longest payload of a key. */
const KEY_TYPE = 32;
const KEY_PAYLOAD = (1 << 20) - 1;
const KEYCTL = {
  JOIN_SESSION_KEYRING: 1,
  UPDATE: 2,
  DESCRIBE: 6,
  SEARCH: 10,
  READ: 11,
  INSTANTIATE: 12,
  GET_SECURITY: 17,
  REJECT: 19,
  INSTANTIATE_IOV: 20,
  DH_COMPUTE: 23,
  RESTRICT_KEYRING: 29,
  MOVE: 30,
  CAPABILITIES: 31
};

/** A string of a call on keys, with its NUL: one of `limit` bytes or more is `EINVAL`. */
function keyString(host: ElfHost, addr: number, limit = PATH_MAX): Uint8Array {
  let text: Uint8Array;
  try {
    text = host.cstring(addr);
  } catch (error) {
    throw error instanceof Fault && error.errno === ERRNO.ENAMETOOLONG ? new Fault(ERRNO.EINVAL) : error;
  }
  return text.length > limit ? fail(ERRNO.EINVAL) : text;
}

/** What of a payload goes with its call: the kernel is given the rest before. */
function keyPayload(host: ElfHost, payload: Uint8Array): Uint8Array {
  if (payload.length <= ROOM) return payload;
  host.invoke(NR.nuriteo_key_data, [input(payload.subarray(0, ROOM)), ROOM]);
  return payload.subarray(ROOM);
}

/** `add_key(type, description, payload, plen, ringid)`. */
function addKey(host: ElfHost): number {
  const length = host.count(3);
  if (length > KEY_PAYLOAD) return fail(ERRNO.EINVAL);
  const type = keyString(host, host.ptr(0), KEY_TYPE);
  const name = host.ptr(1);
  const description = name === 0 ? 0 : input(keyString(host, name));
  const payload = keyPayload(host, length === 0 ? new Uint8Array(0) : host.span(host.ptr(2), length));
  return host.invoke(NR.add_key, [input(type), description, input(payload), payload.length, host.int(4)]);
}

/** `request_key(type, description, callout_info, dest_keyring)`. */
function requestKey(host: ElfHost): number {
  const type = keyString(host, host.ptr(0), KEY_TYPE);
  const description = keyString(host, host.ptr(1));
  const info = host.ptr(2);
  const callout = info === 0 ? 0 : input(keyString(host, info));
  return host.invoke(NR.request_key, [input(type), input(description), callout, host.int(3)]);
}

/**
 * `keyctl(operation, ...)`. What an operation points to goes to the kernel as one run of bytes,
 * and what it fills in comes back from `nuriteo_keyctl_get`.
 */
function keyctl(host: ElfHost): number {
  const operation = host.int(0);
  const call = (third: number, fourth: number, data: Uint8Array): number =>
    host.invoke(NR.keyctl, [operation, host.int(1), third, fourth, input(data), data.length]);
  const strings = (...parts: readonly Uint8Array[]): Uint8Array => {
    const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
    let at = 0;
    for (const part of parts) {
      joined.set(part, at);
      at += part.length;
    }
    // The last is as long as it is.
    return joined.subarray(0, Math.max(joined.length - 1, 0));
  };
  switch (operation) {
    case KEYCTL.JOIN_SESSION_KEYRING: {
      const name = host.ptr(1);
      const text = name === 0 ? new Uint8Array(0) : strings(keyString(host, name));
      return host.invoke(NR.keyctl, [operation, name === 0 ? 0 : 1, 0, 0, input(text), text.length]);
    }
    case KEYCTL.UPDATE: {
      const length = host.count(3);
      if (length > PAGE) return fail(ERRNO.EINVAL);
      return call(0, 0, length === 0 ? new Uint8Array(0) : host.span(host.ptr(2), length));
    }
    case KEYCTL.SEARCH: {
      const type = keyString(host, host.ptr(2), KEY_TYPE);
      return call(host.int(4), 0, strings(type, keyString(host, host.ptr(3))));
    }
    case KEYCTL.INSTANTIATE: {
      const length = host.count(3);
      if (length > KEY_PAYLOAD) return fail(ERRNO.EINVAL);
      const payload = host.ptr(2) === 0 ? new Uint8Array(0) : host.span(host.ptr(2), length);
      return call(0, host.int(4), keyPayload(host, payload));
    }
    case KEYCTL.INSTANTIATE_IOV: {
      const count = host.ptr(2) === 0 ? 0 : host.count(3);
      if (count > IOV_MAX) return fail(ERRNO.EINVAL);
      const vectors = host.fields(host.ptr(2), count * IOVEC_SIZE);
      const parts = Array.from({ length: count }, (_, index) => ({
        addr: host.address(vectors.getBigUint64(index * IOVEC_SIZE, true)),
        length: Number(vectors.getBigUint64(index * IOVEC_SIZE + 8, true))
      }));
      const length = parts.reduce((sum, part) => sum + part.length, 0);
      if (length > KEY_PAYLOAD) return fail(ERRNO.EINVAL);
      const payload = new Uint8Array(length);
      let at = 0;
      for (const part of parts) {
        payload.set(host.span(part.addr, part.length), at);
        at += part.length;
      }
      return call(0, host.int(4), keyPayload(host, payload));
    }
    case KEYCTL.REJECT: {
      const ring = new Uint8Array(4);
      new DataView(ring.buffer).setInt32(0, host.int(4), true);
      return call(host.int(2), host.int(3), ring);
    }
    case KEYCTL.DH_COMPUTE:
      return diffieHellman(host);
    case KEYCTL.RESTRICT_KEYRING: {
      const [type, rule] = [host.ptr(2), host.ptr(3)];
      const given = (type === 0 ? 0 : 1) | (rule === 0 ? 0 : 2);
      if (given !== 3) return call(given, 0, new Uint8Array(0));
      return call(given, 0, strings(keyString(host, type, KEY_TYPE), keyString(host, rule)));
    }
    case KEYCTL.MOVE: {
      const flags = new Uint8Array(4);
      new DataView(flags.buffer).setUint32(0, host.uint(4), true);
      return call(host.int(2), host.int(3), flags);
    }
    case KEYCTL.DESCRIBE:
    case KEYCTL.READ:
    case KEYCTL.GET_SECURITY:
      return keyctlGet(host, operation, host.int(1), host.ptr(2), host.count(3));
    case KEYCTL.CAPABILITIES:
      return keyctlGet(host, operation, 0, host.ptr(1), host.count(2));
    default:
      return call(host.int(2), host.int(3), new Uint8Array(0));
  }
}

/** The longest name of a hash, and `struct keyctl_kdf_params`. */
const KEY_HASH = 128;
const KDF = { hash: 0, other: 8, otherLength: 16, spare: 20, size: 56, most: 64 } as const;

/** `KEYCTL_DH_COMPUTE(params, buffer, size, kdf)`: the kernel computes, and gives the result after. */
function diffieHellman(host: ElfHost): number {
  const [params, buffer, size, kdf] = [host.ptr(1), host.ptr(2), host.count(3), host.ptr(4)];
  if (params === 0 || (buffer === 0 && size > 0)) return fail(ERRNO.EINVAL);
  let derive = new Uint8Array(0);
  // The private number, the prime and the base.
  const keys = host.span(params, 12).slice();
  if (kdf !== 0) {
    const bytes = host.span(kdf, KDF.size);
    const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const length = fields.getUint32(KDF.otherLength, true);
    if (bytes.subarray(KDF.spare, KDF.spare + 32).some((byte) => byte !== 0)) return fail(ERRNO.EINVAL);
    if (length > KDF.most) return fail(ERRNO.EMSGSIZE);
    const [hash, other] = [KDF.hash, KDF.other].map((at) => host.address(fields.getBigUint64(at, true)));
    const name = keyString(host, hash ?? 0, KEY_HASH);
    derive = new Uint8Array(name.length + (other === 0 ? 0 : length));
    derive.set(name);
    if (other !== undefined && other !== 0) derive.set(host.span(other, length), name.length);
  }
  const data = new Uint8Array(16 + derive.length);
  data.set(keys);
  new DataView(data.buffer).setUint32(12, Math.min(size, 0xffff_ffff), true);
  data.set(derive, 16);
  const length = host.invoke(NR.keyctl, [KEYCTL.DH_COMPUTE, 0, 0, 0, input(data), data.length]);
  return size === 0 ? length : keyctlGet(host, KEYCTL.DH_COMPUTE, 0, buffer, size);
}

/** What `operation` says of a key into the `size` bytes at `addr`; returns how long it is. */
function keyctlGet(host: ElfHost, operation: number, key: number, addr: number, size: number): number {
  const room = addr === 0 ? 0 : Math.min(size, KEY_PAYLOAD);
  const { length, text } = host.process.raw.invoke(
    NR.nuriteo_keyctl_get,
    [operation, key, output(room), room],
    ({ value, outputs: [bytes] }) => ({
      length: value,
      text: bytes?.slice(0, Math.max(value, 0)) ?? new Uint8Array(0)
    })
  );
  if (room === 0) return length;
  // A description or a payload comes whole or not at all.
  const whole = operation === KEYCTL.DESCRIBE || operation === KEYCTL.READ;
  if (length <= room || !whole) host.put(addr, text);
  // And a program newer than the kernel finds no capability where the kernel has no word of it.
  if (operation === KEYCTL.CAPABILITIES && room > length) {
    host.put(addr + length, new Uint8Array(room - length));
  }
  return length;
}

const FSCONFIG_SET_BINARY = 2;
/** The most bytes of a binary parameter of a filesystem. */
const FSCONFIG_BINARY_MAX = 1024 * 1024;

/** `fsconfig(fd, cmd, key, value, aux)`: a binary value is read, and the kernel told that there is one. */
function fsconfig(host: ElfHost): number {
  const [cmd, aux] = [host.uint(1), host.int(4)];
  const text = (index: number): FrameArg => {
    const addr = host.ptr(index);
    return addr === 0 ? 0 : input(host.cstring(addr));
  };
  let value: FrameArg = 0;
  if (cmd !== FSCONFIG_SET_BINARY) value = text(3);
  else if (host.ptr(3) !== 0 && aux > 0 && aux <= FSCONFIG_BINARY_MAX) {
    host.span(host.ptr(3), aux);
    value = input(new Uint8Array(1));
  }
  return host.invoke(NR.fsconfig, [host.int(0), cmd, text(2), value, aux]);
}

/** The `struct mount_attr` that arguments 3 and 4 tell of. */
function mountAttr(host: ElfHost): Uint8Array {
  const size = host.long(4);
  return size > PAGE ? fail(ERRNO.E2BIG) : host.span(host.ptr(3), size);
}

/** `mount_setattr(dirfd, path, flags, attr, size)`. */
function mountSetattr(host: ElfHost): number {
  const attr = mountAttr(host);
  const path = input(host.cstring(host.ptr(1)));
  return host.invoke(NR.mount_setattr, [host.int(0), path, host.uint(2), input(attr), attr.length]);
}

/** `open_tree_attr(dirfd, path, flags, attr, size)`, which without `attr` is `open_tree`. */
function openTreeAttr(host: ElfHost): number {
  const path = input(host.cstring(host.ptr(1)));
  if (host.ptr(3) === 0) {
    if (host.long(4) !== 0) return fail(ERRNO.EINVAL);
    return host.invoke(NR.open_tree, [host.int(0), path, host.uint(2)]);
  }
  const attr = mountAttr(host);
  return host.invoke(NR.open_tree_attr, [host.int(0), path, host.uint(2), input(attr), attr.length]);
}

/** The sizes of the first `struct mnt_id_req` and of the one known here. */
const MNT_ID_REQ_VER0 = 24;
const MNT_ID_REQ = 32;
/** The most ids `listmount` is asked for at once. */
const LISTMOUNT_MAX = 1_000_000;

/** The mount, the parameter and the mount namespace of the `struct mnt_id_req` at argument 0. */
function mountRequest(host: ElfHost): bigint[] {
  const addr = host.ptr(0);
  const size = host.fields(addr, 4).getUint32(0, true);
  if (size > PAGE) return fail(ERRNO.E2BIG);
  if (size < MNT_ID_REQ_VER0) return fail(ERRNO.EINVAL);
  const given = host.span(addr, size);
  // What a later kernel knows of must ask for nothing.
  if (given.subarray(MNT_ID_REQ).some((byte) => byte !== 0)) return fail(ERRNO.E2BIG);
  const known = new Uint8Array(MNT_ID_REQ);
  known.set(given.subarray(0, MNT_ID_REQ));
  const fields = new DataView(known.buffer);
  if (fields.getUint32(4, true) !== 0) return fail(ERRNO.EINVAL);
  return [8, 16, 24].map((at) => fields.getBigInt64(at, true));
}

/** `statmount(req, buf, bufsize, flags)`: the kernel returns how much of the struct there is. */
function statmount(host: ElfHost): number {
  const flags = host.uint(3);
  if (flags !== 0) return fail(ERRNO.EINVAL);
  const request = mountRequest(host);
  const size = Math.min(host.count(2), ROOM);
  const told = host.take(NR.statmount, [...request, output(size), size, flags]);
  host.put(host.ptr(1), told);
  return 0;
}

/** `listmount(req, mnt_ids, nr_mnt_ids, flags)`: the kernel counts bytes, and the program ids. */
function listmount(host: ElfHost): number {
  const [count, flags] = [host.count(2), host.uint(3)];
  if (count > LISTMOUNT_MAX) return fail(ERRNO.EOVERFLOW);
  const size = Math.min(count * 8, ROOM);
  // The flags are looked at before the request is.
  const request = flags > 1 ? [-1, 0, 0] : mountRequest(host);
  host.span(host.ptr(1), count * 8, RIGHT.write);
  const ids = host.take(NR.listmount, [...request, output(size), size, flags]);
  host.put(host.ptr(1), ids);
  return ids.length / 8;
}

/**
 * The commands of `bpf` that have something to read or write besides the attributes, and how
 * much of `union bpf_attr` the kernel has: all of it that there is.
 */
const BPF = {
  lookup: 1,
  update: 2,
  delete: 3,
  nextKey: 4,
  load: 5,
  pin: 6,
  get: 7,
  testRun: 10,
  nextProgram: 11,
  nextMap: 12,
  info: 15,
  query: 16,
  take: 21,
  attr: 160,
  license: 128,
  longest: 1 << 16,
  insn: 8
} as const;
/** The lengths and the addresses in `struct bpf_prog_info` that are the caller's to give. */
const BPF_PROG_INFO = { bytes: 232, xlatedLength: 20, xlated: 32, maps: 52, mapIds: 56 } as const;
/** The most a test run may be given, as on Linux: a page less what the kernel has around it. */
const BPF_PACKET = PAGE - 320 - 256;
const BPF_CHUNK = 64 * 1024;

/** What the last `bpf` had to say. */
function bpfReply(host: ElfHost): Uint8Array {
  let reply = new Uint8Array(0);
  for (;;) {
    const part = host.sys.nuriteo_bpf_reply(BPF_CHUNK);
    const longer = new Uint8Array(reply.byteLength + part.byteLength);
    longer.set(reply);
    longer.set(part, reply.byteLength);
    reply = longer;
    if (part.byteLength < BPF_CHUNK) return reply;
  }
}

/**
 * `bpf(cmd, attr, size)`. The kernel has the attributes and, behind them, what they point to;
 * what it has to say besides a number is got after it and written where they say.
 */
function bpf(host: ElfHost): number {
  const [cmd, addr, size] = [host.uint(0), host.ptr(1), host.uint(2)];
  if (size > PAGE) return fail(ERRNO.E2BIG);
  const given = host.span(addr, size);
  // Of a later version, and asks for something.
  if (given.subarray(BPF.attr).some((byte) => byte !== 0)) return fail(ERRNO.E2BIG);
  const bytes = new Uint8Array(BPF.attr);
  bytes.set(given.subarray(0, BPF.attr));
  const attr = new DataView(bytes.buffer);
  const word = (at: number): number => attr.getUint32(at, true);
  const pointer = (at: number): number => host.address(attr.getBigUint64(at, true));
  const ask = (more?: Uint8Array, index = 0): number => {
    const data = new Uint8Array(BPF.attr + (more?.byteLength ?? 0));
    data.set(bytes);
    if (more !== undefined) data.set(more, BPF.attr);
    return host.invoke(NR.bpf, [cmd, input(data), data.length, index]);
  };
  const tell = (at: number, value: number): void => {
    if (size >= at + 4) host.fields(addr + at, 4).setUint32(0, value, true);
  };
  switch (cmd) {
    case BPF.lookup:
    case BPF.update:
    case BPF.delete:
    case BPF.nextKey:
    case BPF.take: {
      const sizes = ask(undefined, 1);
      const [key, value] = [sizes % 65536, Math.floor(sizes / 65536)];
      const element = new Uint8Array(key + (cmd === BPF.update ? value : 0));
      const first = cmd === BPF.nextKey && pointer(8) === 0;
      if (!first) element.set(host.span(pointer(8), key));
      if (cmd === BPF.update) element.set(host.span(pointer(16), value), key);
      const result = ask(first ? undefined : element);
      if (cmd !== BPF.update && cmd !== BPF.delete) host.put(pointer(16), bpfReply(host));
      return result;
    }
    case BPF.load: {
      const count = word(4);
      if (count === 0 || count > BPF.longest) return fail(ERRNO.E2BIG);
      const program = new Uint8Array(BPF.license + count * BPF.insn);
      if (pointer(16) === 0) return fail(ERRNO.EFAULT);
      program.set(host.cstring(pointer(16)).subarray(0, BPF.license - 1));
      program.set(host.span(pointer(8), count * BPF.insn), BPF.license);
      try {
        return ask(program);
      } finally {
        // The log of the verifier, which above all says why not.
        if (word(24) !== 0) host.put(pointer(32), bpfReply(host));
      }
    }
    case BPF.pin:
    case BPF.get:
      return ask(host.cstring(pointer(0)).slice(0, -1));
    case BPF.testRun: {
      const [length, data, out] = [word(8), pointer(16), pointer(24)];
      if (length > BPF_PACKET) return fail(ERRNO.EINVAL);
      ask(host.span(data, length));
      const reply = bpfReply(host);
      const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
      const packet = reply.subarray(8);
      const room = word(12);
      // No room given is that there is enough.
      const fits = room === 0 || packet.byteLength <= room;
      if (out !== 0) host.put(out, packet.subarray(0, fits ? undefined : room));
      tell(4, view.getUint32(0, true));
      tell(12, packet.byteLength);
      tell(36, view.getUint32(4, true));
      return fits || out === 0 ? 0 : fail(ERRNO.ENOSPC);
    }
    case BPF.nextProgram:
    case BPF.nextMap: {
      tell(4, ask());
      return 0;
    }
    case BPF.info: {
      ask();
      return bpfInfo(host, bpfReply(host), { addr: pointer(8), room: word(4), tell });
    }
    case BPF.query: {
      const result = ask();
      const [found, room, ids] = [result % 2 ** 32, word(24), pointer(16)];
      tell(12, Math.floor(result / 2 ** 32));
      tell(24, found);
      if (room === 0 || ids === 0 || found === 0) return 0;
      const told = Math.min(room, found);
      for (let index = 0; index < told; index += 1) {
        host.fields(ids + index * 4, 4).setUint32(0, ask(undefined, index + 1), true);
      }
      return found > room ? fail(ERRNO.ENOSPC) : 0;
    }
    default:
      return ask();
  }
}

/** `BPF_OBJ_GET_INFO_BY_FD`: a struct, and for a program what the caller gave room for. */
function bpfInfo(
  host: ElfHost,
  reply: Uint8Array,
  to: { readonly addr: number; readonly room: number; readonly tell: (at: number, value: number) => void }
): number {
  const given = host.span(to.addr, to.room).slice();
  const whole = reply.byteLength >= BPF_PROG_INFO.bytes;
  const info = reply.slice(0, whole ? BPF_PROG_INFO.bytes : reply.byteLength);
  // Of a later version, and asks for something.
  if (given.subarray(info.byteLength).some((byte) => byte !== 0)) return fail(ERRNO.E2BIG);
  const asked = new Uint8Array(BPF_PROG_INFO.bytes);
  asked.set(given.subarray(0, asked.byteLength));
  const [before, now] = [new DataView(asked.buffer), new DataView(info.buffer)];
  if (whole) {
    const maps = now.getUint32(BPF_PROG_INFO.maps, true) * 4;
    const ids = reply.subarray(info.byteLength, info.byteLength + maps);
    const insns = reply.subarray(info.byteLength + maps);
    for (const [length, at, unit, data] of [
      [BPF_PROG_INFO.maps, BPF_PROG_INFO.mapIds, 4, ids],
      [BPF_PROG_INFO.xlatedLength, BPF_PROG_INFO.xlated, 1, insns]
    ] as const) {
      const place = before.getBigUint64(at, true);
      const room = Math.min(before.getUint32(length, true) * unit, data.byteLength);
      if (room > 0) host.put(host.address(place), data.subarray(0, room));
      now.setBigUint64(at, place, true);
    }
  }
  const length = Math.min(to.room, info.byteLength);
  host.put(to.addr, info.subarray(0, length));
  to.tell(4, length);
  return 0;
}

/** `landlock_add_rule(ruleset_fd, rule_type, rule_attr, flags)`: a rule on a file hierarchy. */
function landlockAddRule(host: ElfHost): number {
  const type = host.uint(1);
  // Of another type the kernel says EINVAL, after it has looked at the flags and the ruleset.
  let attr: Uint8Array = new Uint8Array(0);
  if (type === LANDLOCK_RULE_PATH_BENEATH) attr = host.span(host.ptr(2), LANDLOCK_PATH_BENEATH);
  return host.invoke(NR.landlock_add_rule, [host.int(0), type, input(attr), attr.length, host.uint(3)]);
}

/** `MAX_HANDLE_SZ`, and what the kernel fills for a handle: the mount id, the type and the handle. */
const MAX_HANDLE = 128;
const HANDLE_RECORD = 20;

/**
 * `name_to_handle_at`: the kernel gives the mount id and the handle, and the `struct file_handle`
 * of the program, with its `EOVERFLOW` when too short, is made here.
 */
function nameToHandleAt(host: ElfHost): number {
  const header = host.fields(host.ptr(2), 8, RIGHT.write);
  const room = header.getUint32(0, true);
  if (room > MAX_HANDLE) return -ERRNO.EINVAL;
  const path = input(host.cstring(host.ptr(1)));
  const record = host.take(NR.name_to_handle_at, [
    host.int(0),
    path,
    output(HANDLE_RECORD),
    HANDLE_RECORD,
    host.uint(4)
  ]);
  const handle = record.subarray(8);
  host.span(host.ptr(3), 4, RIGHT.write).set(record.subarray(0, 4));
  header.setUint32(0, handle.length, true);
  header.setInt32(4, new DataView(record.buffer, record.byteOffset + 4, 4).getInt32(0, true), true);
  if (room < handle.length) return -ERRNO.EOVERFLOW;
  host.span(host.ptr(2) + 8, handle.length, RIGHT.write).set(handle);
  return 0;
}

/** `open_by_handle_at`: the kernel takes the type and the bytes of the handle. */
function openByHandleAt(host: ElfHost): number {
  const at = host.ptr(1);
  const length = host.fields(at, 8).getUint32(0, true);
  if (length === 0 || length > MAX_HANDLE) return -ERRNO.EINVAL;
  // The type and the handle follow the length.
  const handle = host.span(at + 4, 4 + length);
  return host.invoke(NR.open_by_handle_at, [host.int(0), input(handle), handle.length, openFlagsIn(host.int(2))]);
}

/** `sizeof(struct file_attr)`, of the first version of it and the only one. */
const FILE_ATTR = 24;

/**
 * `file_getattr` and `file_setattr`: a `struct file_attr` that is longer than the kernel's is
 * one of a later Linux, whose other fields must be zero in what is set and are zero in what is
 * said.
 */
const fileAttr =
  (nr: number): Call =>
  (host) => {
    const [at, size, flags] = [host.ptr(2), host.count(3), host.int(4)];
    if ((flags & ~(AT.AT_SYMLINK_NOFOLLOW | AT.AT_EMPTY_PATH)) !== 0) return -ERRNO.EINVAL;
    if (size > PAGE) return -ERRNO.E2BIG;
    if (size < FILE_ATTR) return -ERRNO.EINVAL;
    const name = host.ptr(1);
    const path = name === 0 ? 0 : input(host.cstring(name));
    if (nr === NR.file_setattr) {
      const attr = host.span(at, size);
      if (attr.subarray(FILE_ATTR).some((byte) => byte !== 0)) return -ERRNO.E2BIG;
      return host.invoke(NR.file_setattr, [host.int(0), path, input(attr.subarray(0, FILE_ATTR)), FILE_ATTR, flags]);
    }
    const attr = host.filled(NR.file_getattr, [host.int(0), path, output(FILE_ATTR), flags]);
    const out = host.span(at, size, RIGHT.write);
    out.fill(0);
    out.set(attr);
    return 0;
  };

/** `cachestat`: the `struct cachestat_range`, an offset and a length, goes by value. */
function cachestat(host: ElfHost): number {
  const [fd, out] = [host.int(0), host.ptr(2)];
  host.descriptor(fd);
  const range = host.fields(host.ptr(1), 16);
  const [from, length] = [range.getBigInt64(0, true), range.getBigInt64(8, true)];
  host.span(out, 40, RIGHT.write);
  return host.invoke(
    NR.cachestat,
    [fd, from, length, output(40), host.uint(3)],
    [{ addr: out, length: 40, written: "all", unit: 1 }]
  );
}

function nameOfSystem(nr: number): Call {
  const forward = pass(nr, data(1), "u");
  return (host) => {
    const length = host.int(1);
    if (length >= 0 && length < UTS_FIELD) return forward(host);
    return host.invoke(nr, [input(new Uint8Array(UTS_FIELD)), UTS_FIELD]);
  };
}

/** The `syslog` actions that fill the buffer; in the rest the third argument is no length. */
const SYSLOG_READS = new Set([2, 3, 4]);
const SYSLOG_CONSOLE_LEVEL = 8;

/**
 * `syslog(action, buffer, length)`. The kernel takes the console level of action 8 as a length
 * with no buffer behind it.
 */
function syslog(host: ElfHost): number {
  const action = host.int(0);
  const length = host.int(2);
  if (SYSLOG_READS.has(action)) {
    if (length < 0 || host.ptr(1) === 0) return -ERRNO.EINVAL;
    return pass(NR.syslog, "i", buffer(2), "u")(host) ?? 0;
  }
  const level = action === SYSLOG_CONSOLE_LEVEL ? length : 0;
  if (level < 0 || level > 64) return -ERRNO.EINVAL;
  return host.invoke(NR.syslog, [action, output(level), level]);
}

/** A structure of `size` bytes the program may leave out, as the kernel takes it: the bytes and their count. */
function optional(host: ElfHost, index: number, size: number): [FrameArg, number] {
  const at = host.ptr(index);
  return at === 0 ? [input(new Uint8Array(0)), 0] : [input(host.span(at, size)), size];
}

/** The longest name of a `memfd_create`, with its NUL. */
const MEMFD_NAME = 250;
/** `sizeof(struct itimerspec)`. */
const TIMER_SPEC = 32;
const SIGEV_THREAD = 2;
/** What a thread that waits for word of a queue is sent, on a netlink socket. */
const NOTIFY_COOKIE = 32;

/** `mq_notify`: for `SIGEV_THREAD` the value of the event points at a cookie, which goes with it. */
function mqNotify(host: ElfHost): number {
  const [event, size] = optional(host, 1, SIGEVENT_SIZE);
  if (size === 0) return host.invoke(NR.mq_notify, [host.int(0), event, 0]);
  const at = host.fields(host.ptr(1), SIGEVENT_SIZE);
  if (at.getInt32(12, true) !== SIGEV_THREAD) return host.invoke(NR.mq_notify, [host.int(0), event, size]);
  const both = new Uint8Array(size + NOTIFY_COOKIE);
  both.set(host.span(host.ptr(1), size));
  both.set(host.span(low(at, 0), NOTIFY_COOKIE), size);
  return host.invoke(NR.mq_notify, [host.int(0), input(both), both.length]);
}

/** `sizeof(struct timex)`. */
const TIMEX = 208;

/** `adjtimex` and, with the clock first, `clock_adjtime`: the struct at argument `index` goes in and comes back. */
function adjustClock(nr: number, index: number): Call {
  return (host) => {
    const at = host.ptr(index);
    const request = input(host.span(at, TIMEX, RIGHT.write));
    const lead = index === 0 ? [] : [host.int(0)];
    return host.invoke(
      nr,
      [...lead, request, TIMEX, output(TIMEX)],
      [{ addr: at, length: TIMEX, written: "all", unit: 1 }]
    );
  };
}

/** `settimeofday(tv, tz)`: the timezone goes as its two numbers. */
function settimeofday(host: ElfHost): number {
  const zoneAt = host.ptr(1);
  const zone = zoneAt === 0 ? undefined : host.fields(zoneAt, 8);
  const [west, dst] = zone === undefined ? [0, 0] : [zone.getInt32(0, true), zone.getInt32(4, true)];
  return host.invoke(NR.settimeofday, [...optional(host, 0, 16), zone === undefined ? 0 : 1, west, dst]);
}

function mqGetsetattr(host: ElfHost): number {
  const old = host.ptr(2);
  if (old === 0) return host.invoke(NR.mq_getsetattr, [host.int(0), ...optional(host, 1, MQ_ATTR), 0]);
  host.span(old, MQ_ATTR, RIGHT.write);
  const out = { addr: old, length: MQ_ATTR, unit: 1, written: "all" as const };
  return host.invoke(NR.mq_getsetattr, [host.int(0), ...optional(host, 1, MQ_ATTR), output(MQ_ATTR)], [out]);
}

function uname(host: ElfHost): number {
  const at = host.ptr(0);
  const result = pass(NR.uname, { out: UTS_FIELD * 6 })(host) ?? 0;
  if (result === 0) {
    const machine = host.span(at + UTS_FIELD * 4, UTS_FIELD, RIGHT.write);
    machine.fill(0);
    for (let index = 0; index < MACHINE.length; index += 1) machine[index] = MACHINE.charCodeAt(index);
  }
  return result;
}

/**
 * `clone` as a thread or as a fork. A forked child gets a copy of the memory even when the
 * caller asked to share it for a `vfork`, and its parent is then given what the child wrote
 * (elf/vfork.ts).
 */
function clone(host: ElfHost): number {
  const flags = host.uint(0);
  // libc's fork passes two arguments: the registers of the others hold whatever was there.
  const wanted = (flag: number, index: number): number => ((flags & flag) === 0 ? 0 : host.ptr(index));
  // `clone` returns the descriptor of CLONE_PIDFD where CLONE_PARENT_SETTID puts the tid.
  const ptid = wanted(CLONE_PARENT_SETTID | CLONE_PIDFD, 2);
  if ((flags & CLONE_PIDFD) !== 0 && (flags & CLONE_PARENT_SETTID) !== 0) return -ERRNO.EINVAL;
  return cloneWith(host, {
    flags: (flags & ~CSIGNAL) >>> 0,
    signal: flags & CSIGNAL,
    cgroup: -1,
    tids: NO_TIDS,
    stack: host.ptr(1),
    ptid: (flags & CLONE_PARENT_SETTID) === 0 ? 0 : ptid,
    pidfd: (flags & CLONE_PIDFD) === 0 ? 0 : ptid,
    tls: wanted(CLONE_SETTLS, 3),
    ctid: wanted(CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID, 4)
  });
}

/** What `clone` and `clone3` ask for: the flags, how the child is made, and where things go. */
type CloneRequest = ChildAsked & {
  readonly stack: number;
  readonly ptid: number;
  readonly pidfd: number;
  readonly tls: number;
  readonly ctid: number;
};

function cloneWith(host: ElfHost, request: CloneRequest): number {
  const { flags, signal, stack, ptid, pidfd, tls, ctid } = request;
  // The handlers are in the memory, and a thread shares them; a mount namespace of its own
  // has directories that the parent's are not.
  const both = (one: number, other: number): boolean => (flags & one) !== 0 && (flags & other) !== 0;
  if ((flags & CLONE_SIGHAND) !== 0 && (flags & CLONE_VM) === 0) return -ERRNO.EINVAL;
  if ((flags & CLONE_THREAD) !== 0 && (flags & CLONE_SIGHAND) === 0) return -ERRNO.EINVAL;
  if (both(CLONE_FS, CLONE_NEWNS)) return -ERRNO.EINVAL;
  if ((flags & CLONE_PARENT_SETTID) !== 0) host.span(ptid, 4, RIGHT.write);
  if ((flags & CLONE_PIDFD) !== 0) host.span(pidfd, 4, RIGHT.write);
  if ((flags & CLONE_THREAD) !== 0) {
    if (ctid !== 0) host.span(ctid, 4, RIGHT.write);
    // A thread shares the memory, the files and the handlers, or it is not one; and no
    // descriptor names a thread.
    if ((flags & CLONE_VM) === 0 || stack === 0 || (flags & CLONE_PIDFD) !== 0) return -ERRNO.EINVAL;
    // Nor are its namespaces other than those of the thread that makes it, which for the PID
    // and the user one Linux refuses too.
    if ((flags & CLONE_NAMESPACES) !== 0) return -ERRNO.EINVAL;
    return host.startThread(flags, stack, ptid, tls, ctid);
  }
  // Memory shared with a process that is not a thread, and not for the length of a vfork.
  if ((flags & CLONE_VM) !== 0 && (flags & CLONE_VFORK) === 0) return -ERRNO.EAGAIN;
  // A tracer is told by the signal too: a child that sends SIGCHLD is a fork.
  if (host.tracing.active) host.tracing.at(POINT.clone, (flags | signal) >>> 0);
  const pid = fork(host, host.sys, { ...request, ctid: (flags & CLONE_CHILD_SETTID) === 0 ? 0 : ctid });
  if (pid > 0 && (flags & CLONE_PARENT_SETTID) !== 0) host.tell(ptid, pid);
  if (pid > 0 && (flags & CLONE_PIDFD) !== 0) host.tell(pidfd, host.invoke(NR.pidfd_open, [pid, 0]));
  if (pid > 0 && (flags & CLONE_VFORK) !== 0) {
    // Whoever traces both hears of the child before it ends.
    if (host.tracing.active) host.tracing.at(POINT.forked);
    awaitVfork(host, pid);
  }
  return pid;
}

/** `struct clone_args`: eight fields at first, eleven by now, each 8 bytes. */
const CLONE_ARGS = { first: 64, known: 88 };
/** More of them than this no PID namespace is under. */
const MAX_PID_NS_LEVEL = 32;
/** The signals there are are numbered up to this. */
const LAST_SIGNAL = 64n;

/** A structure the program sizes itself: bytes past what is known here must be zero (`E2BIG`). */
function versioned(host: ElfHost, at: number, size: number, first: number, known: number): DataView {
  if (size < first) return fail(ERRNO.EINVAL);
  if (size > PAGE) return fail(ERRNO.E2BIG);
  const given = host.span(at, size);
  if (given.subarray(known).some((byte) => byte !== 0)) return fail(ERRNO.E2BIG);
  const fields = new Uint8Array(known);
  fields.set(given.subarray(0, known));
  return new DataView(fields.buffer);
}

/** A 64-bit field that must be an address or a count here: below 4 GiB. */
function low(fields: DataView, at: number): number {
  const value = fields.getBigUint64(at, true);
  return value >> 32n === 0n ? Number(value) : fail(ERRNO.EINVAL);
}

/**
 * `clone3`: `clone` with its arguments in a structure, the exit signal apart from the flags,
 * and the stack given by its lowest address and size. It can also choose the child's numbers
 * (`set_tid`) and its control group.
 */
function clone3(host: ElfHost): number {
  const fields = versioned(host, host.ptr(0), host.count(1), CLONE_ARGS.first, CLONE_ARGS.known);
  const [flags, signal] = [fields.getBigUint64(0, true), fields.getBigUint64(32, true)];
  const wanted = Number(flags);
  if (flags >= CLONE3_FLAGS || (wanted & (CLONE_DETACHED | (CSIGNAL & ~CLONE_NEWTIME))) !== 0) return -ERRNO.EINVAL;
  if (signal > LAST_SIGNAL) return -ERRNO.EINVAL;
  const [stack, stackSize] = [low(fields, 40), low(fields, 48)];
  if ((stack === 0) !== (stackSize === 0)) return -ERRNO.EINVAL;
  const [tids, levels, cgroup] = [low(fields, 64), low(fields, 72), fields.getBigUint64(80, true)];
  if (levels > MAX_PID_NS_LEVEL || (tids === 0) !== (levels === 0)) return -ERRNO.EINVAL;
  const grouped = wanted >= CLONE_INTO_CGROUP;
  if (grouped && (cgroup > 0x7fff_ffffn || host.count(1) < CLONE_ARGS.known)) return -ERRNO.EINVAL;
  // Who ends with what its parent ends with has no signal of its own to send.
  if ((wanted & (CLONE_THREAD | CLONE_PARENT)) !== 0 && signal !== 0n) return -ERRNO.EINVAL;
  // Handlers are shared or cleared, not both.
  if ((wanted & CLONE_SIGHAND) !== 0 && Math.floor(wanted / CLONE_CLEAR_SIGHAND) % 2 === 1) return -ERRNO.EINVAL;
  // The number of a thread is the kernel's to choose here.
  if ((wanted & CLONE_THREAD) !== 0 && (levels !== 0 || grouped)) return -ERRNO.EINVAL;
  return cloneWith(host, {
    flags: wanted,
    signal: Number(signal),
    cgroup: grouped ? Number(cgroup) : -1,
    tids: levels === 0 ? NO_TIDS : host.span(tids, levels * 4).slice(),
    stack: stack + stackSize,
    pidfd: low(fields, 8),
    ctid: low(fields, 16),
    ptid: low(fields, 24),
    tls: low(fields, 56)
  });
}

/** `struct open_how`: flags, mode and how the path is resolved, each 8 bytes. */
const OPEN_HOW = 24;
const O_CREAT = 0o100;
const O_TMPFILE = 0o20000000;
const RESOLVE = { known: 0x3f, cached: 0x20 };
/** The flags there are, and those that `O_PATH` goes with. */
const PATH_FLAGS = O.O_PATH | O.O_DIRECTORY | O.O_NOFOLLOW | O.O_CLOEXEC;
const OPEN_FLAGS = Object.values(O).reduce<number>((all, flag) => all | flag, 0) | O_CREAT | O_TMPFILE | O_ACCMODE;

/**
 * `openat2`: `openat` that refuses what it does not know, and that the kernel has go only where
 * the program lets it. `RESOLVE_CACHED` answers that it would have to wait.
 */
function openat2(host: ElfHost): number {
  const how = versioned(host, host.ptr(2), host.count(3), OPEN_HOW, OPEN_HOW);
  const [flags, mode, resolve] = [how.getBigUint64(0, true), how.getBigUint64(8, true), how.getBigUint64(16, true)];
  if (flags >> 32n !== 0n || mode > 0o7777n || resolve > BigInt(RESOLVE.known)) return -ERRNO.EINVAL;
  const wanted = Number(flags);
  if (mode !== 0n && (wanted & (O_CREAT | O_TMPFILE)) === 0) return -ERRNO.EINVAL;
  // What `openat` passes over is refused: a flag there is not, and one a path has no use for.
  const known = openFlagsIn(wanted);
  if ((known & ~OPEN_FLAGS) !== 0) return -ERRNO.EINVAL;
  if ((known & O.O_PATH) !== 0 && (known & ~PATH_FLAGS) !== 0) return -ERRNO.EINVAL;
  const path = input(host.cstring(host.ptr(1)));
  if ((Number(resolve) & RESOLVE.cached) !== 0) return -ERRNO.EAGAIN;
  return host.invoke(NR.openat2, [host.int(0), path, openFlagsIn(wanted), Number(mode), Number(resolve)]);
}

/** Where the name of a mapping starts in a line of `/proc/<pid>/maps`. */
const MAPS_NAME_COLUMN = 73;

/** A piece of the address space with one name, as a line of `/proc/<pid>/maps` has it. */
export type Mapped = {
  readonly start: number;
  readonly end: number;
  readonly reserved: boolean;
  /** What the program asked to do with it: `PROT_*`. */
  readonly prot: number;
  readonly shared: boolean;
  readonly name: "[heap]" | "[stack]" | undefined;
  readonly file: FileMapping | undefined;
};

/** What this process has mapped, by address: a range is told in pieces, each of one file, one name, or neither, and cut at `at` too. */
export function piecesOf(host: ElfHost, at: readonly number[] = []): readonly Mapped[] {
  const [heapStart, heapEnd, , , stackTop] = host.space.breaks;
  const names = [
    { start: heapStart, end: heapEnd, name: "[heap]" },
    { start: stackTop - stackSize(host), end: stackTop, name: "[stack]" }
  ] as const;
  const files = filesOf(host);
  const cuts = [...[...names, ...files].flatMap(({ start, end }) => [start, end]), ...at].sort((a, b) => a - b);
  const kinds = host.space.mapped.flatMap(([start, end, reserved]) =>
    host.space.kinds(start, end).map(([from, to, kind]) => ({
      start: from,
      end: to,
      reserved,
      prot: kind & PROT.all,
      shared: (kind & KIND.shared) !== 0
    }))
  );
  return kinds.flatMap(({ start, end, reserved, prot, shared }) => {
    const edges = [...new Set([start, ...cuts.filter((cut) => cut > start && cut < end), end])];
    return edges.slice(1).map((to, index): Mapped => {
      const from = edges[index] ?? start;
      const holds = (range: { start: number; end: number }): boolean => from >= range.start && to <= range.end;
      return { start: from, end: to, reserved, prot, shared, name: names.find(holds)?.name, file: files.find(holds) };
    });
  });
}

/** And what it holds of the memory processes share, with the file of each that is one's. */
function sharedPiecesOf(host: ElfHost): readonly Mapped[] {
  return host.window.kinds.map(([from, to, kind]) => {
    const [start, end] = [from + WINDOW, to + WINDOW];
    const behind = fileBehind(host, start);
    const path = behind === undefined ? undefined : host.sys.nuriteo_map_path(start, PATH_MAX);
    const file =
      behind === undefined || path === undefined
        ? undefined
        : { path, start: behind.start, end: behind.end, offset: behind.offset, shared: true, changed: true };
    return { start, end, reserved: false, prot: kind & PROT.all, shared: true, name: undefined, file };
  });
}

/** The device and inode of the file that is at `path` now; zeros when none is. */
function identity(host: ElfHost, path: Uint8Array): { readonly dev: bigint; readonly ino: bigint } {
  try {
    const { st_dev: dev, st_ino: ino } = host.sys.newfstatat(AT.AT_FDCWD, path, 0);
    return { dev, ino };
  } catch (error) {
    if (error instanceof SyscallError && error.constructor === SyscallError) return { dev: 0n, ino: 0n };
    throw error;
  }
}

/** What `/proc/<pid>/smaps` says of a range of `size` bytes, all of it the process's alone. */
function mapDetails(size: number, reserved: boolean, locked: boolean): string {
  const [all, there] = [size / 1024, reserved ? 0 : size / 1024];
  const fields: readonly (readonly [string, number])[] = [
    ["Size", all],
    ["KernelPageSize", PAGE / 1024],
    ["MMUPageSize", PAGE / 1024],
    ["Rss", there],
    ["Pss", there],
    ["Shared_Clean", 0],
    ["Shared_Dirty", 0],
    ["Private_Clean", 0],
    ["Private_Dirty", there],
    ["Referenced", there],
    ["Anonymous", there],
    ["Swap", 0],
    ["SwapPss", 0],
    ["Locked", locked ? there : 0]
  ];
  return fields.map(([name, kb]) => `${`${name}:`.padEnd(16)}${String(kb).padStart(8)} kB\n`).join("");
}

/**
 * The lines of `/proc/<pid>/maps` for this process. `detailed` tells the size of each and what of it is
 * locked, as `/proc/<pid>/smaps` does.
 */
export function mapsOf(host: ElfHost, detailed: boolean): Uint8Array {
  const hex = (value: number, width: number): string => value.toString(16).padStart(width, "0");
  const locked = host.space.lockedWithin(0, 2 ** 32);
  const line = ({ start, end, prot, shared, name, file }: Mapped): string => {
    const access = [..."rwx"].map((letter, bit) => ((prot & (1 << bit)) === 0 ? "-" : letter)).join("");
    const range = `${hex(start, 8)}-${hex(end, 8)}`;
    if (file === undefined) {
      const plain = `${range} ${access}${shared ? "s" : "p"} 00000000 00:00 0`;
      return name === undefined ? plain : plain.padEnd(MAPS_NAME_COLUMN) + name;
    }
    const { offset, path } = file;
    const { dev, ino } = identity(host, path);
    // `dev_t` as `makedev` packs it.
    const [major, minor] = [Number((dev >> 8n) & 0xfffn), Number((dev & 0xffn) | ((dev >> 12n) & 0xfff00n))];
    const head = `${range} ${access}${shared ? "s" : "p"} ${hex(offset + start - file.start, 8)} ${hex(major, 2)}:${hex(minor, 2)} ${ino}`;
    return `${head} `.padEnd(MAPS_NAME_COLUMN) + new TextDecoder().decode(path);
  };
  const cuts = locked.flat();
  const lines = [...piecesOf(host, cuts), ...sharedPiecesOf(host)].map((piece) => {
    const { start, end, reserved } = piece;
    if (!detailed) return `${line(piece)}\n`;
    const holds = locked.some(([low, high]) => start >= low && end <= high);
    return `${line(piece)}\n${mapDetails(end - start, reserved, holds)}`;
  });
  return new TextEncoder().encode(lines.join(""));
}

/** Opens the process's own `/proc/<pid>/maps` or `smaps`: the kernel holds the file, and this runner says what is in it. */
export function openMaps(host: ElfHost, cloexec: boolean, detailed: boolean): number {
  const maps = mapsOf(host, detailed);
  return host.invoke(NR.nuriteo_maps, [input(maps), maps.length, cloexec ? 1 : 0, detailed ? 1 : 0]);
}

/** `struct futex_waitv`: the value, the address, the flags and a word that must be zero. */
const FUTEX_WAITV = { size: 24, most: 128, word: 2, sizes: 3, private: 128 };
/** How long a wait on several futexes sleeps between looks at them. */
const WAITV_SLICE_MS = 1;

/**
 * `futex_waitv`: waits until one of several futexes is woken and returns which. A worker can
 * sleep on one address only, so this sleeps on the entry of the first for a moment at a time
 * and looks at all of them.
 */
function futexWaitv(host: ElfHost): number {
  const [at, count, flags, timeout, clock] = [host.ptr(0), host.uint(1), host.uint(2), host.ptr(3), host.int(4)];
  if (flags !== 0 || at === 0 || count === 0 || count > FUTEX_WAITV.most) return -ERRNO.EINVAL;
  if (timeout !== 0 && clock !== CLOCK_REALTIME && clock !== CLOCK_MONOTONIC) return -ERRNO.EINVAL;
  const futexes: { addr: number; key: number; value: number; words: Int32Array; index: number }[] = [];
  for (let index = 0; index < count; index += 1) {
    const entry = host.fields(at + index * FUTEX_WAITV.size, FUTEX_WAITV.size);
    const [value, addr, how] = [entry.getBigUint64(0, true), entry.getBigUint64(8, true), entry.getUint32(16, true)];
    if (entry.getUint32(20, true) !== 0 || (how & ~FUTEX_WAITV.private) !== FUTEX_WAITV.word) return -ERRNO.EINVAL;
    const word = host.address(addr);
    if (word % 4 !== 0 || value >> 32n !== 0n) return -ERRNO.EINVAL;
    host.span(word, 4);
    const cell = host.cell(word) ?? fail(ERRNO.EFAULT);
    const key = futexKey(word, (how & FUTEX_WAITV.private) === 0);
    futexes.push({ addr: word, key, value: Number(value) | 0, ...cell });
  }
  const left = timeout === 0 ? Number.POSITIVE_INFINITY : millisUntil(host, timeout, clock);
  const waits: Wait[] = [];
  for (const { addr, key } of futexes) {
    const wait = enter(host, addr, key);
    if (wait !== undefined) waits.push(wait);
    else {
      for (const entered of waits) entered.waiters.leave(entered);
      return 0;
    }
  }
  if (futexes.some(({ words, index, value }) => Atomics.load(words, index) !== value)) {
    let woken = -ERRNO.EAGAIN;
    for (const [index, wait] of waits.entries()) if (wait.waiters.leave(wait)) woken = index;
    return woken;
  }
  return sleepOn(host, waits, left, count === 1 ? FUTEX_SLICE_MS : WAITV_SLICE_MS, () =>
    cutShort(NR.futex_waitv, RESTART.sys)
  );
}

/** The arguments of a program: one that is given none gets an empty name, as Linux has it since 5.18. */
function argumentsOf(host: ElfHost, at: number): Uint8Array[] {
  const found = strings(host, at);
  return found.length === 0 ? [new Uint8Array(0)] : found;
}

/** The strings a null-terminated array of pointers names. */
function strings(host: ElfHost, at: number): Uint8Array[] {
  const found: Uint8Array[] = [];
  if (at === 0) return found;
  for (let index = 0; index < MAX_STRINGS; index += 1) {
    const pointer = host.fields(at + index * 8, 8).getBigUint64(0, true);
    if (pointer === 0n) return found;
    if (pointer >> 32n !== 0n) return fail(ERRNO.EFAULT);
    found.push(argument(host, Number(pointer)));
  }
  return fail(ERRNO.E2BIG);
}

/** A string for a program, which may be longer than a path. */
function argument(host: ElfHost, at: number): Uint8Array {
  return host.cstring(at, MAX_ARG_STRLEN, ERRNO.E2BIG).slice(0, -1);
}

/**
 * The arguments and the environment of a program, at argument `index` of the call and the one
 * after it: together, with a pointer for each, a quarter of the stack at most.
 */
function vectors(host: ElfHost, index: number, path: Uint8Array): { argv: Uint8Array[]; envp: Uint8Array[] } {
  const [argv, envp] = [argumentsOf(host, host.ptr(index)), strings(host, host.ptr(index + 1))];
  const stack = Number(host.sys.prlimit64(0, RLIMIT_STACK, null).rlim_cur);
  const room = Math.max(Math.min(stack / 4, MAX_ARGS), MAX_ARG_STRLEN);
  const used = [path, ...argv, ...envp].reduce((sum, { byteLength }) => sum + byteLength + 1 + 8, -8);
  return used > room ? fail(ERRNO.E2BIG) : { argv, envp };
}

/** `execve`: on success the kernel replaces this runner, and the call never returns. */
function execve(host: ElfHost): number {
  const path = host.cstring(host.ptr(0)).slice(0, -1);
  const given = vectors(host, 1, path);
  syncAllShared(host);
  host.borrowed?.give();
  return host.sys.nuriteo_exec(AT.AT_FDCWD, path, given);
}

const AT_EMPTY_PATH = 0x1000;
const AT_SYMLINK_NOFOLLOW = 0x100;

/**
 * `execveat`: `execve` of a path under a directory, or with `AT_EMPTY_PATH` of the open file
 * itself (`fexecve`).
 */
function execveat(host: ElfHost): number {
  const [dirfd, flags] = [host.int(0), host.int(4)];
  if ((flags & ~(AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW)) !== 0) return -ERRNO.EINVAL;
  const named = host.cstring(host.ptr(1));
  const path = named.slice(0, -1);
  if (path.length === 0) {
    if ((flags & AT_EMPTY_PATH) === 0) return -ERRNO.ENOENT;
    host.descriptor(dirfd);
  } else if ((flags & AT_SYMLINK_NOFOLLOW) !== 0) {
    // A link is not followed to its program: reading it as a link must fail.
    try {
      host.take(NR.readlinkat, [dirfd, input(named), output(1), 1]);
      return -ERRNO.ELOOP;
    } catch (error) {
      if (!refused(error)) throw error;
    }
  }
  const given = vectors(host, 2, path);
  syncAllShared(host);
  host.borrowed?.give();
  return host.sys.nuriteo_exec(dirfd, path, given);
}

/** The flags of `preadv2` and `pwritev2`. Nothing waits for a device, so the syncing ones hold. */
const RWF = { HIPRI: 1, DSYNC: 2, SYNC: 4 } as const;

/**
 * `preadv2` and `pwritev2`: the call at an offset, or at the file's position when the offset is
 * -1. `RWF_NOWAIT` and `RWF_APPEND` are not supported.
 */
const vectored =
  (positioned: Call, sequential: Call): Call =>
  (host) => {
    if ((host.int(5) & ~(RWF.HIPRI | RWF.DSYNC | RWF.SYNC)) !== 0) return -ERRNO.EOPNOTSUPP;
    return host.long(3) === -1 ? sequential(host) : positioned(host);
  };

const MLOCK_ONFAULT = 1;
const MCL = { CURRENT: 1, FUTURE: 2, ONFAULT: 4 } as const;

/**
 * Asks the kernel, which has the limit and the capabilities, for `more` bytes to be locked
 * besides what is. Memory is never paged out, so to be locked is only to be counted.
 */
function askLocked(host: ElfHost, more: number): void {
  if (more > 0) host.invoke(NR.nuriteo_locked, [host.space.locked + more, 1]);
}

/** `mlock` and `mlock2` of a range. */
function mlock(host: ElfHost): number {
  const [addr, length] = [host.place(0), host.count(1)];
  const [from, to] = [pageDown(addr), pageUp(addr + length)];
  const had = host.space.lockedWithin(from, to - from).reduce((sum, [start, end]) => sum + end - start, 0);
  // Whether the program may lock anything is asked though it has all of these locked already.
  host.invoke(NR.nuriteo_locked, [host.space.locked + (length === 0 ? 0 : to - from - had), 1]);
  if (length === 0) return 0;
  if (!host.mapped(addr, length) || !host.space.lock(addr, length)) return -ERRNO.ENOMEM;
  // It is locked, but its pages cannot be had.
  const closed = ([, , kind]: readonly [number, number, number]): boolean => (kind & PROT.all) === 0;
  return !inWindow(addr) && host.space.kinds(from, to).some(closed) ? -ERRNO.ENOMEM : 0;
}

function mlock2(host: ElfHost): number {
  return (host.int(2) & ~MLOCK_ONFAULT) === 0 ? mlock(host) : -ERRNO.EINVAL;
}

function munlock(host: ElfHost): number {
  const [addr, length] = [host.place(0), host.count(1)];
  if (length === 0) return 0;
  host.space.unlock(addr, length);
  return host.mapped(addr, length) ? 0 : -ERRNO.ENOMEM;
}

/**
 * A call that maps `more` bytes: they are locked when the program asked for that, or for all
 * it maps. Over the limit on locked memory it fails with `EAGAIN` and maps nothing.
 */
function mapLocked(host: ElfHost, more: number, map: () => number | undefined): number {
  try {
    askLocked(host, more);
  } catch (error) {
    if (error instanceof SyscallError && error.errno === ERRNO.ENOMEM) return -ERRNO.EAGAIN;
    throw error;
  }
  return map() ?? -ERRNO.ENOMEM;
}

/** `call`, after which the kernel is told how much is locked if that changed. */
const counted =
  (call: Call): Call =>
  (host) => {
    const { space } = host;
    const [before, asks] = [space.locked, space.locksNew];
    try {
      return call(host);
    } finally {
      if (space.locked !== before || asks) host.invoke(NR.nuriteo_locked, [space.locked, 0]);
    }
  };

const MS = { ASYNC: 1, INVALIDATE: 2, SYNC: 4 } as const;

function msync(host: ElfHost): number {
  const [addr, length, flags] = [host.place(0), host.count(1), host.int(2)];
  const both = MS.ASYNC | MS.SYNC;
  if ((flags & ~(both | MS.INVALIDATE)) !== 0 || (flags & both) === both || host.uint(0) % PAGE !== 0)
    return -ERRNO.EINVAL;
  if (length === 0) return 0;
  if ((flags & MS.INVALIDATE) !== 0 && host.space.lockedWithin(addr, length).length > 0) return -ERRNO.EBUSY;
  syncShared(host, addr, length);
  if ((flags & MS.INVALIDATE) !== 0) refreshShared(host, addr, length);
  return host.mapped(addr, length) ? 0 : -ERRNO.ENOMEM;
}

/** The kinds of advice of `posix_fadvise`, which are all taken and change nothing. */
const FADVICES = 6;

function fadvise(host: ElfHost): number {
  const fd = host.int(0);
  if ((host.descriptor(fd) & O.O_PATH) !== 0) return -ERRNO.EBADF;
  if ((host.sys.fstat(fd).st_mode & S_IFMT) === S_IFIFO) return -ERRNO.ESPIPE;
  return host.long(2) < 0 || host.uint(3) >= FADVICES ? -ERRNO.EINVAL : 0;
}

/** `readahead`: a file is in memory already, so there is only the descriptor to look at. */
function readahead(host: ElfHost): number {
  const fd = host.int(0);
  const flags = host.descriptor(fd);
  if ((flags & O_ACCMODE) === O_WRONLY || (flags & O.O_PATH) !== 0) return -ERRNO.EBADF;
  const kind = host.sys.fstat(fd).st_mode & S_IFMT;
  return kind === S_IFREG || kind === S_IFBLK ? 0 : -ERRNO.EINVAL;
}

function mlockall(host: ElfHost): number {
  const flags = host.int(0);
  const invalid = flags === 0 || (flags & ~(MCL.CURRENT | MCL.FUTURE | MCL.ONFAULT)) !== 0 || flags === MCL.ONFAULT;
  if (invalid) return -ERRNO.EINVAL;
  // The room kept for the main stack is not all mapped on Linux, where the stack grows.
  const stackTop = host.space.breaks[4];
  const stack = stackTop - stackSize(host);
  const mapped = (flags & MCL.CURRENT) === 0 ? [] : host.space.mapped;
  const now = mapped
    .flatMap(([start, end]) => [[start, Math.min(end, stack)] as const, [Math.max(start, stackTop), end] as const])
    .filter(([start, end]) => start < end);
  const all = now.reduce((sum, [start, end]) => sum + end - start, 0);
  host.invoke(NR.nuriteo_locked, [Math.max(all, host.space.locked), 1]);
  for (const [start, end] of now) host.space.lock(start, end - start);
  host.space.locksNew = (flags & MCL.FUTURE) !== 0;
  return 0;
}

function munlockall(host: ElfHost): number {
  host.space.locksNew = false;
  host.space.unlock(0, WINDOW * 2);
  return 0;
}

/**
 * Which of the pages from `addr` to `end`, all of them mapped, are in memory. Only a page of no
 * file that holds nothing but zeros and is not locked is told as one that was never touched,
 * which is what it mostly is.
 */
export function presence(host: ElfHost, addr: number, end: number): (page: number) => "file" | "memory" | undefined {
  const files = inWindow(addr) ? [] : filesOf(host);
  const locked = host.space.lockedWithin(addr, end - addr);
  return (page) => {
    const file = inWindow(page)
      ? fileBehind(host, page) !== undefined
      : files.some(({ start, end: last }) => page >= start && page < last);
    if (file) return "file";
    if (locked.some(([from, to]) => page >= from && page < to)) return "memory";
    // What is only reserved may be past the memory there is.
    const held = inWindow(page) ? host.held(page, PAGE) : host.bytes.subarray(page, page + PAGE);
    return held.every((byte) => byte === 0) ? undefined : "memory";
  };
}

/** `mincore`: which pages of a mapped range are in memory. */
function mincore(host: ElfHost): number {
  const [addr, length] = [host.ptr(0), host.count(1)];
  if (addr % PAGE !== 0) return -ERRNO.EINVAL;
  if (length === 0) return 0;
  const vector = host.ptr(2);
  if (addr + length > host.machine.limit && !inWindow(addr)) return -ERRNO.ENOMEM;
  const pages = pageUp(length) / PAGE;
  if (!host.mapped(addr, length)) return -ERRNO.ENOMEM;
  const there = host.span(vector, pages, RIGHT.write);
  const at = presence(host, addr, addr + pages * PAGE);
  for (let index = 0; index < pages; index += 1) there[index] = at(addr + index * PAGE) === undefined ? 0 : 1;
  return 0;
}

/** An entry of `/proc/<pid>/pagemap`, its bits for a page that is there and one of a file or shared, and how many there are. */
const PAGEMAP_ENTRY = 8;
const PAGEMAP = { present: 1n << 63n, file: 1n << 61n, entries: 2 ** 38 / PAGE } as const;

/**
 * The `length` bytes at `from` of `/proc/<pid>/pagemap`. The number of the frame a page is in is
 * 0, as for who may not know it. What is not whole entries is refused.
 */
export function pagesOf(host: ElfHost, from: number, length: number): Uint8Array {
  if (from % PAGEMAP_ENTRY !== 0 || length % PAGEMAP_ENTRY !== 0) throw new SyscallError(NR.read, ERRNO.EINVAL);
  const first = from / PAGEMAP_ENTRY;
  const count = Math.max(0, Math.min(length / PAGEMAP_ENTRY, PAGEMAP.entries - first));
  const entries = new DataView(new ArrayBuffer(count * PAGEMAP_ENTRY));
  for (let index = 0; index < count; index += 1) {
    const page = (first + index) * PAGE;
    if (!host.mapped(page, PAGE)) continue;
    const held = presence(host, page, page + PAGE)(page);
    if (held === undefined) continue;
    const file = held === "file" || inWindow(page);
    entries.setBigUint64(index * PAGEMAP_ENTRY, PAGEMAP.present | (file ? PAGEMAP.file : 0n), true);
  }
  return new Uint8Array(entries.buffer);
}

/** The versions of the capability calls: the first has one 32-bit set of each kind, the others two. */
const CAP_VERSION = { V1: 0x19980330, V2: 0x20071026, V3: 0x20080522 } as const;
/** One `__user_cap_data_struct`: effective, permitted, inheritable. */
const CAP_DATA = 12;

/**
 * The 32-bit halves a version has, or none for a version there is not: the kernel then writes
 * the one it prefers into the header, which is how a program asks for it.
 */
function capHalves(host: ElfHost): number | undefined {
  const header = host.fields(host.ptr(0), 8);
  const version = header.getUint32(0, true);
  if (version === CAP_VERSION.V1) return 1;
  if (version === CAP_VERSION.V2 || version === CAP_VERSION.V3) return 2;
  host.fields(host.ptr(0), 4, RIGHT.write).setUint32(0, CAP_VERSION.V3, true);
  return undefined;
}

/** `capget`: the kernel's three 64-bit sets, laid out as the version's 32-bit halves. */
function capget(host: ElfHost): number {
  const halves = capHalves(host);
  const data = host.ptr(1);
  if (halves === undefined) return data === 0 ? 0 : -ERRNO.EINVAL;
  const pid = host.fields(host.ptr(0), 8).getInt32(4, true);
  if (pid < 0) return -ERRNO.EINVAL;
  if (data === 0) return 0;
  const out = host.fields(data, halves * CAP_DATA, RIGHT.write);
  const sets = host.process.raw.invoke(NR.capget, [pid, output(24)], (result) => result.outputs[0]);
  if (sets === undefined) return -ERRNO.EIO;
  const view = new DataView(sets.buffer, sets.byteOffset, sets.byteLength);
  for (let half = 0; half < halves; half += 1) {
    for (let set = 0; set < 3; set += 1) {
      out.setUint32(half * CAP_DATA + set * 4, view.getUint32(set * 8 + half * 4, true), true);
    }
  }
  return 0;
}

function capset(host: ElfHost): number {
  const halves = capHalves(host);
  if (halves === undefined) return -ERRNO.EINVAL;
  const pid = host.fields(host.ptr(0), 8).getInt32(4, true);
  const data = host.fields(host.ptr(1), halves * CAP_DATA);
  const set = (index: number): bigint => {
    let value = 0n;
    for (let half = 0; half < halves; half += 1) {
      value |= BigInt(data.getUint32(half * CAP_DATA + index * 4, true)) << BigInt(half * 32);
    }
    return value;
  };
  return host.invoke(NR.capset, [pid, set(0), set(1), set(2)]);
}

/** System V IPC: the commands, and the sizes of what they read and write. */
const IPC = {
  RMID: 0,
  SET: 1,
  STAT: 2,
  /** The mark of the 64-bit structures on a command, which are the only ones here. */
  IPC_64: 0x100,
  GETALL: 13,
  SETVAL: 16,
  SETALL: 17,
  MSQID: 120,
  SEMID: 88,
  SHMID: 112,
  /** `IPC_INFO`, and the commands of `msgctl`, `shmctl` and `semctl` that write what is in use or take an index. */
  INFO: 3,
  MSG_STAT: 11,
  MSG_INFO: 12,
  MSG_STAT_ANY: 13,
  SHM_STAT: 13,
  SHM_INFO: 14,
  SHM_STAT_ANY: 15,
  SEM_STAT: 18,
  SEM_INFO: 19,
  SEM_STAT_ANY: 20,
  /** `struct msginfo`, `struct seminfo`, `struct shminfo64` and `struct shm_info`. */
  MSGINFO: 32,
  SEMINFO: 40,
  SHMINFO: 72,
  SHM_INFO_SIZE: 48,
  SHM_RDONLY: 0o10000,
  SHM_RND: 0o20000,
  SHM_EXEC: 0o100000,
  SHM_REMAP: 0o40000,
  SEMBUF: 6,
  /** The most operations of one `semop`. */
  SEMOPM: 500,
  /** The longest text of a message (`MSGMAX`). */
  MSGMAX: 8192,
  /** The room for what `semctl` writes: the kernel's limit of semaphores in a set, two bytes each. */
  SEM_OUT: 512
} as const;

/** `msgsnd`: Linux's message is a `long` type followed by the text; the kernel takes them apart. */
function msgsnd(host: ElfHost): number {
  const [message, length] = [host.ptr(1), host.count(2)];
  if (length > IPC.MSGMAX) return -ERRNO.EINVAL;
  const kind = host.fields(message, 8).getBigInt64(0, true);
  return host.invoke(NR.msgsnd, [host.int(0), kind, input(host.span(message + 8, length)), length, host.int(3)]);
}

function msgrcv(host: ElfHost): number {
  const message = host.ptr(1);
  if (host.long(2) < 0) return -ERRNO.EINVAL;
  // No message is longer than `MSGMAX`, whatever room the program says it has.
  const asked = Math.min(host.count(2), IPC.MSGMAX);
  host.span(message, 8, RIGHT.write);
  const room = host.reach(message + 8, asked, RIGHT.write);
  if (room === 0 && asked > 0) return -ERRNO.EFAULT;
  return host.invoke(
    NR.msgrcv,
    [host.int(0), output(room), room, host.wide(3), host.int(4), output(8)],
    [
      { addr: message + 8, length: room, written: "ret", unit: 1 },
      { addr: message, length: 8, written: "all", unit: 1 }
    ]
  );
}

/**
 * `msgctl` and `shmctl`: `IPC_SET` reads the structure of `size` bytes at the third argument and
 * `IPC_STAT` writes it. `written` has the other commands that write, with how many bytes: the
 * `*_STAT` ones that take an index, and the `*_INFO` ones with a structure of their own.
 */
function control(host: ElfHost, nr: number, size: number, written: ReadonlyMap<number, number>): number {
  const [command, buffer] = [host.int(1) & ~IPC.IPC_64, host.ptr(2)];
  const set = command === IPC.SET ? host.span(buffer, size) : new Uint8Array(0);
  const length = command === IPC.STAT ? size : (written.get(command) ?? 0);
  const outs: Out[] = length > 0 ? [{ addr: buffer, length, written: "all", unit: 1 }] : [];
  if (length > 0) host.span(buffer, length, RIGHT.write);
  return host.invoke(nr, [host.int(0), command, input(set), set.byteLength, output(size)], outs);
}

/** Where in the process's own memory `shmat` puts a segment of `length` bytes, or the error. */
function attachAt(host: ElfHost, addr: number, remaps: boolean, length: number): number {
  if (addr === 0) return host.space.map(length) ?? -ERRNO.ENOMEM;
  if (!remaps && !host.space.free(addr, addr + length)) return -ERRNO.EINVAL;
  if (isSealed(host, addr, length)) return -ERRNO.EPERM;
  letGo(host, addr, length);
  return host.space.mapAt(addr, length) ? addr : -ERRNO.ENOMEM;
}

/**
 * `shmat`: the kernel counts the attachment and gives a descriptor of the segment's file,
 * which is mapped here as a shared mapping of a file is (elf/shared.ts).
 */
function shmat(host: ElfHost): number {
  const [id, asked, flags] = [host.int(0), host.place(1), host.int(2)];
  const hint = (flags & IPC.SHM_RND) === 0 ? asked : pageDown(asked);
  const remaps = (flags & IPC.SHM_REMAP) !== 0;
  if (hint % PAGE !== 0 || (hint === 0 && (asked !== 0 || remaps))) return -ERRNO.EINVAL;
  const fd = host.invoke(NR.shmat, [id, flags & IPC.SHM_RDONLY]);
  if (fd < 0) return fd;
  let result = -ERRNO.ENOMEM;
  try {
    // What this process changed in its other attachments is in the file before it is read.
    syncAllShared(host);
    const length = pageUp(host.sys.fstat(fd).st_size);
    const writable = (flags & IPC.SHM_RDONLY) === 0;
    const prot = PROT.read | (writable ? PROT.write : 0) | ((flags & IPC.SHM_EXEC) === 0 ? 0 : PROT.exec);
    const fill = (addr: number): void => void loadMapped(host, addr, length);
    const kind = { segment: id, writable };
    const inside = inWindow(hint);
    if (inside) {
      if (!remaps && !host.window.vacant(hint, length)) return (result = -ERRNO.EINVAL);
      if (isSealed(host, hint, length)) return (result = -ERRNO.EPERM);
      releaseWindow(host, hint, length);
    }
    // In the window every process attached finds the same pages, and so at one address.
    const far = hint === 0 || inside ? mapFar(host, fd, 0, length, fill, { ...kind, at: hint }) : undefined;
    if (typeof far === "number") return (result = far);
    if (far !== undefined) {
      host.window.protect(far.addr, length, prot);
      return (result = far.addr);
    }
    if (inside) return (result = -ERRNO.EINVAL);
    const at = attachAt(host, hint, remaps, length);
    if (at < 0) return (result = at);
    const there = mapShared(host, fd, 0, at, length, fill, kind);
    if (there < 0) host.space.unmap(at, length);
    else {
      host.space.noteFilesLost();
      host.space.protect(at, length, prot);
    }
    result = there < 0 ? there : at;
  } finally {
    host.invoke(NR.close, [fd]);
    if (result < 0) host.invoke(NR.shmdt, [id]);
  }
  return result;
}

/** `shmdt`: what the program changed is written back, and the kernel is told by the segment's id. */
function shmdt(host: ElfHost): number {
  const addr = host.ptr(0);
  const attached = segmentAt(host, addr);
  if (attached === undefined) return -ERRNO.EINVAL;
  // Linux does not say that it left what is sealed.
  if (isSealed(host, addr, attached.length)) return 0;
  letGo(host, addr, attached.length);
  return host.invoke(NR.shmdt, [attached.id]);
}

/**
 * `semctl`: the fourth argument is a value for `SETVAL` and a pointer for the commands that
 * read or write memory. `GETALL` and `SETALL` move one `unsigned short` for each semaphore
 * of the set, which `IPC_STAT` tells.
 */
function semctl(host: ElfHost): number {
  const [id, number, command] = [host.int(0), host.int(1), host.int(2) & ~IPC.IPC_64];
  const call = (set: Uint8Array, outs: readonly Out[]): number =>
    host.invoke(NR.semctl, [id, number, command, input(set), set.byteLength, output(IPC.SEM_OUT)], outs);
  const none = new Uint8Array(0);
  if (command === IPC.SETVAL) {
    const value = new Uint8Array(4);
    new DataView(value.buffer).setInt32(0, host.int(3), true);
    return call(value, []);
  }
  const stats = command === IPC.STAT || command === IPC.SEM_STAT || command === IPC.SEM_STAT_ANY;
  const infos = command === IPC.INFO || command === IPC.SEM_INFO;
  if (!stats && !infos && command !== IPC.SET && command !== IPC.GETALL && command !== IPC.SETALL) {
    return call(none, []);
  }
  const buffer = host.ptr(3);
  if (infos) {
    host.span(buffer, IPC.SEMINFO, RIGHT.write);
    return call(none, [{ addr: buffer, length: IPC.SEMINFO, written: "all", unit: 1 }]);
  }
  if (command === IPC.SET) return call(host.span(buffer, IPC.SEMID), []);
  if (stats) {
    host.span(buffer, IPC.SEMID, RIGHT.write);
    return call(none, [{ addr: buffer, length: IPC.SEMID, written: "all", unit: 1 }]);
  }
  const { out } = host.sys.semctl(id, 0, IPC.STAT, none);
  const bytes = Number(new DataView(out.buffer, out.byteOffset).getBigUint64(64, true)) * 2;
  host.span(buffer, bytes, command === IPC.SETALL ? RIGHT.read : RIGHT.write);
  if (command === IPC.SETALL) return call(host.span(buffer, bytes), []);
  return call(none, [{ addr: buffer, length: bytes, written: "all", unit: 1 }]);
}

/** `semop` and `semtimedop`: the operations are `sembuf` records of six bytes. */
function semop(host: ElfHost, timed: boolean): number {
  const count = host.count(2);
  if (count === 0) return -ERRNO.EINVAL;
  if (count > IPC.SEMOPM) return -ERRNO.E2BIG;
  const operations = host.span(host.ptr(1), count * IPC.SEMBUF);
  const args: FrameArg[] = [host.int(0), input(operations), operations.byteLength];
  if (!timed) return host.invoke(NR.semop, args);
  const timeout = host.ptr(3);
  return host.invoke(NR.semtimedop, [...args, timeout === 0 ? 0 : timespecAt(host, timeout)]);
}

const nothing: Call = () => 0;

/** Calls of riscv64 Linux alone, which the kernel's table does not number. */
const RISCV = { hwprobe: 258, flush_icache: 259 } as const;

/** `struct riscv_hwprobe`: a key and its value, 8 bytes each. */
const HWPROBE_PAIR = 16;
/**
 * The extensions crates/rv64-emu has, by the bits Linux 6.18 gives them: with F and D, C and V,
 * all of them that Linux has a bit for. Of what it has none for Zicbop, Zicsr and Zifencei are
 * there too. Not among them, as the emulator has no more than a part: Zicntr, whose `time` would
 * have to be the time, and Zkt, which promises instructions as long whatever their operands.
 * `RISCV64_ISA` in crates/system-core/src/identity.rs says the same in `/proc/cpuinfo`.
 */
const HWPROBE_EXTENSIONS = {
  fd: 0,
  c: 1,
  v: 2,
  zba: 3,
  zbb: 4,
  zbs: 5,
  zicboz: 6,
  zbc: 7,
  zbkb: 8,
  zbkc: 9,
  zvbb: 17,
  zvbc: 18,
  zvkb: 19,
  zfh: 27,
  zfhmin: 28,
  zihintntl: 29,
  zvfh: 30,
  zvfhmin: 31,
  zfa: 32,
  zicond: 35,
  zihintpause: 36,
  zve32x: 37,
  zve32f: 38,
  zve64x: 39,
  zve64f: 40,
  zve64d: 41,
  zimop: 42,
  zca: 43,
  zcb: 44,
  zcd: 45,
  zcmop: 47,
  zawrs: 48,
  zicbom: 55,
  zaamo: 56,
  zalrsc: 57
} as const;
/** Bytes of a cache block, `BLOCK` of crates/rv64-emu. */
const CACHE_BLOCK = 64n;

/**
 * What `riscv_hwprobe` says of the processor the emulator is. A program that asks for a key
 * that is not here, or that Linux got later, is told so, with -1 in its place.
 */
const HWPROBE: ReadonlyMap<bigint, bigint> = new Map([
  // mvendorid, marchid, mimpid: no vendor's.
  [0n, 0n],
  [1n, 0n],
  [2n, 0n],
  // The base behavior: IMA.
  [3n, 1n],
  [4n, Object.values(HWPROBE_EXTENSIONS).reduce((bits, bit) => bits | (1n << BigInt(bit)), 0n)],
  // An access across a boundary is as fast as any other, by the old key and the new.
  [5n, 3n],
  [9n, 3n],
  // So is one of a vector.
  [10n, 3n],
  // The block `cbo.zero` zeroes, and the one the others clean and flush.
  [6n, CACHE_BLOCK],
  [12n, CACHE_BLOCK]
]);

function hwprobe(host: ElfHost): number {
  const [pairs, count, setSize, cpus, flags] = [host.ptr(0), host.count(1), host.count(2), host.ptr(3), host.uint(4)];
  // Which processors have the values a program names is a question for a machine with kinds of them.
  if (flags !== 0) return -ERRNO.EINVAL;
  if (setSize !== 0 && cpus === 0) return -ERRNO.EINVAL;
  if (count === 0) return 0;
  const fields = host.fields(pairs, count * HWPROBE_PAIR, RIGHT.write);
  for (let index = 0; index < count; index += 1) {
    const value = HWPROBE.get(fields.getBigInt64(index * HWPROBE_PAIR, true));
    if (value === undefined) fields.setBigInt64(index * HWPROBE_PAIR, -1n, true);
    fields.setBigUint64(index * HWPROBE_PAIR + 8, value ?? 0n, true);
  }
  return 0;
}

/**
 * `riscv_flush_icache`: the program wrote code in the range and is about to run it, so what was
 * translated from those pages is stale. The interpreter reads each instruction from the memory.
 */
function flushIcache(host: ElfHost): number {
  const [start, end, flags] = [host.near(0), host.near(1), host.uint(2)];
  if ((flags & ~1) !== 0) return -ERRNO.EINVAL;
  if (start >= end) host.space.invalidateCode();
  else if (!host.space.changing(start, end)) return 0;
  // No thread runs what was there once this returns, unless the flush is for this one alone.
  if ((flags & 1) === 0) host.space.outrunTranslated();
  return 0;
}

/** `struct sched_attr` as Linux first had it: what `sched_getattr` writes whatever more is asked. */
const SCHED_ATTR = { size: 48, known: 56, policy: 4, flags: 8, nice: 16, priority: 20, deadline: 24 } as const;
/** The bit of `sched_getscheduler`'s answer and the flag of `struct sched_attr` that say the same. */
const SCHED_RESET_ON_FORK = 0x4000_0000;
const SCHED_FLAG_RESET_ON_FORK = 1n;
const SCHED_DEADLINE = 6;
/** The runtime, the deadline and the period. */
const DEADLINE_TIMES = 24;
const PRIO_PROCESS = 0;
/** The policies with a priority of their own, `SCHED_FIFO` and `SCHED_RR`; the others have a nice value. */
const REAL_TIME = new Set([1, 2]);

/** `sched_getattr`, from what the kernel keeps for `sched_getscheduler`, `sched_getparam` and `getpriority`. */
function schedGetattr(host: ElfHost): number {
  const [pid, at, size, flags] = [host.int(0), host.ptr(1), host.uint(2), host.uint(3)];
  if (at === 0 || size < SCHED_ATTR.size || size > PAGE || flags !== 0) return -ERRNO.EINVAL;
  const kept = host.invoke(NR.sched_getscheduler, [pid]);
  const policy = kept & ~SCHED_RESET_ON_FORK;
  const param = host.process.raw.invoke(NR.sched_getparam, [pid, output(4)], (result) => result.outputs[0]);
  const priority = param === undefined ? 0 : new DataView(param.buffer, param.byteOffset, 4).getInt32(0, true);
  const times = host.process.raw.invoke(NR.nuriteo_get_deadline, [pid, output(DEADLINE_TIMES)], (result) =>
    result.outputs[0]?.slice()
  );
  // The call returns 20 less the nice value, so that no nice value reads as an error.
  const nice = 20 - host.invoke(NR.getpriority, [PRIO_PROCESS, pid]);
  const fields = host.fields(at, SCHED_ATTR.size, RIGHT.write);
  new Uint8Array(fields.buffer, fields.byteOffset, SCHED_ATTR.size).fill(0);
  fields.setUint32(0, SCHED_ATTR.size, true);
  fields.setUint32(SCHED_ATTR.policy, policy, true);
  if (kept !== policy) fields.setBigUint64(SCHED_ATTR.flags, SCHED_FLAG_RESET_ON_FORK, true);
  const hasNice = !REAL_TIME.has(policy) && policy !== SCHED_DEADLINE;
  fields.setInt32(SCHED_ATTR.nice, hasNice ? nice : 0, true);
  fields.setUint32(SCHED_ATTR.priority, priority, true);
  if (times !== undefined) new Uint8Array(fields.buffer, fields.byteOffset + SCHED_ATTR.deadline).set(times);
  return 0;
}

/** `XATTR_CREATE` and `XATTR_REPLACE`. */
const XATTR_FLAGS = 3;
/** `XATTR_SIZE_MAX`. */
const XATTR_MOST = 1 << 16;
const pathAt = (host: ElfHost, index: number): ReturnType<typeof input> => input(host.cstring(host.ptr(index)));

/** The calls that set an extended attribute look at the flags before anything else. */
function setXattr(call: Call): Call {
  return (host) => ((host.int(4) & ~XATTR_FLAGS) === 0 ? call(host) : -ERRNO.EINVAL);
}

/**
 * The calls that tell of extended attributes, whose last arguments are where to and the room
 * there. What is told is written at the end: where nothing is, any address does.
 */
function xattrOut(nr: number, named: (host: ElfHost) => (number | ReturnType<typeof input>)[]): Call {
  return (host) => {
    const args = named(host);
    const [at, room] = [host.ptr(args.length), Math.min(host.count(args.length + 1), XATTR_MOST)];
    return host.invoke(nr, [...args, output(room), room], [{ addr: at, length: room, written: "ret", unit: 1 }]);
  };
}

/** `sched_setattr`: the policy and its priority, and for a policy without one the nice value. */
function schedSetattr(host: ElfHost): number {
  const [pid, at, flags] = [host.int(0), host.ptr(1), host.uint(2)];
  if (at === 0 || flags !== 0) return -ERRNO.EINVAL;
  const size = host.fields(at, 4).getUint32(0, true);
  // A size of 0 is the first layout; one smaller than it is no layout.
  const known = SCHED_ATTR.known;
  const more = size > known && size <= PAGE && host.span(at + known, size - known).some((byte) => byte !== 0);
  if ((size !== 0 && size < SCHED_ATTR.size) || size > PAGE || more) {
    // What there is a place for the program is told.
    host.tell(at, known);
    return -ERRNO.E2BIG;
  }
  const fields = host.fields(at, SCHED_ATTR.size);
  const policy = fields.getUint32(SCHED_ATTR.policy, true);
  const wants = fields.getBigUint64(SCHED_ATTR.flags, true);
  // The others are of the time a `SCHED_DEADLINE` thread leaves or goes past, which nobody keeps here.
  if ((wants & ~SCHED_FLAG_RESET_ON_FORK) !== 0n) return -ERRNO.EINVAL;
  const reset = wants !== 0n;
  const priority = fields.getUint32(SCHED_ATTR.priority, true);
  if (policy === SCHED_DEADLINE) {
    if (priority !== 0) return -ERRNO.EINVAL;
    const time = (index: number) => fields.getBigInt64(SCHED_ATTR.deadline + 8 * index, true);
    return host.invoke(NR.nuriteo_set_deadline, [pid, time(0), time(1), time(2), reset ? 1 : 0]);
  }
  if ((policy & SCHED_RESET_ON_FORK) !== 0) return -ERRNO.EINVAL;
  host.invoke(NR.sched_setscheduler, [pid, reset ? policy | SCHED_RESET_ON_FORK : policy, priority]);
  if (!REAL_TIME.has(policy)) host.invoke(NR.setpriority, [PRIO_PROCESS, pid, fields.getInt32(SCHED_ATTR.nice, true)]);
  return 0;
}

/** The Linux names of the calls by number, for the report of a call the kernel lacks. */
const CALL_NAMES: ReadonlyMap<number, string> = new Map(Object.entries(NR).map(([name, nr]) => [nr, name]));

/** The calls by number. One the table lacks is `ENOSYS`, as it is for a call the kernel lacks. */
export const CALLS: ReadonlyMap<number, Call> = new Map<number, Call>([
  [NR.getcwd, getcwd],
  [NR.eventfd2, pass(NR.eventfd2, "u", "i")],
  [NR.timerfd_create, pass(NR.timerfd_create, "i", "i")],
  [NR.timerfd_settime, pass(NR.timerfd_settime, "i", "i", { in: 32 }, { out: 32, nullable: true })],
  [
    NR.timerfd_gettime,
    (host) => {
      // What is wrong with the descriptor is told before what is wrong with the memory.
      const time = host.process.raw.invoke(
        NR.timerfd_gettime,
        [host.int(0), output(TIMER_SPEC)],
        ({ outputs: [bytes] }) => bytes?.slice() ?? new Uint8Array(TIMER_SPEC)
      );
      host.put(host.ptr(1), time);
      return 0;
    }
  ],
  [
    NR.memfd_create,
    (host) => {
      const name = host.cstring(host.ptr(0));
      // `memfd:` goes before it, and with that it is still a file's name.
      if (name.length > MEMFD_NAME) return -ERRNO.EINVAL;
      return host.invoke(NR.memfd_create, [input(name), host.uint(1)]);
    }
  ],
  [NR.signalfd4, pass(NR.signalfd4, "i", { in: SIGSET_SIZE }, "u", "i")],
  [NR.pidfd_open, pass(NR.pidfd_open, "i", "u")],
  [NR.pidfd_getfd, pass(NR.pidfd_getfd, "i", "i", "u")],
  [NR.pidfd_send_signal, pass(NR.pidfd_send_signal, "i", "i", { in: SIGINFO_SIZE, nullable: true }, "u")],
  [NR.rt_sigqueueinfo, pass(NR.rt_sigqueueinfo, "i", "i", { in: SIGINFO_SIZE })],
  [NR.rt_tgsigqueueinfo, pass(NR.rt_tgsigqueueinfo, "i", "i", "i", { in: SIGINFO_SIZE })],
  [NR.epoll_create1, pass(NR.epoll_create1, "i")],
  [NR.epoll_ctl, pass(NR.epoll_ctl, "i", "i", "i", { in: 16, nullable: true })],
  [
    NR.epoll_pwait,
    looked(pass(NR.epoll_pwait, "i", { out: { arg: 2, unit: 16 }, written: "ret" }, "i", "i", SIGMASK, "u"))
  ],
  [
    NR.epoll_pwait2,
    looked(pass(NR.epoll_pwait2, "i", { out: { arg: 2, unit: 16 }, written: "ret" }, "i", TIMESPEC, SIGMASK, "u"))
  ],
  [NR.dup, pass(NR.dup, "i")],
  [NR.dup3, pass(NR.dup3, "i", "i", "i")],
  [NR.fcntl, fcntl],
  [NR.inotify_init1, pass(NR.inotify_init1, "i")],
  [NR.inotify_add_watch, pass(NR.inotify_add_watch, "i", "path", "u")],
  [NR.inotify_rm_watch, pass(NR.inotify_rm_watch, "i", "i")],
  [NR.ioctl, ioctl],
  [NR.mkdirat, pass(NR.mkdirat, "i", "path", "u")],
  [NR.mknodat, pass(NR.mknodat, "i", "path", "u", "u")],
  [NR.unlinkat, pass(NR.unlinkat, "i", "path", "i")],
  [NR.symlinkat, pass(NR.symlinkat, "path", "i", "path")],
  [NR.linkat, pass(NR.linkat, "i", "path", "i", "path", "i")],
  [NR.statfs, pass(NR.statfs, "path", { out: 120 })],
  [NR.fstatfs, pass(NR.fstatfs, "i", { out: 120 })],
  [NR.truncate, pass(NR.truncate, "path", "l")],
  [NR.ftruncate, pass(NR.ftruncate, "i", "l")],
  [NR.fallocate, pass(NR.fallocate, "i", "i", "l", "l")],
  [NR.flock, pass(NR.flock, "i", "i")],
  [NR.sendfile, coherent(sendfile, 1)],
  [NR.copy_file_range, coherent(coherent(copyFileRange, 2), 0)],
  [NR.splice, coherent(splice, 0)],
  [NR.io_setup, ioSetup],
  [NR.io_destroy, ioDestroy],
  [NR.io_submit, ioSubmit],
  [NR.io_getevents, ioGetevents],
  [NR.io_cancel, ioCancel],
  [IO_PGETEVENTS, ioPgetevents],
  [NR.io_uring_setup, ioUringSetup],
  [NR.io_uring_enter, ioUringEnter],
  [NR.io_uring_register, ioUringRegister],
  [NR.tee, pass(NR.tee, "i", "i", "l", "u")],
  [NR.vmsplice, vmsplice],
  [NR.sync_file_range, pass(NR.sync_file_range, "i", "l", "l", "u")],
  [NR.faccessat, pass(NR.faccessat, "i", "path", "i")],
  [NR.faccessat2, pass(NR.faccessat2, "i", "path", "i", "i")],
  [NR.chdir, pass(NR.chdir, "path")],
  [NR.chroot, pass(NR.chroot, "path")],
  [NR.pivot_root, pass(NR.pivot_root, "path", "path")],
  [NR.mount, pass(NR.mount, "path?", "path", "path?", "l", "path?")],
  [NR.umount2, pass(NR.umount2, "path", "i")],
  [NR.open_tree, pass(NR.open_tree, "i", "path", "u")],
  [NR.open_tree_attr, openTreeAttr],
  [NR.move_mount, pass(NR.move_mount, "i", "path", "i", "path", "u")],
  [NR.fsopen, pass(NR.fsopen, "path", "u")],
  [NR.bpf, bpf],
  [NR.fsconfig, fsconfig],
  [NR.fsmount, pass(NR.fsmount, "i", "u", "u")],
  [NR.fspick, pass(NR.fspick, "i", "path", "u")],
  [NR.mount_setattr, mountSetattr],
  [NR.statmount, statmount],
  [NR.listmount, listmount],
  [NR.fchdir, pass(NR.fchdir, "i")],
  [NR.fchmod, pass(NR.fchmod, "i", "u")],
  [NR.fchmodat, pass(NR.fchmodat, "i", "path", "u")],
  [NR.fchmodat2, pass(NR.fchmodat2, "i", "path", "u", "i")],
  [NR.file_getattr, fileAttr(NR.file_getattr)],
  [NR.file_setattr, fileAttr(NR.file_setattr)],
  [NR.cachestat, cachestat],
  [NR.kcmp, pass(NR.kcmp, "i", "i", "i", "i", "i")],
  [NR.vhangup, pass(NR.vhangup)],
  [NR.fchownat, pass(NR.fchownat, "i", "path", "u", "u", "i")],
  [NR.fchown, pass(NR.fchown, "i", "u", "u")],
  [
    NR.openat,
    (host) => {
      const flags = openFlagsIn(host.int(2));
      if ((flags & (O_CREAT | O.O_DIRECTORY | O.O_PATH)) === (O_CREAT | O.O_DIRECTORY)) return -ERRNO.EINVAL;
      const path = input(host.cstring(host.ptr(1)));
      return host.invoke(NR.openat, [host.int(0), path, flags, host.uint(3)]);
    }
  ],
  [NR.close, pass(NR.close, "i")],
  [NR.close_range, pass(NR.close_range, "u", "u", "u")],
  [NR.openat2, openat2],
  [
    NR.mq_open,
    (host) =>
      host.invoke(NR.mq_open, [
        input(host.cstring(host.ptr(0))),
        openFlagsIn(host.int(1)),
        host.uint(2),
        ...optional(host, 3, MQ_ATTR)
      ])
  ],
  [NR.mq_unlink, pass(NR.mq_unlink, "path")],
  [NR.mq_timedsend, pass(NR.mq_timedsend, "i", data(2), "u", "u", { in: 16, nullable: true })],
  [
    NR.mq_timedreceive,
    pass(NR.mq_timedreceive, "i", buffer(2), "u", { out: 4, nullable: true }, { in: 16, nullable: true })
  ],
  [NR.mq_notify, mqNotify],
  [NR.mq_getsetattr, mqGetsetattr],
  [NR.clone3, clone3],
  [NR.futex_waitv, futexWaitv],
  [
    NR.pipe2,
    (host) => {
      const at = host.ptr(0);
      host.span(at, 8, RIGHT.write);
      const out = { addr: at, length: 8, written: "all" as const, unit: 1 };
      return host.invoke(NR.pipe2, [output(8), openFlagsIn(host.int(1))], [out]);
    }
  ],
  [NR.getdents64, pass(NR.getdents64, "i", buffer(2), "u")],
  [NR.lseek, pass(NR.lseek, "i", "l", "i")],
  [NR.read, coherent(readAll(NR.read, false), 0, undefined, 2)],
  [NR.write, coherent(writeAll(NR.write, false), 0, undefined, 2)],
  [NR.readv, coherent(readv)],
  [NR.writev, coherent(writev)],
  [NR.pread64, coherent(readAll(NR.pread64, true), 0, 3, 2)],
  [NR.pwrite64, coherent(writeAll(NR.pwrite64, true), 0, 3, 2)],
  [NR.preadv, coherent(pass(NR.preadv, "i", { iov: "out", count: 2 }, "i", "l"), 0, 3)],
  [NR.pwritev, coherent(pass(NR.pwritev, "i", { iov: "in", count: 2 }, "i", "l"), 0, 3)],
  [NR.preadv2, vectored(pass(NR.preadv, "i", { iov: "out", count: 2 }, "i", "l"), readv)],
  [NR.pwritev2, vectored(pass(NR.pwritev, "i", { iov: "in", count: 2 }, "i", "l"), writev)],
  [NR.pselect6, looked(pselect)],
  [NR.ppoll, looked(ppoll)],
  [NR.readlinkat, pass(NR.readlinkat, "i", "path", buffer(3), "u")],
  [NR.newfstatat, pass(NR.newfstatat, "i", "path", { out: 128 }, "i")],
  [NR.fstat, pass(NR.fstat, "i", { out: 128 })],
  [NR.statx, pass(NR.statx, "i", "path?", "i", "u", { out: 256 })],
  [NR.sync, pass(NR.sync)],
  [NR.fsync, pass(NR.fsync, "i")],
  [NR.fdatasync, pass(NR.fdatasync, "i")],
  [NR.syncfs, pass(NR.syncfs, "i")],
  [NR.utimensat, pass(NR.utimensat, "i", "path?", { in: 32, nullable: true }, "i")],
  [NR.exit, (host) => host.exit(host.int(0))],
  [
    NR.exit_group,
    (host) => {
      if (host.space.report) host.sys.write(2, new TextEncoder().encode(`translator: ${host.space.merges} merges\n`));
      syncAllShared(host);
      host.borrowed?.give();
      return host.process.exitGroup(host.int(0));
    }
  ],
  [NR.waitid, pass(NR.waitid, "i", "i", { out: 128, nullable: true }, "i", { out: RUSAGE_SIZE, nullable: true })],
  [
    NR.wait4,
    pass(NR.wait4, "i", { out: 4, written: "pos", nullable: true }, "i", {
      out: RUSAGE_SIZE,
      written: "pos",
      nullable: true
    })
  ],
  [
    NR.set_tid_address,
    (host) => {
      host.clearTid = host.ptr(0);
      return host.invoke(NR.gettid, []);
    }
  ],
  [
    NR.set_robust_list,
    (host) => {
      const head = host.ptr(0);
      host.invoke(NR.set_robust_list, [head, host.long(1)]);
      host.robustList = head;
      return 0;
    }
  ],
  [
    NR.get_robust_list,
    (host) => {
      // Whether the thread is there and may be looked into is told before what is wrong with the memory.
      const head = host.filled(NR.get_robust_list, [host.int(0), output(8), output(8)]);
      host.fields(host.ptr(2), 8, RIGHT.write).setBigUint64(0, BigInt(ROBUST_HEAD), true);
      host.put(host.ptr(1), head);
      return 0;
    }
  ],
  [NR.futex, futex],
  [NR.msgget, pass(NR.msgget, "i", "i")],
  [NR.msgsnd, msgsnd],
  [NR.msgrcv, msgrcv],
  [
    NR.msgctl,
    (host) =>
      control(
        host,
        NR.msgctl,
        IPC.MSQID,
        new Map([
          [IPC.INFO, IPC.MSGINFO],
          [IPC.MSG_INFO, IPC.MSGINFO],
          [IPC.MSG_STAT, IPC.MSQID],
          [IPC.MSG_STAT_ANY, IPC.MSQID]
        ])
      )
  ],
  [NR.shmget, pass(NR.shmget, "i", "l", "i")],
  [NR.shmat, shmat],
  [NR.shmdt, shmdt],
  [
    NR.shmctl,
    (host) =>
      control(
        host,
        NR.shmctl,
        IPC.SHMID,
        new Map([
          [IPC.INFO, IPC.SHMINFO],
          [IPC.SHM_INFO, IPC.SHM_INFO_SIZE],
          [IPC.SHM_STAT, IPC.SHMID],
          [IPC.SHM_STAT_ANY, IPC.SHMID]
        ])
      )
  ],
  [NR.semget, pass(NR.semget, "i", "i", "i")],
  [NR.semctl, semctl],
  [NR.semop, (host) => semop(host, false)],
  [NR.semtimedop, (host) => semop(host, true)],
  [NR.nanosleep, (host) => sleep(host, host.ptr(0), host.ptr(1), (time) => host.invoke(NR.nanosleep, [time, 0]))],
  [NR.clock_gettime, clockGettime],
  [NR.clock_getres, pass(NR.clock_getres, "i", { out: 16, nullable: true })],
  [
    NR.clock_nanosleep,
    (host) => {
      const [clock, flags] = [host.int(0), host.int(1)];
      // What is wrong with the clock is told before what is wrong with the time.
      if (!host.allows(host.ptr(2), 16, RIGHT.read)) {
        const now = input(new Uint8Array(16));
        host.invoke(NR.clock_nanosleep, [clock, 0, now, 0]);
      }
      // A sleep until a point in time has nothing left of it to tell.
      const rest = (flags & TIMER_ABSTIME) === 0 ? host.ptr(3) : 0;
      return sleep(host, host.ptr(2), rest, (time) => host.invoke(NR.clock_nanosleep, [clock, flags, time, 0]));
    }
  ],
  [NR.sched_getaffinity, pass(NR.sched_getaffinity, "i", "u", buffer(1))],
  [NR.sched_yield, nothing],
  [NR.getpriority, pass(NR.getpriority, "i", "i")],
  [NR.ioprio_get, pass(NR.ioprio_get, "i", "i")],
  [NR.ioprio_set, pass(NR.ioprio_set, "i", "i", "i")],
  [NR.setxattr, setXattr(pass(NR.setxattr, "path", "path", data(3), "u", "i"))],
  [NR.lsetxattr, setXattr(pass(NR.lsetxattr, "path", "path", data(3), "u", "i"))],
  [NR.fsetxattr, setXattr(pass(NR.fsetxattr, "i", "path", data(3), "u", "i"))],
  [NR.getxattr, xattrOut(NR.getxattr, (host) => [pathAt(host, 0), pathAt(host, 1)])],
  [NR.lgetxattr, xattrOut(NR.lgetxattr, (host) => [pathAt(host, 0), pathAt(host, 1)])],
  [NR.fgetxattr, xattrOut(NR.fgetxattr, (host) => [host.int(0), pathAt(host, 1)])],
  [NR.listxattr, xattrOut(NR.listxattr, (host) => [pathAt(host, 0)])],
  [NR.llistxattr, xattrOut(NR.llistxattr, (host) => [pathAt(host, 0)])],
  [NR.flistxattr, xattrOut(NR.flistxattr, (host) => [host.int(0)])],
  [NR.removexattr, pass(NR.removexattr, "path", "path")],
  [NR.lremovexattr, pass(NR.lremovexattr, "path", "path")],
  [NR.fremovexattr, pass(NR.fremovexattr, "i", "path")],
  [NR.setpriority, pass(NR.setpriority, "i", "i", "i")],
  // Linux passes the priority in a `struct sched_param`, which is one `int`.
  [
    NR.sched_setscheduler,
    (host) =>
      host.invoke(NR.sched_setscheduler, [host.int(0), host.int(1), host.fields(host.ptr(2), 4).getInt32(0, true)])
  ],
  [
    NR.sched_setparam,
    (host) => host.invoke(NR.sched_setparam, [host.int(0), host.fields(host.ptr(1), 4).getInt32(0, true)])
  ],
  [NR.sched_getscheduler, pass(NR.sched_getscheduler, "i")],
  [NR.sched_getattr, schedGetattr],
  [NR.sched_setattr, schedSetattr],
  [RISCV.hwprobe, hwprobe],
  [RISCV.flush_icache, flushIcache],
  [NR.sched_getparam, pass(NR.sched_getparam, "i", { out: 4 })],
  [NR.sched_get_priority_max, pass(NR.sched_get_priority_max, "i")],
  [NR.sched_get_priority_min, pass(NR.sched_get_priority_min, "i")],
  [NR.sched_rr_get_interval, pass(NR.sched_rr_get_interval, "i", { out: 16 })],
  [NR.sched_setaffinity, pass(NR.sched_setaffinity, "i", "u", data(1))],
  [NR.getcpu, pass(NR.getcpu, { out: 4, nullable: true }, { out: 4, nullable: true })],
  [NR.kill, pass(NR.kill, "i", "i")],
  [NR.tkill, pass(NR.tkill, "i", "i")],
  [NR.tgkill, pass(NR.tgkill, "i", "i", "i")],
  [NR.sigaltstack, (host) => host.sigaltstack()],
  [NR.rt_sigsuspend, pass(NR.rt_sigsuspend, { in: SIGSET_SIZE }, "u")],
  [NR.rt_sigaction, sigaction],
  [NR.rt_sigprocmask, pass(NR.rt_sigprocmask, "i", SIGMASK, { out: SIGSET_SIZE, nullable: true }, "u")],
  [
    NR.rt_sigpending,
    (host) => {
      // As much of the set as is asked for, which may be none of it.
      const size = host.count(1);
      if (size > SIGSET_SIZE) return -ERRNO.EINVAL;
      const args = [output(SIGSET_SIZE), SIGSET_SIZE];
      return host.process.raw.invoke(NR.rt_sigpending, args, ({ value, outputs: [set] }) => {
        if (set !== undefined && size > 0) host.put(host.ptr(0), set.subarray(0, size));
        return value;
      });
    }
  ],
  [
    NR.rt_sigtimedwait,
    pass(NR.rt_sigtimedwait, { in: SIGSET_SIZE }, { out: 128, written: "pos", nullable: true }, TIMESPEC, "u")
  ],
  [NR.rt_sigreturn, (host) => host.sigreturn()],
  [NR.times, pass(NR.times, { out: 32, nullable: true })],
  [NR.getitimer, pass(NR.getitimer, "i", { out: 32 })],
  [NR.setitimer, pass(NR.setitimer, "i", { in: 32, nullable: true }, { out: 32, nullable: true })],
  [NR.timer_create, pass(NR.timer_create, "i", { in: 64, nullable: true }, { out: 4 })],
  [NR.timer_gettime, pass(NR.timer_gettime, "i", { out: 32 })],
  [NR.timer_getoverrun, pass(NR.timer_getoverrun, "i")],
  [
    NR.timer_settime,
    (host) =>
      host.ptr(2) === 0
        ? -ERRNO.EINVAL
        : pass(NR.timer_settime, "i", "i", { in: 32 }, { out: 32, nullable: true })(host)
  ],
  [NR.timer_delete, pass(NR.timer_delete, "i")],
  [NR.setpgid, pass(NR.setpgid, "i", "i")],
  [NR.getpgid, pass(NR.getpgid, "i")],
  [NR.getsid, pass(NR.getsid, "i")],
  [NR.setsid, pass(NR.setsid)],
  [NR.getgroups, pass(NR.getgroups, "i", { out: { arg: 0, unit: 4 }, written: "ret" })],
  [NR.uname, uname],
  [NR.getrlimit, pass(NR.getrlimit, "u", { out: 16 })],
  [NR.setrlimit, limited(pass(NR.setrlimit, "u", { in: 16 }))],
  [NR.prlimit64, limited(pass(NR.prlimit64, "i", "u", { in: 16, nullable: true }, { out: 16, nullable: true }), 2)],
  [NR.getrusage, pass(NR.getrusage, "i", { out: RUSAGE_SIZE })],
  [NR.personality, pass(NR.personality, "u")],
  [NR.setfsuid, pass(NR.setfsuid, "u")],
  [NR.clock_settime, (host) => host.invoke(NR.clock_settime, [host.int(0), timespecAt(host, host.ptr(1))])],
  [NR.settimeofday, settimeofday],
  [NR.adjtimex, adjustClock(NR.adjtimex, 0)],
  [NR.clock_adjtime, adjustClock(NR.clock_adjtime, 1)],
  [NR.setfsgid, pass(NR.setfsgid, "u")],
  [NR.sethostname, nameOfSystem(NR.sethostname)],
  [NR.setdomainname, nameOfSystem(NR.setdomainname)],
  [NR.syslog, syslog],
  [NR.swapon, pass(NR.swapon, "path", "i")],
  [NR.reboot, pass(NR.reboot, "u", "u", "u", "l")],
  [NR.swapoff, pass(NR.swapoff, "path")],
  [NR.umask, pass(NR.umask, "u")],
  [
    NR.prctl,
    (host) => {
      const option = host.int(0);
      const naming = PRCTLS.get(option);
      if (naming !== undefined) return naming(host);
      if (option === PR_GET_PDEATHSIG || option === PR_GET_CHILD_SUBREAPER) {
        // The kernel returns the value; Linux stores it where the second argument points.
        const at = host.fields(host.ptr(1), 4, RIGHT.write);
        at.setInt32(0, host.invoke(NR.prctl, [option, 0, 0, 0, 0]), true);
        return 0;
      }
      if (option === PR_SET_SECCOMP && host.long(1) === SECCOMP_MODE_FILTER) {
        return seccomp(host, SECCOMP_SET_MODE_FILTER, 0, host.ptr(2));
      }
      const result = host.invoke(NR.prctl, [option, host.wide(1), host.wide(2), host.wide(3), host.wide(4)]);
      if (option === PR_SET_SECCOMP && host.long(1) === SECCOMP_MODE_STRICT) host.space.screened = true;
      if (option === VECTOR_CONTROL.set) learnVectors(host);
      return result;
    }
  ],
  [NR.seccomp, (host) => seccomp(host, host.uint(0), host.uint(1), host.ptr(2))],
  [NR.perf_event_open, perfEventOpen],
  [NR.landlock_create_ruleset, landlockCreateRuleset],
  [NR.landlock_add_rule, landlockAddRule],
  [NR.add_key, addKey],
  [NR.request_key, requestKey],
  [NR.keyctl, keyctl],
  [NR.landlock_restrict_self, pass(NR.landlock_restrict_self, "i", "u")],
  [NR.unshare, pass(NR.unshare, "u")],
  [NR.setns, setns],
  [NR.name_to_handle_at, nameToHandleAt],
  [NR.fanotify_init, (host) => host.invoke(NR.fanotify_init, [host.uint(0), openFlagsIn(host.uint(1))])],
  [NR.fanotify_mark, pass(NR.fanotify_mark, "i", "u", "l", "i", "path?")],
  [NR.open_by_handle_at, openByHandleAt],
  [NR.capget, capget],
  [NR.capset, capset],
  [NR.gettimeofday, pass(NR.gettimeofday, { out: 16, nullable: true }, { out: 8, nullable: true })],
  [NR.getpid, pass(NR.getpid)],
  [NR.getppid, pass(NR.getppid)],
  [NR.getuid, pass(NR.getuid)],
  [NR.geteuid, pass(NR.geteuid)],
  [NR.getgid, pass(NR.getgid)],
  [NR.getegid, pass(NR.getegid)],
  [NR.getresuid, pass(NR.getresuid, { out: 4 }, { out: 4 }, { out: 4 })],
  [NR.getresgid, pass(NR.getresgid, { out: 4 }, { out: 4 }, { out: 4 })],
  [NR.setuid, pass(NR.setuid, "u")],
  [NR.setgid, pass(NR.setgid, "u")],
  [NR.setreuid, pass(NR.setreuid, "u", "u")],
  [NR.setregid, pass(NR.setregid, "u", "u")],
  [NR.setresuid, pass(NR.setresuid, "u", "u", "u")],
  [NR.setresgid, pass(NR.setresgid, "u", "u", "u")],
  [NR.setgroups, pass(NR.setgroups, "i", { in: { arg: 0, unit: 4 } })],
  [NR.gettid, pass(NR.gettid)],
  [NR.sysinfo, pass(NR.sysinfo, { out: 112 })],
  [NR.socket, pass(NR.socket, "i", "i", "i")],
  [NR.socketpair, pass(NR.socketpair, "i", "i", "i", { out: 8 })],
  [NR.bind, pass(NR.bind, "i", sockaddr(2), "u")],
  [NR.listen, pass(NR.listen, "i", "i")],
  [NR.accept, sized(NR.accept, 1, fdOnly)],
  [NR.accept4, sized(NR.accept4, 1, fdOnly)],
  [NR.connect, pass(NR.connect, "i", sockaddr(2), "u")],
  [NR.getsockname, sized(NR.getsockname, 1, fdOnly)],
  [NR.getpeername, sized(NR.getpeername, 1, fdOnly)],
  [NR.sendto, sendto],
  [
    NR.recvfrom,
    sized(NR.recvfrom, 4, (host, room) => {
      const [addr, asked] = [host.ptr(1), Math.min(host.count(2), room)];
      const length = host.reach(addr, asked, RIGHT.write);
      if (length === 0 && asked > 0) {
        // Of a stream that is to drop what came, no more is asked than how much.
        const drops = (host.uint(3) & MSG_TRUNC) !== 0 && isStream(host, host.int(0));
        if (!drops) return fail(ERRNO.EFAULT);
        return { args: [host.int(0), output(asked), asked, host.uint(3)], outs: [] };
      }
      return {
        args: [host.int(0), output(length), length, host.uint(3)],
        outs: [{ addr, length: drops(host, host.uint(3)) ? 0 : length, written: "ret", unit: 1 }]
      };
    })
  ],
  [NR.setsockopt, setsockopt],
  [
    NR.getsockopt,
    sized(NR.getsockopt, 3, (host) => ({ args: [host.int(0), host.int(1), optionName(host)], outs: [] }))
  ],
  [NR.shutdown, pass(NR.shutdown, "i", "i")],
  [NR.sendmsg, socketFirst(sendmsg)],
  [NR.recvmsg, socketFirst(recvmsg)],
  [NR.sendmmsg, sendmmsg],
  [NR.recvmmsg, recvmmsg],
  [NR.clone, clone],
  [NR.execve, execve],
  [NR.execveat, execveat],
  [NR.brk, counted(brk)],
  [
    NR.munmap,
    counted((host) => {
      const [addr, length] = [host.place(0), host.count(1)];
      if (addr % PAGE !== 0 || length === 0) return -ERRNO.EINVAL;
      if (!inWindow(addr) && addr + length > host.machine.limit) return -ERRNO.EINVAL;
      if (isSealed(host, addr, length)) return -ERRNO.EPERM;
      releaseShared(host, addr, length);
      host.space.unlock(addr, length);
      if (inWindow(addr)) {
        const result = unmapFar(host, addr, length);
        forgetWatched(host, addr, length);
        return result;
      }
      if (!host.space.unmap(addr, length)) return -ERRNO.ENOMEM;
      forgetMapped(host, addr, length);
      return 0;
    })
  ],
  [NR.mremap, counted(mremap)],
  [NR.mmap, counted(mmap)],
  [NR.mprotect, mprotect],
  [NR.mseal, mseal],
  [NR.membarrier, membarrier],
  [NR.userfaultfd, pass(NR.userfaultfd, "i")],
  [NR.remap_file_pages, counted(remapFilePages)],
  [NR.msync, msync],
  [NR.mlock, counted(mlock)],
  [NR.munlock, counted(munlock)],
  [NR.mlock2, counted(mlock2)],
  [NR.mlockall, counted(mlockall)],
  [NR.munlockall, counted(munlockall)],
  [NR.mincore, mincore],
  [NR.madvise, madvise],
  [NR.ptrace, ptrace],
  [NR.process_vm_readv, (host) => processVm(host, false)],
  [NR.process_vm_writev, (host) => processVm(host, true)],
  [NR.fadvise64, fadvise],
  [NR.readahead, readahead],
  [NR.renameat2, pass(NR.renameat2, "i", "path", "i", "path", "u")],
  [
    NR.getrandom,
    (host) => {
      // What is asked of it is looked at before where it goes.
      if ((host.uint(2) & ~(GRND.NONBLOCK | GRND.RANDOM | GRND.INSECURE)) !== 0) return -ERRNO.EINVAL;
      if ((host.uint(2) & (GRND.RANDOM | GRND.INSECURE)) === (GRND.RANDOM | GRND.INSECURE)) return -ERRNO.EINVAL;
      return pass(NR.getrandom, buffer(1), "u", "u")(host);
    }
  ]
]);

/** The numbers of the system calls a program can make, for the table of what is supported. */
export const ELF_CALLS: readonly number[] = [...CALLS.keys()];
