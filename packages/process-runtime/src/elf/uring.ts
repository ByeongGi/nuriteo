/**
 * io_uring. The rings are memory of the program's that this host lays out, reads and writes in
 * `io_uring_enter`; the kernel holds the operations. Each submitted entry goes to the kernel as
 * the frame of the ordinary call that does the same work, and what became of it comes back with
 * the host's own note of where the outputs go.
 */
import {
  encodeRequestInto,
  FRAME,
  FRAME_FIELD,
  frameView,
  inout,
  input,
  output,
  requestLength
} from "../../../protocol/src/kernel-channel/frame.ts";
import type { FrameArg } from "../../../protocol/src/kernel-channel/frame.ts";
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import {
  CALLS,
  errnoOf,
  Fault,
  IOVEC_SIZE,
  keepMask,
  MSGHDR_SIZE,
  optionValue,
  received,
  receiving,
  receivingFrame,
  ROOM,
  SIGSET_SIZE,
  SOCKADDR_ROOM,
  timespecAt
} from "./host.ts";
import type { ElfHost, Out, Planned, Receiving, Written } from "./host.ts";
import { PROT, RIGHT } from "./rights.ts";
import { PAGE, pageUp } from "./space.ts";

const { open: O } = SYSCALL_FLAGS;
/** The type of a file in its mode, and that of a regular one. */
const [S_IFMT, S_IFREG] = [0o170000, 0o100000];

/** The layout of the memory of an io_uring, which is this host's to choose: `io_uring_setup` tells the program. */
const URING = {
  sqHead: 0,
  sqTail: 4,
  sqMask: 8,
  sqEntries: 12,
  sqFlags: 16,
  sqDropped: 20,
  cqHead: 32,
  cqTail: 36,
  cqMask: 40,
  cqEntries: 44,
  cqOverflow: 48,
  cqFlags: 52,
  /** This host's own: whether the kernel was told that the eventfd does not count. */
  muted: 56,
  cqes: 64
} as const;
const [SQE, CQE] = [64, 16];
/** `struct io_uring_params`, and where `mmap` finds the rings, the entries and a ring of buffers. */
const PARAMS = {
  sqThreadCpu: 12,
  size: 120,
  sqEntries: 0,
  cqEntries: 4,
  flags: 8,
  features: 20,
  wqFd: 24,
  reserved: 28,
  sqOff: 40,
  cqOff: 80,
  userAddr: 32
} as const;
const [OFF_SQ_RING, OFF_CQ_RING, OFF_SQES, OFF_PBUF_RING] = [0, 0x800_0000, 0x1000_0000, 0x8000_0000];
const PBUF_SHIFT = 16;
const MAX_ENTRIES = 32768;
const SETUP = {
  IOPOLL: 1,
  SQPOLL: 1 << 1,
  SQ_AFF: 1 << 2,
  CQSIZE: 1 << 3,
  CLAMP: 1 << 4,
  ATTACH_WQ: 1 << 5,
  R_DISABLED: 1 << 6,
  SUBMIT_ALL: 1 << 7,
  COOP_TASKRUN: 1 << 8,
  TASKRUN_FLAG: 1 << 9,
  SQE128: 1 << 10,
  CQE32: 1 << 11,
  SINGLE_ISSUER: 1 << 12,
  DEFER_TASKRUN: 1 << 13,
  NO_MMAP: 1 << 14,
  REGISTERED_FD_ONLY: 1 << 15,
  NO_SQARRAY: 1 << 16
} as const;
/**
 * `IORING_FEAT_`: one mapping for both rings, no dropped completions, entries read when
 * submitted, the file's own position, who the task is when it submits, polled files that are
 * not tried again and again, polls for 32 bits of events, a polling thread for any file, a
 * timeout in `io_uring_enter`, tags of what is registered, completions left out, files looked
 * up when a linked entry starts, and registering on a registered ring.
 */
const FEATURES = 1 | 2 | 4 | 8 | 16 | 32 | 64 | 128 | 256 | 1024 | 2048 | 4096 | 8192;
const ENTER = { GETEVENTS: 1, SQ_WAKEUP: 2, SQ_WAIT: 4, EXT_ARG: 8, REGISTERED_RING: 16 } as const;
const ENTER_KNOWN = Object.values(ENTER).reduce((all, flag) => all | flag, 0);
/** `IORING_SQ_NEED_WAKEUP`, `_CQ_OVERFLOW` and `_TASKRUN`: liburing enters the kernel when it sees any. */
const [SQ_WAKEUP, SQ_OVERFLOW, SQ_TASKRUN] = [1, 2, 4];
const IOSQE = {
  FIXED_FILE: 1,
  IO_DRAIN: 2,
  IO_LINK: 4,
  IO_HARDLINK: 8,
  ASYNC: 16,
  BUFFER_SELECT: 32,
  CQE_SKIP_SUCCESS: 64
} as const;
const OP = {
  NOP: 0,
  READV: 1,
  WRITEV: 2,
  FSYNC: 3,
  READ_FIXED: 4,
  WRITE_FIXED: 5,
  POLL_ADD: 6,
  POLL_REMOVE: 7,
  SYNC_FILE_RANGE: 8,
  SENDMSG: 9,
  RECVMSG: 10,
  TIMEOUT: 11,
  TIMEOUT_REMOVE: 12,
  ACCEPT: 13,
  ASYNC_CANCEL: 14,
  LINK_TIMEOUT: 15,
  CONNECT: 16,
  FALLOCATE: 17,
  OPENAT: 18,
  CLOSE: 19,
  FILES_UPDATE: 20,
  STATX: 21,
  READ: 22,
  WRITE: 23,
  FADVISE: 24,
  MADVISE: 25,
  SEND: 26,
  RECV: 27,
  OPENAT2: 28,
  EPOLL_CTL: 29,
  PROVIDE_BUFFERS: 31,
  REMOVE_BUFFERS: 32,
  TEE: 33,
  SHUTDOWN: 34,
  RENAMEAT: 35,
  UNLINKAT: 36,
  MKDIRAT: 37,
  SYMLINKAT: 38,
  LINKAT: 39,
  MSG_RING: 40,
  FSETXATTR: 41,
  SETXATTR: 42,
  FGETXATTR: 43,
  GETXATTR: 44,
  SOCKET: 45,
  URING_CMD: 46,
  SEND_ZC: 47,
  SENDMSG_ZC: 48,
  READ_MULTISHOT: 49,
  WAITID: 50,
  FIXED_FD_INSTALL: 54,
  FTRUNCATE: 55,
  BIND: 56,
  LISTEN: 57
} as const;
/** The operations `IORING_REGISTER_PROBE` reports. */
const OPS: ReadonlySet<number> = new Set(Object.values(OP));
/** Those that can put what arrives in a buffer of a group. */
const SELECTS: ReadonlySet<number> = new Set([OP.READV, OP.READ, OP.RECV, OP.RECVMSG, OP.READ_MULTISHOT]);
/** Those that take flags of their own in the field for the I/O priority. */
const WITH_FLAGS: ReadonlySet<number> = new Set([
  OP.ACCEPT,
  OP.SEND,
  OP.RECV,
  OP.SENDMSG,
  OP.RECVMSG,
  OP.SEND_ZC,
  OP.SENDMSG_ZC
]);
/** Reads and writes, whose I/O priority is one. */
const MOVES: ReadonlySet<number> = new Set([OP.READV, OP.WRITEV, OP.READ_FIXED, OP.WRITE_FIXED, OP.READ, OP.WRITE]);
/** What a ring with `IORING_SETUP_IOPOLL` takes, for no file here has reads and writes that way. */
const POLLED_OTHERS: ReadonlySet<number> = new Set([
  OP.NOP,
  OP.FILES_UPDATE,
  OP.PROVIDE_BUFFERS,
  OP.REMOVE_BUFFERS,
  OP.MSG_RING
]);
/** Those whose descriptor is a file they act on, and not a directory a path starts from, or a number of something. */
const ON_FILE: ReadonlySet<number> = new Set([
  OP.READV,
  OP.WRITEV,
  OP.FSYNC,
  OP.READ_FIXED,
  OP.WRITE_FIXED,
  OP.POLL_ADD,
  OP.SYNC_FILE_RANGE,
  OP.SENDMSG,
  OP.RECVMSG,
  OP.ACCEPT,
  OP.CONNECT,
  OP.FALLOCATE,
  OP.READ,
  OP.WRITE,
  OP.FADVISE,
  OP.SEND,
  OP.RECV,
  OP.TEE,
  OP.SHUTDOWN,
  OP.FSETXATTR,
  OP.FGETXATTR,
  OP.URING_CMD,
  OP.SEND_ZC,
  OP.SENDMSG_ZC,
  OP.READ_MULTISHOT,
  OP.FTRUNCATE,
  OP.BIND,
  OP.LISTEN
]);
/** `IORING_REGISTER_*`, and from 0x100 on what only hosts ask (crates/system-core/src/syscall/uring.rs). */
const REGISTER = {
  BUFFERS: 0,
  UNREGISTER_BUFFERS: 1,
  FILES: 2,
  UNREGISTER_FILES: 3,
  EVENTFD: 4,
  UNREGISTER_EVENTFD: 5,
  FILES_UPDATE: 6,
  EVENTFD_ASYNC: 7,
  PROBE: 8,
  RESTRICTIONS: 11,
  ENABLE_RINGS: 12,
  FILES2: 13,
  FILES_UPDATE2: 14,
  BUFFERS2: 15,
  BUFFERS_UPDATE: 16,
  RING_FDS: 20,
  UNREGISTER_RING_FDS: 21,
  IOWQ_AFF: 17,
  UNREGISTER_IOWQ_AFF: 18,
  IOWQ_MAX_WORKERS: 19,
  PBUF_RING: 22,
  UNREGISTER_PBUF_RING: 23,
  SYNC_CANCEL: 24,
  FILE_ALLOC_RANGE: 25,
  PBUF_STATUS: 26,
  CLONE_BUFFERS: 30,
  WHERE_RINGS: 0x100,
  WHERE_ENTRIES: 0x101,
  HOW_MANY: 0x102,
  HOW_SET_UP: 0x103,
  GROUP_ADDR: 0x104,
  GROUP_SIZE: 0x105,
  FIXED_ADDR: 0x106,
  FIXED_LENGTH: 0x107,
  GROUP_TAIL: 0x108,
  FEED: 0x110,
  WITHDRAW: 0x111,
  CLOSE_FILE: 0x112,
  INSTALL_FILE: 0x113,
  MESSAGE: 0x114,
  ADD_RING: 0x115,
  REMOVE_RING: 0x116,
  MUTE: 0x117,
  PLACE_FILE: 0x118
} as const;
const USE_REGISTERED_RING = 0x8000_0000;
/** `IORING_CQ_EVENTFD_DISABLED`, which the program sets. */
const CQ_EVENTFD_DISABLED = 1;
/** What a registered file and a registered ring are called in a frame: these and the place. */
const [FIXED_FD, RING_FD] = [0x4000_0000, 0x5000_0000];
/** The kinds of work the kernel takes an entry as, and how (`How` in crates/system-core/src/file/uring.rs). */
const WORK = { CALL: 0, TIMEOUT: 1, POLL: 2, DONE: 3, CANCEL: 4, POLL_UPDATE: 5, TIMEOUT_UPDATE: 6, LINK: 7 } as const;
const HOW = {
  LINK: 1,
  QUIET: 2,
  HARD: 4,
  DRAIN: 8,
  MULTI: 16,
  SELECT: 32,
  FILE: 64,
  NOTIFY: 128,
  REPORT: 256,
  ETIME_OK: 512,
  BAD: 1024,
  TAIL: 2048,
  VALUE: 4096
} as const;
/** In what the kernel's `io_uring_enter` returns: completions wait, and operations still run. */
const [WAITING, RUNNING, FULL] = [2 ** 32, 2 ** 33, 2 ** 34];
const WRITTEN: readonly Written[] = ["all", "ret", "pos", "seq", "next"];
/** One output in an entry's note: where it is in the frame's output and where it goes. */
const NOTE_OUT = 28;
/** Instead of the number of outputs: the note is a `recvmsg`, as text. */
const NOTE_MESSAGE = 0xffff_ffff;
/** Bytes before the patches of an entry, of a patch, and before a completion and its note. */
const [ENTRY_HEADER, PATCH, TAKEN_HEADER, DONE_HEADER] = [64, 16, 16, 32];
/** What is read at most into a buffer of a size the host does not know. */
const UNKNOWN_BUFFER = 1 << 16;
/** `struct io_uring_recvmsg_out`, before the name, the control bytes and the payload in a buffer. */
const RECVMSG_OUT = 16;
const BUF = 16;
const SENDS = { MULTISHOT: 2, FIXED_BUF: 4, REPORT_USAGE: 8, known: 1 | 2 | 4 | 8 } as const;
const ACCEPTS = { MULTISHOT: 1, known: 1 | 4 } as const;
const MSG_WAITALL = 0x100;

/** A ring of buffers the program adds to: where it is, and up to what tail the kernel was told of them. */
type Group = { readonly id: number; readonly addr: number; readonly entries: number; seen: number };

/** What a host knows of an io_uring: where its memory is, how many entries it has, and what is registered. */
export type Ring = {
  readonly ring: number;
  readonly sqes: number;
  readonly sq: number;
  readonly cq: number;
  readonly setup: number;
  readonly version: number;
  readonly groups: readonly Group[];
  /** Registered buffers, asked for when one is used. */
  fixed: readonly { readonly addr: number; readonly length: number }[] | undefined;
  /** The longest buffer this host saw provided to each group. */
  readonly longest: Map<number, number>;
  /** The kernel said that it has little room left for it. */
  full: boolean;
};

const sqeSize = (setup: number): number => ((setup & SETUP.SQE128) !== 0 ? 2 * SQE : SQE);
const cqeSize = (setup: number): number => ((setup & SETUP.CQE32) !== 0 ? 2 * CQE : CQE);
/** Bytes of the rings: the completions, and after them the array of indexes of entries. */
const ringBytes = ({ sq, cq, setup }: Pick<Ring, "sq" | "cq" | "setup">): number =>
  URING.cqes + cq * cqeSize(setup) + ((setup & SETUP.NO_SQARRAY) !== 0 ? 0 : sq * 4);
/** What the kernel is told a remembered ring is: its address, in the bits a page-aligned address leaves free the sizes, and the version. */
const ringToken = (ring: Ring): number =>
  ring.ring + Math.log2(ring.sq) + Math.log2(ring.cq) * 32 + (ring.version & 0xf_ffff) * 2 ** 32;
const ringMemory = (host: ElfHost, ring: Ring): DataView => host.fields(ring.ring, ringBytes(ring), RIGHT.write);

const isRefusal = (error: unknown): error is SyscallError =>
  error instanceof SyscallError && error.constructor === SyscallError;
const register = (host: ElfHost, fd: number, what: number, value: number | bigint, given?: Uint8Array): number => {
  const bytes = given ?? new Uint8Array(0);
  return host.invoke(NR.io_uring_register, [fd, what, value, input(bytes), bytes.byteLength]);
};
const both = (low: number, high: number): bigint => BigInt(low >>> 0) | (BigInt(high >>> 0) << 32n);

/** What is known of the ring `fd` is; the kernel keeps it, for every thread that has the descriptor. */
function ringOf(host: ElfHost, fd: number): Ring {
  const known = host.rings.get(fd);
  if (known !== undefined) return known;
  const ask = (what: number, index = 0): number => register(host, fd, what, index);
  const [many, how] = [ask(REGISTER.HOW_MANY), ask(REGISTER.HOW_SET_UP)];
  const version = Math.floor(how / 2 ** 32);
  const groups: Group[] = [];
  // Nothing was ever registered with a ring of version 0.
  while (version > 0) {
    const index = groups.length;
    const addr = errnoOf(() => ask(REGISTER.GROUP_ADDR, index));
    if (addr < 0) break;
    const size = ask(REGISTER.GROUP_SIZE, index);
    groups.push({
      id: size % 2 ** 32,
      addr,
      entries: Math.floor(size / 2 ** 32),
      seen: ask(REGISTER.GROUP_TAIL, index)
    });
  }
  const found = {
    ring: ask(REGISTER.WHERE_RINGS),
    sqes: ask(REGISTER.WHERE_ENTRIES),
    sq: many % 2 ** 32,
    cq: Math.floor(many / 2 ** 32),
    setup: how % 2 ** 32,
    version,
    groups,
    fixed: undefined,
    longest: new Map<number, number>(),
    full: false
  };
  host.rings.set(fd, found);
  return found;
}

/** The registered buffers of `ring`. */
function fixedOf(host: ElfHost, fd: number, ring: Ring): readonly { readonly addr: number; readonly length: number }[] {
  if (ring.fixed !== undefined) return ring.fixed;
  const found: { addr: number; length: number }[] = [];
  for (;;) {
    const index = found.length;
    const addr = errnoOf(() => register(host, fd, REGISTER.FIXED_ADDR, index));
    if (addr < 0) break;
    found.push({ addr, length: register(host, fd, REGISTER.FIXED_LENGTH, index) });
  }
  ring.fixed = found;
  return found;
}

/** A ring call, made again with what the kernel says of `fd` when this thread's memory of it was of another ring. */
function onRing<T>(host: ElfHost, fd: number, call: (ring: Ring) => T): T {
  try {
    return call(ringOf(host, fd));
  } catch (error) {
    if (!(error instanceof SyscallError) || error.errno !== ERRNO.ESTALE) throw error;
    host.rings.delete(fd);
    return call(ringOf(host, fd));
  }
}

/** `io_uring_setup(entries, params)`. */
export function ioUringSetup(host: ElfHost): number {
  const params = host.fields(host.ptr(1), PARAMS.size, RIGHT.write);
  const flags = params.getUint32(PARAMS.flags, true);
  const has = (flag: number): boolean => (flags & flag) !== 0;
  const known = Object.values(SETUP).reduce((all, flag) => all | flag, 0);
  if ((flags & ~known) !== 0) return -ERRNO.EINVAL;
  for (let at: number = PARAMS.reserved; at < PARAMS.sqOff; at += 4)
    if (params.getUint32(at, true) !== 0) return -ERRNO.EINVAL;
  if (has(SETUP.SQPOLL) && has(SETUP.COOP_TASKRUN | SETUP.TASKRUN_FLAG | SETUP.DEFER_TASKRUN)) return -ERRNO.EINVAL;
  if (has(SETUP.TASKRUN_FLAG) && !has(SETUP.COOP_TASKRUN | SETUP.DEFER_TASKRUN)) return -ERRNO.EINVAL;
  if (has(SETUP.DEFER_TASKRUN) && !has(SETUP.SINGLE_ISSUER)) return -ERRNO.EINVAL;
  if (has(SETUP.SQ_AFF) && !has(SETUP.SQPOLL)) return -ERRNO.EINVAL;
  if (has(SETUP.SQ_AFF)) {
    const cpu = params.getUint32(PARAMS.sqThreadCpu, true);
    const cpus = host.take(NR.sched_getaffinity, [0, 128, output(128)]);
    if (((cpus[cpu >>> 3] ?? 0) & (1 << (cpu & 7))) === 0) return -ERRNO.EINVAL;
  }
  if (has(SETUP.REGISTERED_FD_ONLY) && !has(SETUP.NO_MMAP)) return -ERRNO.EINVAL;
  // Workers are shared with another ring, which has to be one: here there are none to share.
  if (has(SETUP.ATTACH_WQ)) {
    const shared = errnoOf(() => register(host, params.getInt32(PARAMS.wqFd, true), REGISTER.HOW_MANY, 0));
    if (shared < 0) return shared === -ERRNO.EOPNOTSUPP ? -ERRNO.EINVAL : shared;
  }
  const size = (asked: number, most: number): number | undefined => {
    if (asked === 0 || (asked > most && !has(SETUP.CLAMP))) return undefined;
    return 2 ** Math.ceil(Math.log2(Math.min(asked, most)));
  };
  const sq = size(host.uint(0), MAX_ENTRIES);
  if (sq === undefined) return -ERRNO.EINVAL;
  const cq = has(SETUP.CQSIZE) ? size(params.getUint32(PARAMS.cqEntries, true), 2 * MAX_ENTRIES) : 2 * sq;
  if (cq === undefined || cq < sq) return -ERRNO.EINVAL;
  const array = URING.cqes + cq * cqeSize(flags);
  const [ringSize, sqesSize] = [pageUp(ringBytes({ sq, cq, setup: flags })), pageUp(sq * sqeSize(flags))];
  const own = !has(SETUP.NO_MMAP);
  let ring: number | undefined;
  let sqes: number | undefined;
  if (own) {
    ring = host.space.map(ringSize);
    sqes = ring === undefined ? undefined : host.space.map(sqesSize);
    if (ring === undefined || sqes === undefined) {
      if (ring !== undefined) host.space.unmap(ring, ringSize);
      return -ERRNO.ENOMEM;
    }
  } else {
    ring = host.address(params.getBigUint64(PARAMS.cqOff + PARAMS.userAddr, true));
    sqes = host.address(params.getBigUint64(PARAMS.sqOff + PARAMS.userAddr, true));
    if (ring === 0 || sqes === 0) return -ERRNO.EFAULT;
    if (ring % PAGE !== 0 || sqes % PAGE !== 0) return -ERRNO.EINVAL;
    host.span(ring, ringSize, RIGHT.write);
    host.span(sqes, sqesSize, RIGHT.write);
  }
  const [ringAt, sqesAt] = [ring, sqes];
  let made = errnoOf(() => host.invoke(NR.io_uring_setup, [sq, cq, ringAt, sqesAt, flags]));
  if (made >= 0 && has(SETUP.REGISTERED_FD_ONLY)) {
    const fd = made;
    made = errnoOf(() => register(host, fd, REGISTER.ADD_RING, 0xffff_ffff));
    host.invoke(NR.close, [fd]);
  }
  if (made < 0) {
    if (own) {
      host.space.unmap(ring, ringSize);
      host.space.unmap(sqes, sqesSize);
    }
    return made;
  }
  if (own) {
    host.space.protect(ring, ringSize, PROT.read | PROT.write);
    host.space.protect(sqes, sqesSize, PROT.read | PROT.write);
  }
  host.rings.delete(has(SETUP.REGISTERED_FD_ONLY) ? RING_FD + made : made);
  const memory = host.fields(ring, ringSize, RIGHT.write);
  memory.setUint32(URING.sqMask, sq - 1, true);
  memory.setUint32(URING.sqEntries, sq, true);
  memory.setUint32(URING.cqMask, cq - 1, true);
  memory.setUint32(URING.cqEntries, cq, true);
  params.setUint32(PARAMS.sqEntries, sq, true);
  params.setUint32(PARAMS.cqEntries, cq, true);
  params.setUint32(PARAMS.features, FEATURES, true);
  if (has(SETUP.SQPOLL)) memory.setUint32(URING.sqFlags, SQ_WAKEUP, true);
  const offsets = (at: number, fields: readonly number[]): void => {
    fields.forEach((field, index) => params.setUint32(at + index * 4, field, true));
    if (own) params.setBigUint64(at + PARAMS.userAddr, 0n, true);
  };
  offsets(PARAMS.sqOff, [
    URING.sqHead,
    URING.sqTail,
    URING.sqMask,
    URING.sqEntries,
    URING.sqFlags,
    URING.sqDropped,
    has(SETUP.NO_SQARRAY) ? 0 : array,
    0
  ]);
  offsets(PARAMS.cqOff, [
    URING.cqHead,
    URING.cqTail,
    URING.cqMask,
    URING.cqEntries,
    URING.cqOverflow,
    URING.cqes,
    URING.cqFlags,
    0
  ]);
  return made;
}

/**
 * `mmap` of an io_uring: the memory is there since `io_uring_setup`, and the offset says which
 * part is asked for. Undefined when `fd` is no ring.
 */
export function mapRing(host: ElfHost, fd: number, offset: number, length: number): number | undefined {
  const buffers = offset >= OFF_PBUF_RING && offset < OFF_PBUF_RING * 2;
  if (!buffers && offset !== OFF_SQ_RING && offset !== OFF_CQ_RING && offset !== OFF_SQES) return undefined;
  host.rings.delete(fd);
  let ring: Ring;
  try {
    ring = ringOf(host, fd);
  } catch (error) {
    if (isRefusal(error)) return undefined;
    throw error;
  }
  if (buffers) {
    const group = ring.groups.find(({ id }) => id === (offset - OFF_PBUF_RING) >>> PBUF_SHIFT);
    return group !== undefined && length <= pageUp(group.entries * BUF) ? group.addr : -ERRNO.EINVAL;
  }
  if ((ring.setup & SETUP.NO_MMAP) !== 0) return -ERRNO.EINVAL;
  if (offset === OFF_SQES) return length <= pageUp(ring.sq * sqeSize(ring.setup)) ? ring.sqes : -ERRNO.EINVAL;
  return length <= pageUp(ringBytes(ring)) ? ring.ring : -ERRNO.EINVAL;
}

/** Memory of the program's that a frame has a copy of, or that an output goes to, and where that is in the frame or in its output. */
type Copied = { readonly addr: number; readonly length: number; readonly at: number };

/** One submitted entry as the kernel takes it: the work, and for a call its frame and where its outputs go. */
type Entry = {
  readonly work: number;
  /** One 64-bit argument of the work, or two of 32. */
  readonly argument?: bigint;
  readonly note?: Uint8Array;
  readonly frame?: Uint8Array;
  readonly how?: number;
  /** A place among the registered files for the descriptor it makes, counted from 1. */
  readonly slot?: number;
  /** Which argument of the call is the descriptor of its file. */
  readonly descriptor?: number;
  readonly lengthAt?: number;
  readonly overhead?: number;
  readonly reads?: readonly Copied[];
  readonly writes?: readonly Copied[];
};

const done = (result: number): Entry => ({ work: WORK.DONE, argument: BigInt(result >>> 0) });
/** An entry that is none: nothing of its chain starts, and what comes after it is not submitted. */
const bad = (errno: number): Entry => ({ ...done(-errno), how: HOW.BAD });

/** Where a frame has copies of the program's memory: the input region is laid out in the order `encodeRequestInto` does it. */
function copiedFrom(host: ElfHost, args: readonly FrameArg[]): readonly Copied[] {
  const memory = host.bytes;
  const found: Copied[] = [];
  let at: number = FRAME.headerLength;
  const add = (bytes: Uint8Array): void => {
    if (bytes.buffer === memory.buffer && bytes.byteLength > 0)
      found.push({ addr: bytes.byteOffset - memory.byteOffset, length: bytes.byteLength, at });
    at += bytes.byteLength;
  };
  for (const arg of args) {
    if (typeof arg !== "object") continue;
    if (arg.kind === "in") add(arg.bytes);
    else if (arg.kind === "iovecIn") {
      arg.buffers.forEach(add);
      at += arg.buffers.length * IOVEC_SIZE;
    } else if (arg.kind === "iovecOut") at += arg.lengths.length * IOVEC_SIZE;
    else if (arg.kind === "msghdrOut") at += arg.iov.length * IOVEC_SIZE;
    else if (arg.kind === "msghdrIn") {
      if (arg.name !== null) add(arg.name);
      add(arg.control);
      arg.iov.forEach(add);
      at += arg.iov.length * IOVEC_SIZE + MSGHDR_SIZE;
    }
  }
  return found;
}

/**
 * The frame of the kernel call `planned`, with a note of where each of its outputs goes when it
 * is done: to an address, or for `-1 - n` to byte `n` of the buffer the kernel chose.
 */
function framed(host: ElfHost, work: number, planned: Planned): Entry {
  const args = [...planned.args];
  for (let index = 0; index < args.length; index += 1) args[index] ??= 0;
  const buffer = new ArrayBuffer(requestLength(args));
  const encoded = encodeRequestInto(frameView(buffer, 0, buffer.byteLength), {
    nr: planned.nr,
    tid: host.process.raw.channel.task,
    args
  });
  const start = FRAME.headerLength + new DataView(buffer).getUint32(FRAME_FIELD.inLen, true);
  const count = Math.min(planned.outs.length, encoded.outputs.length);
  const note = new DataView(new ArrayBuffer(4 + count * NOTE_OUT));
  const writes: Copied[] = [];
  note.setUint32(0, count, true);
  for (let index = 0; index < count; index += 1) {
    const [out, span, at] = [planned.outs[index], encoded.outputs[index], 4 + index * NOTE_OUT];
    if (out === undefined || span === undefined) continue;
    note.setUint32(at, span.offset - start, true);
    note.setUint32(at + 4, span.length, true);
    note.setFloat64(at + 8, out.addr, true);
    note.setUint32(at + 16, out.length, true);
    note.setUint32(at + 20, out.unit, true);
    note.setUint32(at + 24, WRITTEN.indexOf(out.written), true);
    if (out.written === "ret" || out.written === "seq")
      writes.push({ addr: out.addr, length: Math.min(out.length, span.length), at: span.offset - start });
  }
  // What a read did not fill is not worth carrying back.
  const tail = planned.outs.every(({ written, unit }) => written === "seq" || (written === "ret" && unit === 1));
  return {
    work,
    note: new Uint8Array(note.buffer),
    frame: new Uint8Array(buffer),
    how: tail && planned.outs.length === encoded.outputs.length ? HOW.TAIL : 0,
    reads: copiedFrom(host, args),
    writes
  };
}

/** Writes what a finished frame put out to the program's memory, as the reply of the call itself would have been. */
function putOutputs(host: ElfHost, value: number, note: DataView, out: Uint8Array, buffer: number): void {
  if (note.byteLength < 4) return;
  const count = note.getUint32(0, true);
  if (count === NOTE_MESSAGE) {
    putMessage(host, value, note, out, buffer);
    return;
  }
  let left = value;
  for (let index = 0; index < count; index += 1) {
    const at = 4 + index * NOTE_OUT;
    const bytes = out.subarray(note.getUint32(at, true), note.getUint32(at, true) + note.getUint32(at + 4, true));
    const [addr, unit, written] = [
      note.getFloat64(at + 8, true),
      note.getUint32(at + 20, true),
      WRITTEN[note.getUint32(at + 24, true)]
    ];
    let length = note.getUint32(at + 16, true);
    if (written === "ret") length = Math.min(length, value * unit);
    else if (written === "pos") length = value > 0 ? length : 0;
    else if (written === "seq") {
      length = Math.min(length, left);
      left -= length;
    } else if (written === "next") {
      // The output after it says how long this one is.
      length = Math.min(
        length,
        new DataView(out.buffer, out.byteOffset + note.getUint32(at + NOTE_OUT, true)).getUint32(0, true)
      );
    }
    if (length > 0) host.put(addr < 0 ? buffer - 1 - addr : addr, bytes.subarray(0, length));
  }
}

/** What the note of a `recvmsg` says: where it all goes, and whether into one buffer, in the order of `struct io_uring_recvmsg_out`. */
type MessageNote = { readonly asked: Receiving; readonly together: boolean };

/** Puts what a `recvmsg` received where its `msghdr` says, or for one that goes on all into its buffer. */
function putMessage(host: ElfHost, value: number, note: DataView, out: Uint8Array, buffer: number): void {
  const text = new TextDecoder().decode(new Uint8Array(note.buffer, note.byteOffset + 4, note.byteLength - 4).slice());
  const { asked, together } = JSON.parse(text) as MessageNote;
  const { nameRoom, controlRoom } = asked;
  const spans = asked.spans.map(({ addr, length }) => ({ addr: addr < 0 ? buffer - 1 - addr : addr, length }));
  let at = 0;
  const next = (length: number): Uint8Array => out.subarray(at, (at += length));
  const header = next(MSGHDR_SIZE);
  const name = nameRoom > 0 ? [next(nameRoom)] : [];
  const payload = spans.map(({ length }) => next(length));
  const control = controlRoom > 0 ? [next(controlRoom)] : [];
  if (!together) {
    received(host, { ...asked, spans }, value, [header, ...name, ...payload, ...control]);
    return;
  }
  const head = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const length = value - RECVMSG_OUT - nameRoom - controlRoom;
  const into = host.span(buffer, value, RIGHT.write);
  const fields = new DataView(into.buffer, into.byteOffset, RECVMSG_OUT);
  fields.setUint32(0, head.getUint32(8, true), true);
  fields.setUint32(4, Number(head.getBigUint64(40, true)), true);
  fields.setUint32(8, length, true);
  fields.setUint32(12, head.getUint32(48, true), true);
  name.forEach((bytes) => into.set(bytes, RECVMSG_OUT));
  control.forEach((bytes) => into.set(bytes, RECVMSG_OUT + nameRoom));
  payload.forEach((bytes) => into.set(bytes.subarray(0, length), RECVMSG_OUT + nameRoom + controlRoom));
}

/** The fields of a submission entry. */
type Sqe = {
  readonly opcode: number;
  readonly flags: number;
  readonly ioprio: number;
  readonly fd: number;
  readonly off: bigint;
  readonly addr: bigint;
  readonly length: number;
  readonly opFlags: number;
  /** `buf_index`, or `buf_group`. */
  readonly buffer: number;
  readonly personality: number;
  /** `file_index`, `splice_fd_in` or, in its lower half, `addr_len`. */
  readonly index: number;
  readonly addr3: bigint;
};

function sqeAt(view: DataView): Sqe {
  return {
    opcode: view.getUint8(0),
    flags: view.getUint8(1),
    ioprio: view.getUint16(2, true),
    fd: view.getInt32(4, true),
    off: view.getBigUint64(8, true),
    addr: view.getBigUint64(16, true),
    length: view.getUint32(24, true),
    opFlags: view.getUint32(28, true),
    buffer: view.getUint16(40, true),
    personality: view.getUint16(42, true),
    index: view.getUint32(44, true),
    addr3: view.getBigUint64(48, true)
  };
}

const IORING_FILE_INDEX_ALLOC = 0xffff_ffff;
/** The offset `-1` asks for the file's own position. */
const HERE = 0xffff_ffff_ffff_ffffn;
const ARG_LENGTH = FRAME_FIELD.args + 2 * 8;

/** Entries being made ready on a ring: what the operations need of it. */
type Submitting = {
  readonly host: ElfHost;
  readonly fd: number;
  readonly ring: Ring;
  /** Whether the entry before it is linked to it. */
  readonly chained: boolean;
};

/** The entry `sqe` as the kernel takes it: for most operations the call that does the same, with the entry's fields as its arguments. */
function entryOf(at: Submitting, sqe: Sqe): Entry {
  const { host, ring } = at;
  const { opcode, flags, ioprio, off, addr, length, opFlags } = sqe;
  if (!OPS.has(opcode) || flags > 0x7f || sqe.personality !== 0) return bad(ERRNO.EINVAL);
  if ((ring.setup & SETUP.IOPOLL) !== 0) {
    if (MOVES.has(opcode)) return done(-ERRNO.EOPNOTSUPP);
    if (!POLLED_OTHERS.has(opcode)) return bad(ERRNO.EINVAL);
  }
  if (ioprio !== 0 && !MOVES.has(opcode) && !WITH_FLAGS.has(opcode)) return bad(ERRNO.EINVAL);
  // A class of I/O priority there is none of.
  if (MOVES.has(opcode) && ioprio >>> 13 > 3) return bad(ERRNO.EINVAL);
  const fixed = (flags & IOSQE.FIXED_FILE) !== 0;
  const fd = fixed && ON_FILE.has(opcode) ? FIXED_FD + sqe.fd : sqe.fd;
  if ((flags & IOSQE.BUFFER_SELECT) !== 0) return SELECTS.has(opcode) ? chosen(at, sqe, fd) : bad(ERRNO.EOPNOTSUPP);
  const call = (nr: number, args: readonly (bigint | number)[], work: number = WORK.CALL): Entry => {
    const handler = CALLS.get(nr);
    if (handler === undefined) return bad(ERRNO.EINVAL);
    const planned = host.plan(handler, args.map(BigInt));
    return typeof planned === "number" ? done(planned) : framed(host, work, planned);
  };
  /** One that only this host can do, done now. */
  const performed = (nr: number, args: readonly (bigint | number)[]): Entry => {
    const handler = CALLS.get(nr);
    return handler === undefined ? bad(ERRNO.EINVAL) : done(host.perform(handler, args.map(BigInt)));
  };
  const kernel = (what: number, value: number | bigint, given: Uint8Array = new Uint8Array(0)): Entry =>
    framed(host, WORK.CALL, {
      nr: NR.io_uring_register,
      args: [at.fd, what, value, input(given), given.byteLength],
      outs: []
    });
  /** `entry`, whose descriptor goes among the registered files when the entry says so. */
  const placed = (entry: Entry, closes: boolean): Entry => {
    if (sqe.index === 0) return entry;
    return closes ? bad(ERRNO.EINVAL) : { ...entry, slot: sqe.index };
  };
  /** More than a frame holds of a regular file, in an entry by itself, is moved now and whole. */
  const large = (otherwise: typeof call): Calling => {
    const alone = !at.chained && (flags & (IOSQE.IO_LINK | IOSQE.IO_HARDLINK | IOSQE.IO_DRAIN)) === 0 && !fixed;
    const whole = length > ROOM && alone && errnoOf(() => host.sys.fstat(fd).st_mode & S_IFMT) === S_IFREG;
    return whole ? performed : otherwise;
  };
  const words = (...values: number[]): Uint8Array => new Uint8Array(new Uint32Array(values).buffer);
  switch (opcode) {
    case OP.NOP:
      // `IORING_NOP_INJECT_RESULT`.
      if ((opFlags & ~1) !== 0) return bad(ERRNO.EINVAL);
      return done(opFlags === 1 ? length | 0 : 0);
    case OP.READV:
    case OP.WRITEV: {
      const writes = opcode === OP.WRITEV;
      if (opFlags !== 0) return call(writes ? NR.pwritev2 : NR.preadv2, [fd, addr, length, off, 0, opFlags]);
      if (off === HERE) return call(writes ? NR.writev : NR.readv, [fd, addr, length]);
      return call(writes ? NR.pwritev : NR.preadv, [fd, addr, length, off]);
    }
    case OP.READ_FIXED:
    case OP.WRITE_FIXED: {
      const buffer = fixedOf(host, at.fd, ring)[sqe.buffer];
      const start = Number(addr);
      if (buffer === undefined || start < buffer.addr || start + length > buffer.addr + buffer.length)
        return bad(ERRNO.EFAULT);
      return moves(host, large(call), { ...sqe, fd }, opcode === OP.WRITE_FIXED);
    }
    case OP.READ:
    case OP.WRITE:
      return moves(host, large(call), { ...sqe, fd }, opcode === OP.WRITE);
    case OP.READ_MULTISHOT:
      return bad(ERRNO.EINVAL);
    case OP.FSYNC:
      if ((opFlags & ~1) !== 0 || addr !== 0n) return bad(ERRNO.EINVAL);
      return call((opFlags & 1) !== 0 ? NR.fdatasync : NR.fsync, [fd]);
    case OP.SYNC_FILE_RANGE:
      return call(NR.sync_file_range, [fd, off, length, opFlags]);
    case OP.POLL_ADD: {
      // `IORING_POLL_ADD_MULTI` and `_LEVEL`. One `pollfd` that is this host's: the events found are the result.
      if ((length & ~9) !== 0) return bad(ERRNO.EINVAL);
      const pollfd = new DataView(new ArrayBuffer(8));
      pollfd.setInt32(0, fd, true);
      pollfd.setUint16(4, opFlags & 0xffff, true);
      const entry = framed(host, WORK.POLL, {
        nr: NR.ppoll,
        args: [inout(new Uint8Array(pollfd.buffer)), 1, 0, 0, SIGSET_SIZE],
        outs: []
      });
      return { ...entry, how: (length & 1) !== 0 ? HOW.MULTI : 0 };
    }
    case OP.POLL_REMOVE: {
      if (length === 0) return { work: WORK.POLL_UPDATE, argument: addr };
      // `IORING_POLL_ADD_MULTI`, `IORING_POLL_UPDATE_EVENTS` and `_USER_DATA`.
      if ((length & ~7) !== 0 || (length & 6) === 0) return bad(ERRNO.EINVAL);
      const change = new DataView(new ArrayBuffer(16));
      change.setUint32(0, length, true);
      change.setUint32(4, opFlags, true);
      change.setBigUint64(8, off, true);
      return { work: WORK.POLL_UPDATE, argument: addr, frame: new Uint8Array(change.buffer) };
    }
    case OP.ASYNC_CANCEL:
      if ((opFlags & ~0x3f) !== 0) return bad(ERRNO.EINVAL);
      return {
        work: WORK.CANCEL,
        argument: addr,
        frame: words((opFlags & 8) !== 0 || fixed ? opFlags | 2 : opFlags, sqe.fd, length)
      };
    case OP.TIMEOUT: {
      const [ABS, BOOTTIME, REALTIME, ETIME_SUCCESS, MULTISHOT] = [1, 4, 8, 32, 64];
      const many = (opFlags & MULTISHOT) !== 0;
      if ((opFlags & ~(ABS | BOOTTIME | REALTIME | ETIME_SUCCESS | MULTISHOT)) !== 0 || length !== 1)
        return bad(ERRNO.EINVAL);
      if (many && (opFlags & ABS) !== 0) return bad(ERRNO.EINVAL);
      const sleep = call(NR.clock_nanosleep, [clockOf(opFlags), opFlags & ABS, addr, 0], WORK.TIMEOUT);
      const count = Number(off & 0xffff_ffffn);
      return {
        ...sleep,
        ...(sleep.work === WORK.TIMEOUT && { argument: many ? both(0, count) : both(count, 0) }),
        how: (many ? HOW.MULTI : 0) | ((opFlags & ETIME_SUCCESS) !== 0 ? HOW.ETIME_OK : 0)
      };
    }
    case OP.LINK_TIMEOUT:
      if ((opFlags & ~(1 | 4 | 8 | 32)) !== 0 || length !== 1 || off !== 0n) return bad(ERRNO.EINVAL);
      return call(NR.clock_nanosleep, [clockOf(opFlags), opFlags & 1, addr, 0], WORK.LINK);
    case OP.TIMEOUT_REMOVE: {
      // `IORING_TIMEOUT_UPDATE` and `IORING_LINK_TIMEOUT_UPDATE`.
      const [UPDATE, LINKED] = [2, 16];
      if (opFlags === 0) return { work: WORK.TIMEOUT_UPDATE, argument: addr };
      if ((opFlags & (UPDATE | LINKED)) === 0 || (opFlags & ~(1 | UPDATE | 4 | 8 | LINKED)) !== 0)
        return bad(ERRNO.EINVAL);
      const sleep = call(NR.clock_nanosleep, [clockOf(opFlags), opFlags & 1, off, 0]);
      if (sleep.work === WORK.DONE) return sleep;
      return {
        work: WORK.TIMEOUT_UPDATE,
        argument: addr,
        ...(sleep.frame && { frame: sleep.frame }),
        ...((opFlags & LINKED) !== 0 && { slot: 1 })
      };
    }
    case OP.ACCEPT: {
      const many = (ioprio & ACCEPTS.MULTISHOT) !== 0;
      if ((ioprio & ~ACCEPTS.known) !== 0) return bad(ERRNO.EINVAL);
      if (many && sqe.index !== 0 && sqe.index !== IORING_FILE_INDEX_ALLOC) return bad(ERRNO.EINVAL);
      const entry = placed(call(NR.accept4, [fd, addr, off, opFlags]), (opFlags & O.O_CLOEXEC) !== 0);
      return many ? { ...entry, how: HOW.MULTI | (entry.how ?? 0) } : entry;
    }
    case OP.CONNECT:
      return call(NR.connect, [fd, addr, off]);
    case OP.BIND:
      if (length !== 0 || opFlags !== 0 || sqe.buffer !== 0 || sqe.index !== 0) return bad(ERRNO.EINVAL);
      return call(NR.bind, [fd, addr, off]);
    case OP.LISTEN:
      if (addr !== 0n || off !== 0n || opFlags !== 0 || sqe.buffer !== 0 || sqe.index !== 0) return bad(ERRNO.EINVAL);
      return call(NR.listen, [fd, length]);
    case OP.SHUTDOWN:
      return call(NR.shutdown, [fd, length]);
    case OP.SOCKET:
      return placed(call(NR.socket, [sqe.fd, off, length]), (Number(off & 0xffff_ffffn) & O.O_CLOEXEC) !== 0);
    case OP.URING_CMD:
      return socketCommand(host, { ...sqe, fd });
    case OP.SEND:
    case OP.SEND_ZC:
    case OP.SENDMSG:
    case OP.SENDMSG_ZC:
      return sends(at, { ...sqe, fd }, call);
    case OP.RECV:
      if (ioprio > 1) return bad(ERRNO.EINVAL);
      return call(NR.recvfrom, [fd, addr, length, opFlags, 0, 0]);
    case OP.RECVMSG: {
      if (ioprio > 1) return bad(ERRNO.EINVAL);
      try {
        return receives(host, fd, opFlags, receiving(host, host.address(addr)), false);
      } catch (error) {
        if (error instanceof Fault) return bad(error.errno);
        throw error;
      }
    }
    case OP.OPENAT:
      return placed(call(NR.openat, [sqe.fd, addr, opFlags, length]), (opFlags & O.O_CLOEXEC) !== 0);
    case OP.OPENAT2:
      return placed(call(NR.openat2, [sqe.fd, addr, off, length]), false);
    case OP.CLOSE:
      if (fixed) return bad(ERRNO.EBADF);
      if (off !== 0n || addr !== 0n || length !== 0 || opFlags !== 0) return bad(ERRNO.EINVAL);
      // No ring is closed this way; one this thread used is known here.
      if (host.rings.has(sqe.fd) && errnoOf(() => register(host, sqe.fd, REGISTER.HOW_MANY, 0)) > 0)
        return done(-ERRNO.EBADF);
      if (sqe.index === 0) return call(NR.close, [sqe.fd]);
      return sqe.fd === 0 ? kernel(REGISTER.CLOSE_FILE, sqe.index - 1) : bad(ERRNO.EINVAL);
    case OP.FILES_UPDATE: {
      if (length === 0 || opFlags !== 0) return bad(ERRNO.EINVAL);
      if (Number(off & 0xffff_ffffn) === IORING_FILE_INDEX_ALLOC)
        return at.chained ? bad(ERRNO.EINVAL) : placeFiles(host, at.fd, sqe);
      const given = errnoOr(() => filesGiven(host, host.address(addr), length, 0));
      return typeof given === "number" ? done(given) : kernel(REGISTER.FILES_UPDATE, off & 0xffff_ffffn, given);
    }
    case OP.STATX:
      return call(NR.statx, [sqe.fd, addr, opFlags, length, off]);
    case OP.FALLOCATE:
      return call(NR.fallocate, [fd, length, off, addr]);
    case OP.FTRUNCATE:
      if (addr !== 0n || length !== 0 || opFlags !== 0 || sqe.buffer !== 0 || sqe.index !== 0 || sqe.addr3 !== 0n)
        return bad(ERRNO.EINVAL);
      return call(NR.ftruncate, [fd, off]);
    case OP.FADVISE:
      // A file is in memory already: there is only the advice to look at, and for a descriptor the file.
      if (fixed) return opFlags < 6 ? done(0) : done(-ERRNO.EINVAL);
      return call(NR.fadvise64, [fd, off, addr === 0n ? length : addr, opFlags]);
    case OP.MADVISE:
      return performed(NR.madvise, [addr, off === 0n ? length : off, opFlags]);
    case OP.EPOLL_CTL:
      return call(NR.epoll_ctl, [sqe.fd, length, off, addr]);
    case OP.PROVIDE_BUFFERS:
    case OP.REMOVE_BUFFERS: {
      const count = sqe.fd;
      if (count <= 0) return bad(ERRNO.EINVAL);
      if (count > 0x10000) return bad(ERRNO.E2BIG);
      if (opcode === OP.REMOVE_BUFFERS) return kernel(REGISTER.WITHDRAW, both(sqe.buffer, count));
      const first = Number(off & 0xffffn);
      if (length === 0) return bad(ERRNO.EINVAL);
      if (first + count > 0x10000) return bad(ERRNO.EINVAL);
      if (Number(addr) + length * count >= 2 ** 32 || !host.allows(Number(addr), length * count, RIGHT.write))
        return bad(ERRNO.EFAULT);
      const list = new DataView(new ArrayBuffer(count * BUF));
      for (let index = 0; index < count; index += 1) {
        list.setBigUint64(index * BUF, addr + BigInt(index * length), true);
        list.setUint32(index * BUF + 8, length, true);
        list.setUint32(index * BUF + 12, first + index, true);
      }
      ring.longest.set(sqe.buffer, Math.max(length, ring.longest.get(sqe.buffer) ?? 0));
      return kernel(REGISTER.FEED, both(sqe.buffer, 0), new Uint8Array(list.buffer));
    }
    case OP.TEE: {
      // `SPLICE_F_FD_IN_FIXED`: the source is a registered file too.
      const FIXED_SOURCE = 0x8000_0000;
      const source = (opFlags & FIXED_SOURCE) !== 0 ? FIXED_FD + sqe.index : sqe.index | 0;
      if (addr !== 0n || off !== 0n) return bad(ERRNO.EINVAL);
      return { ...call(NR.tee, [source, fd, length, (opFlags & ~FIXED_SOURCE) >>> 0]), descriptor: 1 };
    }
    case OP.RENAMEAT:
      return call(NR.renameat2, [sqe.fd, addr, length | 0, off, opFlags]);
    case OP.UNLINKAT:
      return call(NR.unlinkat, [sqe.fd, addr, opFlags]);
    case OP.MKDIRAT:
      return call(NR.mkdirat, [sqe.fd, addr, length]);
    case OP.SYMLINKAT:
      return call(NR.symlinkat, [addr, sqe.fd, off]);
    case OP.LINKAT:
      return call(NR.linkat, [sqe.fd, addr, length | 0, off, opFlags]);
    case OP.FSETXATTR:
      return call(NR.fsetxattr, [fd, addr, off, length, opFlags]);
    case OP.SETXATTR:
      return call(NR.setxattr, [sqe.addr3, addr, off, length, opFlags]);
    case OP.FGETXATTR:
      return opFlags === 0 ? call(NR.fgetxattr, [fd, addr, off, length]) : bad(ERRNO.EINVAL);
    case OP.GETXATTR:
      return opFlags === 0 ? call(NR.getxattr, [sqe.addr3, addr, off, length]) : bad(ERRNO.EINVAL);
    case OP.WAITID:
      if (opFlags !== 0 || addr !== 0n) return bad(ERRNO.EINVAL);
      return call(NR.waitid, [length, sqe.fd, off, sqe.index, 0]);
    case OP.MSG_RING: {
      const [command, given] = [Number(addr & 0xffff_ffffn), new DataView(new ArrayBuffer(40))];
      const fields = [command, Number(sqe.addr3 & 0xffff_ffffn), sqe.index, opFlags, length, sqe.index];
      fields.forEach((value, index) => given.setUint32(index * 4, value, true));
      given.setBigUint64(24, off, true);
      given.setInt32(32, sqe.fd, true);
      given.setUint32(36, fixed ? 1 : 0, true);
      return sqe.buffer === 0 ? kernel(REGISTER.MESSAGE, 0, new Uint8Array(given.buffer)) : bad(ERRNO.EINVAL);
    }
    case OP.FIXED_FD_INSTALL:
      // `IORING_FIXED_FD_NO_CLOEXEC`.
      if (!fixed) return bad(ERRNO.EBADF);
      if ((opFlags & ~1) !== 0) return bad(ERRNO.EINVAL);
      return kernel(REGISTER.INSTALL_FILE, both(sqe.fd, opFlags === 1 ? 0 : 1));
    default:
      return bad(ERRNO.EINVAL);
  }
}

/** Registers files in any places that are free, and writes those over the descriptors; done now. */
function placeFiles(host: ElfHost, fd: number, { addr, length }: Sqe): Entry {
  const fds = errnoOr(() => host.fields(host.address(addr), length * 4, RIGHT.write));
  if (typeof fds === "number") return done(fds);
  for (let index = 0; index < length; index += 1) {
    const file = fds.getInt32(index * 4, true);
    const place = errnoOf(() => register(host, fd, REGISTER.PLACE_FILE, file >>> 0));
    if (place < 0) return done(index > 0 ? index : place);
    fds.setInt32(index * 4, place, true);
  }
  return done(length);
}

/** `IORING_OP_URING_CMD` of a socket: what it holds, and its options. Nothing else has any. */
function socketCommand(host: ElfHost, sqe: Sqe): Entry {
  const [SIOCINQ, SIOCOUTQ, GETSOCKOPT, SETSOCKOPT] = [0, 1, 2, 3];
  const { fd, off, addr, opFlags, index, addr3 } = sqe;
  if (opFlags !== 0) return bad(ERRNO.EINVAL);
  const [level, option] = [Number(addr & 0xffff_ffffn) | 0, Number(addr >> 32n) | 0];
  switch (Number(off & 0xffff_ffffn)) {
    case SIOCINQ:
    case SIOCOUTQ: {
      const request = off === 0n ? 0x541b : 0x5411;
      return { ...framed(host, WORK.CALL, { nr: NR.ioctl, args: [fd, request, output(4)], outs: [] }), how: HOW.VALUE };
    }
    case GETSOCKOPT: {
      if (level !== 1) return done(-ERRNO.EOPNOTSUPP);
      const length = Math.min(index, PAGE);
      const room = errnoOr(() => host.span(host.address(addr3), length, RIGHT.write));
      if (typeof room === "number") return done(room);
      const size = new Uint8Array(new Uint32Array([length]).buffer);
      const args = [fd, level, option, output(length), inout(size)];
      const outs: Out[] = [{ addr: Number(addr3), length, written: "all", unit: 1 }];
      return { ...framed(host, WORK.CALL, { nr: NR.getsockopt, args, outs }), how: HOW.VALUE };
    }
    case SETSOCKOPT: {
      const value = errnoOr(() => optionValue(host, level, option, host.address(addr3), index));
      if (typeof value === "number") return done(value);
      return framed(host, WORK.CALL, {
        nr: NR.setsockopt,
        args: [fd, level, option, input(value), value.length],
        outs: []
      });
    }
    default:
      return done(-ERRNO.EOPNOTSUPP);
  }
}

/** `IORING_TIMEOUT_REALTIME` and `_BOOTTIME` as the clock, which is otherwise the monotonic one. */
const clockOf = (flags: number): number => ((flags & 8) !== 0 ? 0 : (flags & 4) !== 0 ? 7 : 1);

/** What `make` makes, or the negative errno of the fault in it. */
function errnoOr<T>(make: () => T): T | number {
  try {
    return make();
  } catch (error) {
    if (error instanceof Fault) return -error.errno;
    throw error;
  }
}

type Calling = (nr: number, args: readonly (bigint | number)[]) => Entry;

/** A read or write of one buffer; with `RWF_*` flags the vectored call, which alone takes them. */
function moves(host: ElfHost, call: Calling, sqe: Sqe, writes: boolean): Entry {
  const { fd, addr, length, off, opFlags } = sqe;
  if (opFlags !== 0) {
    const room = Math.min(length, ROOM);
    const at = errnoOr(() => host.address(addr));
    const bytes = errnoOr(() => host.span(Number(addr), room, writes ? RIGHT.read : RIGHT.write));
    if (typeof bytes === "number") return done(bytes);
    if (at !== Number(addr)) return done(-ERRNO.EFAULT);
    const place = BigInt.asIntN(64, off);
    return framed(host, WORK.CALL, {
      nr: writes ? NR.pwritev2 : NR.preadv2,
      args: [
        fd,
        writes ? { kind: "iovecIn", buffers: [bytes] } : { kind: "iovecOut", lengths: [room] },
        1,
        place,
        0,
        opFlags
      ],
      outs: writes ? [] : [{ addr: at, length: room, written: "ret", unit: 1 }]
    });
  }
  if (off === HERE) return call(writes ? NR.write : NR.read, [fd, addr, length]);
  return call(writes ? NR.pwrite64 : NR.pread64, [fd, addr, length, off]);
}

/** The operations that send. Of one with "zero copy" a second completion says that the buffer is free. */
function sends({ host, fd: on, ring }: Submitting, sqe: Sqe, call: Calling): Entry {
  const { opcode, fd, addr, length, off, opFlags, ioprio } = sqe;
  const whole = opcode === OP.SENDMSG || opcode === OP.SENDMSG_ZC;
  const zero = opcode === OP.SEND_ZC || opcode === OP.SENDMSG_ZC;
  const known = zero ? SENDS.known & ~SENDS.MULTISHOT : 1;
  if ((ioprio & ~known) !== 0) return bad(ERRNO.EINVAL);
  if (zero && (sqe.flags & IOSQE.CQE_SKIP_SUCCESS) !== 0) return bad(ERRNO.EINVAL);
  if ((ioprio & SENDS.FIXED_BUF) !== 0) {
    const buffer = whole ? undefined : fixedOf(host, on, ring)[sqe.buffer];
    const start = Number(addr);
    if (buffer === undefined || start < buffer.addr || start + length > buffer.addr + buffer.length)
      return bad(whole ? ERRNO.EINVAL : ERRNO.EFAULT);
  }
  const entry = whole
    ? call(NR.sendmsg, [fd, addr, opFlags])
    : call(NR.sendto, [fd, addr, length, opFlags, off, off === 0n ? 0 : sqe.index & 0xffff]);
  if (!zero) return entry;
  return { ...entry, how: HOW.NOTIFY | ((ioprio & SENDS.REPORT_USAGE) !== 0 ? HOW.REPORT : 0) };
}

/** A `recvmsg` for `asked`, whose note is all it says. */
function receives(host: ElfHost, fd: number, flags: number, asked: Receiving, together: boolean): Entry {
  const entry = framed(host, WORK.CALL, { nr: NR.recvmsg, args: [fd, receivingFrame(asked), flags], outs: [] });
  const text = new TextEncoder().encode(JSON.stringify({ asked, together } satisfies MessageNote));
  const note = new Uint8Array(4 + text.byteLength);
  new DataView(note.buffer).setUint32(0, NOTE_MESSAGE, true);
  note.set(text, 4);
  return { ...entry, note, how: 0 };
}

/** An operation whose output goes to a buffer the kernel chooses from a group when there is something to put in it. */
function chosen({ host, ring }: Submitting, sqe: Sqe, fd: number): Entry {
  const { opcode, ioprio, opFlags, length, off, addr } = sqe;
  const receives_ = opcode === OP.RECV || opcode === OP.RECVMSG;
  const many = opcode === OP.READ_MULTISHOT || (receives_ && (ioprio & SENDS.MULTISHOT) !== 0);
  if (receives_ && (ioprio & ~(1 | SENDS.MULTISHOT)) !== 0) return bad(ERRNO.EINVAL);
  if (many && receives_ && (opFlags & MSG_WAITALL) !== 0) return bad(ERRNO.EINVAL);
  if (opcode === OP.READ_MULTISHOT && (length !== 0 || addr !== 0n || opFlags !== 0)) return bad(ERRNO.EINVAL);
  const group = ring.groups.find(({ id }) => id === sqe.buffer);
  const most = group === undefined ? (ring.longest.get(sqe.buffer) ?? UNKNOWN_BUFFER) : longestIn(host, group);
  const how = HOW.SELECT | (many ? HOW.MULTI : 0);
  const room = (asked: number): number => Math.min(asked === 0 ? most : asked, most, ROOM);
  if (opcode === OP.RECVMSG) {
    const at = errnoOr(() => host.fields(host.address(addr), MSGHDR_SIZE));
    if (typeof at === "number") return bad(-at);
    const [name, count, control] = [at.getBigUint64(0, true), at.getBigUint64(24, true), at.getBigUint64(32, true)];
    if (count > 1n) return bad(ERRNO.EINVAL);
    const first = count === 0n ? 0 : errnoOr(() => firstLength(host, at.getBigUint64(16, true)));
    if (first < 0) return bad(-first);
    const [nameLength, controlLength] = [at.getUint32(8, true), Number(at.getBigUint64(40, true))];
    const asked: Receiving = {
      at: Number(addr),
      name: Number(name),
      nameRoom: many || name !== 0n ? Math.min(nameLength, SOCKADDR_ROOM) : 0,
      spans: [{ addr: -1, length: room(first) }],
      control: Number(control),
      controlRoom: many || control !== 0n ? Math.min(controlLength, PAGE) : 0
    };
    return {
      ...receives(host, fd, opFlags, asked, many),
      how,
      // The length of the one vector, the first of the input.
      lengthAt: FRAME.headerLength + 8,
      overhead: many ? RECVMSG_OUT + asked.nameRoom + asked.controlRoom : 0
    };
  }
  let asked = length;
  if (opcode === OP.READV) {
    if (length !== 1) return bad(ERRNO.EINVAL);
    const first = errnoOr(() => firstLength(host, addr));
    if (first < 0) return bad(-first);
    asked = first;
  }
  const size = room(asked);
  const outs: Out[] = [{ addr: -1, length: size, written: "ret", unit: 1 }];
  const [nr, args]: [number, FrameArg[]] =
    opcode === OP.RECV
      ? [NR.recvfrom, [fd, output(size), size, opFlags, 0, 0]]
      : off === HERE || opcode === OP.READ_MULTISHOT
        ? [NR.read, [fd, output(size), size]]
        : [NR.pread64, [fd, output(size), size, BigInt.asIntN(64, off)]];
  const entry = framed(host, WORK.CALL, { nr, args, outs });
  return { ...entry, how: how | (entry.how ?? 0), lengthAt: ARG_LENGTH };
}

/** The length of the first vector at `addr`. */
const firstLength = (host: ElfHost, addr: bigint): number =>
  Math.min(Number(host.fields(host.address(addr), IOVEC_SIZE).getBigUint64(8, true)), ROOM);

/** The longest buffer a ring of them holds now. */
function longestIn(host: ElfHost, group: Group): number {
  const memory = errnoOr(() => host.fields(group.addr, group.entries * BUF));
  if (typeof memory === "number") return UNKNOWN_BUFFER;
  let longest = 0;
  const count = (memory.getUint16(14, true) - group.seen) & 0xffff;
  for (let index = 0; index < Math.min(count || group.entries, group.entries); index += 1)
    longest = Math.max(longest, memory.getUint32(index * BUF + 8, true));
  return longest || UNKNOWN_BUFFER;
}

/** The bytes of one entry for the kernel: a header, the patches, the note, and the frame. */
function recordOf(sqe: Sqe, userData: bigint, entry: Entry, patches: readonly (readonly number[])[]): Uint8Array {
  const [note, frame] = [entry.note ?? new Uint8Array(0), entry.frame ?? new Uint8Array(0)];
  const noted = ENTRY_HEADER + patches.length * PATCH;
  const record = new Uint8Array(noted + note.byteLength + frame.byteLength);
  const view = new DataView(record.buffer);
  const { flags } = sqe;
  const how =
    (entry.how ?? 0) |
    ((flags & IOSQE.IO_LINK) !== 0 ? HOW.LINK : 0) |
    ((flags & IOSQE.IO_HARDLINK) !== 0 ? HOW.HARD : 0) |
    ((flags & IOSQE.IO_DRAIN) !== 0 ? HOW.DRAIN : 0) |
    ((flags & IOSQE.CQE_SKIP_SUCCESS) !== 0 ? HOW.QUIET : 0) |
    (ON_FILE.has(sqe.opcode) && entry.work !== WORK.DONE ? HOW.FILE : 0);
  // A cancel names its descriptor, or its registered file, itself.
  const named = sqe.opcode === OP.ASYNC_CANCEL && (sqe.opFlags & 8) !== 0;
  const file = named || (ON_FILE.has(sqe.opcode) && (flags & IOSQE.FIXED_FILE) !== 0) ? sqe.fd + 1 : 0;
  view.setUint32(0, record.byteLength, true);
  view.setBigUint64(4, userData, true);
  view.setUint32(12, entry.work, true);
  view.setBigUint64(16, entry.argument ?? 0n, true);
  const fields = [how, note.byteLength, patches.length, file, entry.slot ?? 0, sqe.buffer, entry.lengthAt ?? 0];
  fields.forEach((value, index) => view.setUint32(24 + index * 4, value, true));
  view.setUint8(52, sqe.opcode);
  view.setUint8(53, flags);
  view.setUint8(54, entry.descriptor ?? 0);
  view.setUint32(56, entry.overhead ?? 0, true);
  patches.flat().forEach((value, index) => view.setUint32(ENTRY_HEADER + index * 4, value, true));
  record.set(note, noted);
  record.set(frame, noted + note.byteLength);
  return record;
}

/**
 * What of `entry`'s input the entries before it in its chain read: this host copied it before
 * they ran, so the kernel copies it over when they did. Each is the place of the one it comes
 * from, where it is in that one's output and in this one's frame, and how long it is.
 */
function patchesOf(entry: Entry, before: readonly Entry[]): readonly (readonly number[])[] {
  const found: number[][] = [];
  for (const read of entry.reads ?? [])
    before.forEach((earlier, place) => {
      for (const write of earlier.writes ?? []) {
        const start = Math.max(read.addr, write.addr);
        const end = Math.min(read.addr + read.length, write.addr + write.length);
        if (write.addr >= 0 && start < end)
          found.push([place, write.at + start - write.addr, read.at + start - read.addr, end - start]);
      }
    });
  return found;
}

/** Tells the kernel what the program added to its rings of buffers; with `all` also that there is nothing new. */
function feed(host: ElfHost, fd: number, ring: Ring, all: boolean): void {
  for (const group of ring.groups) {
    const memory = errnoOr(() => host.fields(group.addr, group.entries * BUF));
    if (typeof memory === "number") continue;
    const count = Math.min((memory.getUint16(14, true) - group.seen) & 0xffff, group.entries);
    if (count === 0 && !all) continue;
    const list = new Uint8Array(count * BUF);
    for (let index = 0; index < count; index += 1) {
      const at = ((group.seen + index) & (group.entries - 1)) * BUF;
      list.set(new Uint8Array(memory.buffer, memory.byteOffset + at, 14), index * BUF);
    }
    const tail = errnoOf(() => register(host, fd, REGISTER.FEED, both(group.id, 1 | (group.seen << 16)), list));
    // Another thread took the group away: what there is now is asked for the next time.
    if (tail < 0) host.rings.delete(fd);
    else group.seen = tail;
  }
}

/** What the kernel says to entries it has no room for. */
const NO_ROOM: readonly number[] = [ERRNO.EAGAIN, ERRNO.EBUSY, ERRNO.ENOMEM];

/** Gives the kernel entries, and returns how many of them it took and what it said of the ring then; or the error when it took none for want of room. */
function give(
  host: ElfHost,
  fd: number,
  ring: Ring,
  records: readonly Uint8Array[]
): { accepted: number; state: number; refused: number } {
  const given = new Uint8Array(records.reduce((sum, record) => sum + record.byteLength, 0));
  records.reduce((at, record) => (given.set(record, at), at + record.byteLength), 0);
  try {
    const state = host.invoke(NR.io_uring_enter, [fd, ringToken(ring), input(given), given.byteLength]);
    ring.full = state >= FULL;
    return { accepted: state % WAITING, state: state % FULL, refused: 0 };
  } catch (error) {
    if (!isRefusal(error) || !NO_ROOM.includes(error.errno)) throw error;
    return { accepted: 0, state: 0, refused: error.errno };
  }
}

/** Collects what is complete from a ring that was full, and returns 0 when there is room again. */
function makeRoom(host: ElfHost, fd: number, ring: Ring): number {
  const { left } = collect(host, fd, ring, 0, 0);
  const { refused } = give(host, fd, ring, []);
  if (refused !== 0 || !ring.full) return refused;
  return left > 0 ? ERRNO.EBUSY : ERRNO.EAGAIN;
}

/**
 * Gives the kernel up to `count` entries of the submission ring; returns how many it took, what
 * it said of the ring then, and the error when there was no room for more. The kernel keeps
 * only so much for a ring and says so before it refuses any: some entries are done as they are
 * made ready here, and must not be made ready twice.
 */
function submit(
  host: ElfHost,
  fd: number,
  ring: Ring,
  count: number
): { taken: number; state: number; refused: number } {
  const memory = ringMemory(host, ring);
  const array = URING.cqes + ring.cq * cqeSize(ring.setup);
  const stride = sqeSize(ring.setup);
  let head = memory.getUint32(URING.sqHead, true);
  const waiting = (memory.getUint32(URING.sqTail, true) - head) >>> 0;
  const wanted = Math.min(count, waiting, ring.sq);
  let [taken, state, refused, stopped] = [0, 0, 0, false];
  while (taken < wanted && !stopped) {
    if (ring.full) refused = makeRoom(host, fd, ring);
    if (refused !== 0) break;
    // As many as a frame holds, a write carries its bytes, and if it can be whole chains.
    const records: Uint8Array[] = [];
    let chain: Entry[] = [];
    let [size, whole] = [0, 0];
    while (taken + records.length < wanted && !stopped) {
      const place = (head + records.length) & (ring.sq - 1);
      const index = (ring.setup & SETUP.NO_SQARRAY) !== 0 ? place : memory.getUint32(array + place * 4, true);
      if (index >= ring.sq) {
        // No entry at all: it is counted as dropped, and ends what is submitted.
        memory.setUint32(URING.sqDropped, memory.getUint32(URING.sqDropped, true) + 1, true);
        stopped = true;
        break;
      }
      const view = host.fields(ring.sqes + index * stride, SQE);
      const sqe = sqeAt(view);
      const entry = entryOf({ host, fd, ring, chained: chain.length > 0 }, sqe);
      const record = recordOf(sqe, view.getBigUint64(32, true), entry, patchesOf(entry, chain));
      if (records.length > 0 && size + record.byteLength > ROOM) {
        // The chain goes with the next frame, unless it is all there is in this one.
        if (whole > 0) records.length = whole;
        break;
      }
      records.push(record);
      size += record.byteLength;
      if ((sqe.flags & (IOSQE.IO_LINK | IOSQE.IO_HARDLINK)) !== 0) chain.push(entry);
      else [chain, whole] = [[], records.length];
      if (((entry.how ?? 0) & HOW.BAD) !== 0 && (ring.setup & SETUP.SUBMIT_ALL) === 0) stopped = chain.length === 0;
    }
    while (records.length > 0 && refused === 0) {
      const given = give(host, fd, ring, records);
      if (given.refused === 0) state = given.state;
      records.splice(0, given.accepted);
      taken += given.accepted;
      head = (head + given.accepted) >>> 0;
      memory.setUint32(URING.sqHead, head, true);
      // Another thread, or another ring, took the room there was.
      if (records.length > 0) refused = given.refused === ERRNO.ENOMEM ? given.refused : makeRoom(host, fd, ring);
    }
  }
  return { taken, state, refused };
}

/**
 * Takes completions from the kernel into the completion ring, after waiting for `wanted` of
 * them or for `timeout`. Returns the operations still running and the completions it left.
 */
function collect(
  host: ElfHost,
  fd: number,
  ring: Ring,
  wanted: number,
  timeout: FrameArg
): { running: number; left: number } {
  const memory = ringMemory(host, ring);
  const stride = cqeSize(ring.setup);
  let [running, left, got, size] = [0, 0, 0, 1 << 16];
  for (;;) {
    let tail = memory.getUint32(URING.cqTail, true);
    const room = ring.cq - ((tail - memory.getUint32(URING.cqHead, true)) >>> 0);
    if (room <= 0) return { running, left: Math.max(left, 1) };
    const want = Math.min(Math.max(wanted - got, 0), room);
    const taken = host.take(NR.nuriteo_uring_take, [
      fd,
      ringToken(ring),
      want + room * 2 ** 32,
      output(size),
      size,
      want === 0 ? 0 : timeout
    ]);
    const view = new DataView(taken.buffer, taken.byteOffset, taken.byteLength);
    [running, left] = [view.getUint32(0, true), view.getUint32(4, true)];
    const [needs, hungry] = [view.getUint32(8, true), view.getUint32(12, true) !== 0];
    for (let at = TAKEN_HEADER; at < taken.byteLength;) {
      const length = view.getUint32(at, true);
      const [result, flags] = [view.getInt32(at + 12, true), view.getUint32(at + 16, true)];
      const buffer = Number(view.getBigUint64(at + 20, true));
      const noted = at + DONE_HEADER + view.getUint32(at + 28, true);
      const note = new DataView(taken.buffer, taken.byteOffset + at + DONE_HEADER, noted - at - DONE_HEADER);
      // The program may have unmapped the buffer while the operation ran.
      if (result >= 0) errnoOr(() => putOutputs(host, result, note, taken.subarray(noted, at + length), buffer));
      const cqe = URING.cqes + (tail & (ring.cq - 1)) * stride;
      memory.setBigUint64(cqe, view.getBigUint64(at + 4, true), true);
      memory.setInt32(cqe + 8, result, true);
      memory.setUint32(cqe + 12, flags, true);
      if (stride > CQE) new Uint8Array(memory.buffer, memory.byteOffset + cqe + CQE, stride - CQE).fill(0);
      tail = (tail + 1) >>> 0;
      got += 1;
      at += length;
    }
    memory.setUint32(URING.cqTail, tail, true);
    if (needs > size) size = needs;
    else if (hungry) feed(host, fd, ring, true);
    else if (left === 0 || taken.byteLength === TAKEN_HEADER) return { running, left };
  }
}

/**
 * `io_uring_enter(fd, to_submit, min_complete, flags, arg, argsz)`: the entries go to the
 * kernel, and what is complete comes back to the completion ring: at every call, since no other
 * moment brings a completion here. A program that only watches the ring is told by the flag
 * liburing looks at that a call would find some. With `IORING_SETUP_SQPOLL` there is no thread
 * that looks for entries: the ring always says that it sleeps, and the call that wakes it
 * submits them.
 */
export function ioUringEnter(host: ElfHost): number {
  const [least, flags, arg] = [host.uint(2), host.uint(3), host.ptr(4)];
  if ((flags & ~ENTER_KNOWN) !== 0) return -ERRNO.EINVAL;
  const registered = (flags & ENTER.REGISTERED_RING) !== 0;
  if (registered && host.uint(0) >= 16) return -ERRNO.EINVAL;
  const fd = registered ? RING_FD + host.uint(0) : host.int(0);
  let [timeout, mask, maskSize]: [FrameArg, number, number] = [0, arg, host.uint(5)];
  if ((flags & ENTER.EXT_ARG) !== 0) {
    // `struct io_uring_getevents_arg`: a signal mask and a timeout.
    if (host.long(5) !== 24) return -ERRNO.EINVAL;
    const given = host.fields(arg, 24);
    [mask, maskSize] = [host.address(given.getBigUint64(0, true)), given.getUint32(8, true)];
    const at = host.address(given.getBigUint64(16, true));
    if (at !== 0) timeout = timespecAt(host, at);
  }
  return onRing(host, fd, (ring) => {
    const polled = (ring.setup & SETUP.SQPOLL) !== 0;
    const count = polled ? ring.sq : host.uint(1);
    const memory = ringMemory(host, ring);
    feed(host, fd, ring, false);
    const muted = memory.getUint32(URING.cqFlags, true) & CQ_EVENTFD_DISABLED;
    if (muted !== memory.getUint32(URING.muted, true)) {
      register(host, fd, REGISTER.MUTE, muted);
      memory.setUint32(URING.muted, muted, true);
    }
    const { taken, state, refused } = count > 0 ? submit(host, fd, ring, count) : { taken: 0, state: 0, refused: 0 };
    if (taken === 0 && refused !== 0) return -refused;
    const waits = (flags & ENTER.GETEVENTS) !== 0;
    let [running, left] = [state >= RUNNING ? 1 : 0, 0];
    if (waits || taken === 0 || state % RUNNING >= WAITING) {
      const have = (memory.getUint32(URING.cqTail, true) - memory.getUint32(URING.cqHead, true)) >>> 0;
      try {
        if (waits) keepMask(host, mask, maskSize);
        const wanted = waits ? Math.max(Math.min(least, ring.cq) - have, 0) : 0;
        ({ running, left } = collect(host, fd, ring, wanted, timeout));
      } catch (error) {
        // What was submitted is submitted: the wait's failure is for a call that submitted nothing.
        if (taken === 0 || polled || !isRefusal(error)) throw error;
      }
      const now = (memory.getUint32(URING.cqTail, true) - memory.getUint32(URING.cqHead, true)) >>> 0;
      if (waits && timeout !== 0 && taken === 0 && now < least) return -ERRNO.ETIME;
    }
    const told = (running > 0 || left > 0 ? SQ_TASKRUN : 0) | (left > 0 ? SQ_OVERFLOW : 0) | (polled ? SQ_WAKEUP : 0);
    memory.setUint32(URING.sqFlags, told, true);
    return polled ? host.uint(1) : taken;
  });
}

/** `count` descriptors at `addr`, and the tags at `tags` unless that is 0, as the kernel takes files to register. */
function filesGiven(host: ElfHost, addr: number, count: number, tags: number): Uint8Array {
  const given = new DataView(new ArrayBuffer(count * 16));
  const fds = addr === 0 ? undefined : host.fields(addr, count * 4);
  const tagged = tags === 0 ? undefined : host.fields(tags, count * 8);
  for (let index = 0; index < count; index += 1) {
    given.setInt32(index * 16, fds?.getInt32(index * 4, true) ?? -1, true);
    given.setBigUint64(index * 16 + 8, tagged?.getBigUint64(index * 8, true) ?? 0n, true);
  }
  return new Uint8Array(given.buffer);
}

/** `count` vectors at `addr` with their tags, as the kernel takes buffers to register: memory the program can write. */
function buffersGiven(host: ElfHost, addr: number, count: number, tags: number): Uint8Array {
  const given = new DataView(new ArrayBuffer(count * 24));
  const vectors = addr === 0 ? undefined : host.fields(addr, count * IOVEC_SIZE);
  const tagged = tags === 0 ? undefined : host.fields(tags, count * 8);
  for (let index = 0; index < count; index += 1) {
    const base = vectors?.getBigUint64(index * IOVEC_SIZE, true) ?? 0n;
    const length = vectors?.getBigUint64(index * IOVEC_SIZE + 8, true) ?? 0n;
    const tag = tagged?.getBigUint64(index * 8, true) ?? 0n;
    const empty = base === 0n && length === 0n;
    if (empty && tag !== 0n) throw new Fault(ERRNO.EINVAL);
    // At most a gigabyte.
    if (!empty && (base === 0n || length === 0n || length > 0x4000_0000n)) throw new Fault(ERRNO.EFAULT);
    if (!empty) host.span(host.address(base), Number(length), RIGHT.write);
    given.setBigUint64(index * 24, base, true);
    given.setBigUint64(index * 24 + 8, length, true);
    given.setBigUint64(index * 24 + 16, tag, true);
  }
  return new Uint8Array(given.buffer);
}

/** The most files and buffers one call registers: what a frame holds of them. */
const MAX_REGISTERED = 16384;

/** `io_uring_register(fd, opcode, arg, nr_args)`. */
export function ioUringRegister(host: ElfHost): number {
  const [asked, arg, count] = [host.uint(1), host.ptr(2), host.uint(3)];
  const opcode = (asked & ~USE_REGISTERED_RING) >>> 0;
  const fd = asked === opcode ? host.int(0) : RING_FD + host.uint(0);
  const tell = (what: number, value: number | bigint, given?: Uint8Array): number =>
    register(host, fd, what, value, given);
  /** After a call that changed what hosts remember of a ring. */
  const changed = (result: number): number => {
    host.rings.delete(fd);
    return result;
  };
  const none = arg === 0 && count === 0;
  // The descriptor is looked at before anything else is.
  if (opcode !== REGISTER.RING_FDS) tell(REGISTER.HOW_MANY, 0);
  switch (opcode) {
    case REGISTER.EVENTFD:
    case REGISTER.EVENTFD_ASYNC:
      return count === 1 ? tell(opcode, host.fields(arg, 4).getInt32(0, true)) : -ERRNO.EINVAL;
    case REGISTER.UNREGISTER_EVENTFD:
    case REGISTER.UNREGISTER_FILES:
    case REGISTER.ENABLE_RINGS:
      return none ? tell(opcode, 0) : -ERRNO.EINVAL;
    case REGISTER.UNREGISTER_BUFFERS:
      return none ? changed(tell(opcode, 0)) : -ERRNO.EINVAL;
    case REGISTER.PROBE:
      return probe(host, arg, count);
    case REGISTER.FILES:
      if (arg === 0 || count === 0) return -ERRNO.EINVAL;
      if (count > MAX_REGISTERED) return -ERRNO.EMFILE;
      return tell(REGISTER.FILES, 0, filesGiven(host, arg, count, 0));
    case REGISTER.BUFFERS:
      if (arg === 0 || count === 0 || count > MAX_REGISTERED) return -ERRNO.EINVAL;
      return changed(tell(REGISTER.BUFFERS, 0, buffersGiven(host, arg, count, 0)));
    case REGISTER.FILES2:
    case REGISTER.BUFFERS2: {
      // `struct io_uring_rsrc_register`: how many, whether they are all empty, and where they and their tags are.
      if (count !== 32) return -ERRNO.EINVAL;
      const fields = host.fields(arg, 32);
      const [many, flags] = [fields.getUint32(0, true), fields.getUint32(4, true)];
      const [data, tags] = [host.address(fields.getBigUint64(16, true)), host.address(fields.getBigUint64(24, true))];
      if (many === 0 || flags > 1 || fields.getBigUint64(8, true) !== 0n) return -ERRNO.EINVAL;
      if (many > MAX_REGISTERED) return opcode === REGISTER.FILES2 ? -ERRNO.EMFILE : -ERRNO.EINVAL;
      if (flags === 1 && data !== 0) return -ERRNO.EINVAL;
      if (flags === 0 && data === 0) return -ERRNO.EFAULT;
      if (opcode === REGISTER.FILES2) return tell(REGISTER.FILES, 0, filesGiven(host, data, many, tags));
      return changed(tell(REGISTER.BUFFERS, 0, buffersGiven(host, data, many, tags)));
    }
    case REGISTER.FILES_UPDATE: {
      // `struct io_uring_files_update`: from where on, and where the descriptors are.
      if (count === 0) return -ERRNO.EINVAL;
      const fields = host.fields(arg, 16);
      if (fields.getUint32(4, true) !== 0 || count > MAX_REGISTERED) return -ERRNO.EINVAL;
      const given = filesGiven(host, host.address(fields.getBigUint64(8, true)), count, 0);
      return tell(REGISTER.FILES_UPDATE, fields.getUint32(0, true), given);
    }
    case REGISTER.FILES_UPDATE2:
    case REGISTER.BUFFERS_UPDATE: {
      // `struct io_uring_rsrc_update2`.
      if (count !== 32) return -ERRNO.EINVAL;
      const fields = host.fields(arg, 32);
      const [from, many] = [fields.getUint32(0, true), fields.getUint32(24, true)];
      const [data, tags] = [host.address(fields.getBigUint64(8, true)), host.address(fields.getBigUint64(16, true))];
      if (many === 0 || many > MAX_REGISTERED) return -ERRNO.EINVAL;
      if (fields.getUint32(4, true) !== 0 || fields.getUint32(28, true) !== 0) return -ERRNO.EINVAL;
      if (opcode === REGISTER.FILES_UPDATE2)
        return tell(REGISTER.FILES_UPDATE, from, filesGiven(host, data, many, tags));
      return changed(tell(REGISTER.BUFFERS_UPDATE, from, buffersGiven(host, data, many, tags)));
    }
    case REGISTER.CLONE_BUFFERS: {
      // `struct io_uring_clone_buffers`: the ring they are of, which is a registered one with the flag.
      if (count !== 1) return -ERRNO.EINVAL;
      const fields = host.fields(arg, 32);
      const [source, flags] = [fields.getUint32(0, true), fields.getUint32(4, true)];
      if (flags > 1) return -ERRNO.EINVAL;
      for (let at = 8; at < 32; at += 4) if (fields.getUint32(at, true) !== 0) return -ERRNO.EINVAL;
      const from = flags === 1 ? RING_FD + source : source;
      const buffers = onRing(host, from, (ring) => fixedOf(host, from, ring));
      if (buffers.length === 0) return -ERRNO.ENXIO;
      const given = new BigUint64Array(buffers.flatMap(({ addr, length }) => [BigInt(addr), BigInt(length), 0n]));
      return changed(tell(REGISTER.BUFFERS, 0, new Uint8Array(given.buffer)));
    }
    case REGISTER.RESTRICTIONS: {
      // `struct io_uring_restriction`: what kind, and the operation or the flags.
      if (arg === 0 || count > 256) return -ERRNO.EINVAL;
      const fields = host.fields(arg, count * 16);
      const given = Uint8Array.from({ length: count * 2 }, (_, index) =>
        index % 2 === 0 ? Math.min(fields.getUint16(index * 8, true), 255) : fields.getUint8((index - 1) * 8 + 2)
      );
      return tell(opcode, 0, given);
    }
    case REGISTER.RING_FDS:
    case REGISTER.UNREGISTER_RING_FDS: {
      // `struct io_uring_rsrc_update`: the place, or -1 for any, and the descriptor.
      if (count === 0 || count > 16) return -ERRNO.EINVAL;
      const fields = host.fields(arg, count * 16, RIGHT.write);
      let did = 0;
      for (; did < count; did += 1) {
        const [place, ring] = [fields.getUint32(did * 16, true), fields.getUint32(did * 16 + 8, true)];
        const adds = opcode === REGISTER.RING_FDS;
        if (!adds) host.rings.delete(RING_FD + place);
        const result = errnoOf(() =>
          adds ? register(host, ring, REGISTER.ADD_RING, place) : tell(REGISTER.REMOVE_RING, place)
        );
        if (result < 0) return did > 0 ? did : result;
        if (adds) {
          host.rings.delete(RING_FD + result);
          fields.setUint32(did * 16, result, true);
        }
      }
      return did;
    }
    case REGISTER.PBUF_RING: {
      // `struct io_uring_buf_reg`.
      if (count !== 1) return -ERRNO.EINVAL;
      const fields = host.fields(arg, 40, RIGHT.write);
      const [entries, group, flags] = [
        fields.getUint32(8, true),
        fields.getUint16(12, true),
        fields.getUint16(14, true)
      ];
      let addr = host.address(fields.getBigUint64(0, true));
      // `IOU_PBUF_RING_MMAP`: the kernel's memory, which the program then maps.
      if (flags > 1 || (flags === 1) !== (addr === 0)) return addr === 0 && flags === 0 ? -ERRNO.EFAULT : -ERRNO.EINVAL;
      for (let at = 16; at < 40; at += 8) if (fields.getBigUint64(at, true) !== 0n) return -ERRNO.EINVAL;
      if (addr % PAGE !== 0 || entries === 0 || (entries & (entries - 1)) !== 0 || entries >= 65536)
        return -ERRNO.EINVAL;
      const size = pageUp(entries * BUF);
      if (flags === 0) host.span(addr, entries * BUF, RIGHT.write);
      else {
        addr = host.space.map(size) ?? 0;
        if (addr === 0) return -ERRNO.ENOMEM;
        host.space.protect(addr, size, PROT.read | PROT.write);
      }
      const given = new DataView(new ArrayBuffer(12));
      given.setBigUint64(0, BigInt(addr), true);
      given.setUint32(8, entries, true);
      const result = errnoOf(() => tell(opcode, group, new Uint8Array(given.buffer)));
      if (result < 0 && flags === 1) host.space.unmap(addr, size);
      return changed(result);
    }
    case REGISTER.UNREGISTER_PBUF_RING:
      return count === 1 ? changed(tell(opcode, host.fields(arg, 40).getUint16(12, true))) : -ERRNO.EINVAL;
    case REGISTER.PBUF_STATUS: {
      if (count !== 1) return -ERRNO.EINVAL;
      const fields = host.fields(arg, 40, RIGHT.write);
      for (let at = 8; at < 40; at += 4) if (fields.getUint32(at, true) !== 0) return -ERRNO.EINVAL;
      fields.setUint32(4, tell(opcode, fields.getUint32(0, true)), true);
      return 0;
    }
    case REGISTER.IOWQ_MAX_WORKERS: {
      // How many threads may wait for operations, of two kinds; the numbers before are written back.
      if (arg === 0 || count !== 2) return -ERRNO.EINVAL;
      const workers = host.fields(arg, 8, RIGHT.write);
      const before = tell(opcode, both(workers.getUint32(0, true), workers.getUint32(4, true)));
      workers.setUint32(0, before % 2 ** 32, true);
      workers.setUint32(4, Math.floor(before / 2 ** 32), true);
      return 0;
    }
    case REGISTER.IOWQ_AFF:
      // Where those threads run: there are none.
      if (arg === 0 || count === 0) return -ERRNO.EINVAL;
      host.span(arg, count, RIGHT.read);
      return 0;
    case REGISTER.UNREGISTER_IOWQ_AFF:
      return none ? 0 : -ERRNO.EINVAL;
    case REGISTER.FILE_ALLOC_RANGE: {
      const fields = host.fields(arg, 16);
      if (count !== 0 || fields.getBigUint64(8, true) !== 0n) return -ERRNO.EINVAL;
      return tell(opcode, both(fields.getUint32(0, true), fields.getUint32(4, true)));
    }
    case REGISTER.SYNC_CANCEL: {
      // `struct io_uring_sync_cancel_reg`. A cancel here is over at once, so its time does not matter.
      if (count !== 1) return -ERRNO.EINVAL;
      const fields = host.fields(arg, 64);
      const flags = fields.getUint32(12, true);
      if ((flags & ~0x3f) !== 0) return -ERRNO.EINVAL;
      const given = new Uint8Array(new Uint32Array([flags, fields.getUint32(8, true), fields.getUint8(32)]).buffer);
      return tell(opcode, fields.getBigInt64(0, true), given);
    }
    default:
      return -ERRNO.EINVAL;
  }
}

/** `IORING_REGISTER_PROBE`: which operations there are. */
function probe(host: ElfHost, arg: number, count: number): number {
  // `struct io_uring_probe`: the last operation, how many follow, and for each its number and whether it is supported.
  const last = Math.max(...OPS);
  const ops = Math.min(count, last + 1);
  const probe = host.fields(arg, 16 + count * 8, RIGHT.write);
  new Uint8Array(probe.buffer, probe.byteOffset, probe.byteLength).fill(0);
  probe.setUint8(0, last);
  probe.setUint8(1, ops);
  for (let op = 0; op < ops; op += 1) {
    probe.setUint8(16 + op * 8, op);
    probe.setUint16(16 + op * 8 + 2, OPS.has(op) ? 1 : 0, true);
  }
  return 0;
}
