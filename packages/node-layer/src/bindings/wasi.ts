// internalBinding('wasi'): Node's src/node_wasi.cc (argument checks, bounds, serialization) in front
// of deps/uvwasi ported over the kernel's syscalls. Paths are binary strings, one char per byte, so
// sandboxing works on the same bytes uvwasi sees; they turn back into bytes only at a syscall.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Path, Stat, Sys } from "../../../protocol/src/sys/index.ts";

import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";

const {
  open: O,
  at: AT,
  mode: S,
  dirent: DT,
  fcntl: F,
  seek: SEEK,
  poll: POLL,
  clock: CLOCK,
  signal: SIG
} = SYSCALL_FLAGS;
const PATH_MAX = 4096;
const NANOS = 1_000_000_000n;

/** wasi_types.h's errno values are the indices of this list. */
const WASI_ERRNO = [
  "ESUCCESS",
  "E2BIG",
  "EACCES",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "EAGAIN",
  "EALREADY",
  "EBADF",
  "EBADMSG",
  "EBUSY",
  "ECANCELED",
  "ECHILD",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EDEADLK",
  "EDESTADDRREQ",
  "EDOM",
  "EDQUOT",
  "EEXIST",
  "EFAULT",
  "EFBIG",
  "EHOSTUNREACH",
  "EIDRM",
  "EILSEQ",
  "EINPROGRESS",
  "EINTR",
  "EINVAL",
  "EIO",
  "EISCONN",
  "EISDIR",
  "ELOOP",
  "EMFILE",
  "EMLINK",
  "EMSGSIZE",
  "EMULTIHOP",
  "ENAMETOOLONG",
  "ENETDOWN",
  "ENETRESET",
  "ENETUNREACH",
  "ENFILE",
  "ENOBUFS",
  "ENODEV",
  "ENOENT",
  "ENOEXEC",
  "ENOLCK",
  "ENOLINK",
  "ENOMEM",
  "ENOMSG",
  "ENOPROTOOPT",
  "ENOSPC",
  "ENOSYS",
  "ENOTCONN",
  "ENOTDIR",
  "ENOTEMPTY",
  "ENOTRECOVERABLE",
  "ENOTSOCK",
  "ENOTSUP",
  "ENOTTY",
  "ENXIO",
  "EOVERFLOW",
  "EOWNERDEAD",
  "EPERM",
  "EPIPE",
  "EPROTO",
  "EPROTONOSUPPORT",
  "EPROTOTYPE",
  "ERANGE",
  "EROFS",
  "ESPIPE",
  "ESRCH",
  "ESTALE",
  "ETIMEDOUT",
  "ETXTBSY",
  "EXDEV",
  "ENOTCAPABLE"
] as const;
const E = Object.fromEntries(WASI_ERRNO.map((name, code) => [name, code])) as {
  readonly [K in (typeof WASI_ERRNO)[number]]: number;
};

/** uv_mapping.c's uvwasi__translate_uv_error: the libuv errors with a WASI twin; every other one is ENOSYS. */
const UV_MAPPED: readonly (typeof WASI_ERRNO)[number][] = [
  "E2BIG",
  "EACCES",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "EAGAIN",
  "EALREADY",
  "EBADF",
  "EBUSY",
  "ECANCELED",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EDESTADDRREQ",
  "EEXIST",
  "EFAULT",
  "EFBIG",
  "EHOSTUNREACH",
  "EINTR",
  "EINVAL",
  "EIO",
  "EISCONN",
  "EISDIR",
  "ELOOP",
  "EMFILE",
  "EMLINK",
  "EMSGSIZE",
  "ENAMETOOLONG",
  "ENETDOWN",
  "ENETUNREACH",
  "ENFILE",
  "ENOBUFS",
  "ENODEV",
  "ENOENT",
  "ENOMEM",
  "ENOPROTOOPT",
  "ENOSPC",
  "ENOSYS",
  "ENOTCONN",
  "ENOTDIR",
  "ENOTEMPTY",
  "ENOTSOCK",
  "ENOTSUP",
  "ENXIO",
  "EPERM",
  "EPIPE",
  "EPROTO",
  "EPROTONOSUPPORT",
  "EPROTOTYPE",
  "ERANGE",
  "EROFS",
  "ESPIPE",
  "ESRCH",
  "ETIMEDOUT",
  "ETXTBSY",
  "EXDEV"
];
const LINUX_ERRNO: Readonly<Record<string, number>> = ERRNO;
/** Linux errno to WASI errno; Linux spells ENOTSUP as EOPNOTSUPP. */
const FROM_LINUX = new Map<number, number>(
  UV_MAPPED.map((name) => [LINUX_ERRNO[name === "ENOTSUP" ? "EOPNOTSUPP" : name] ?? -1, E[name]])
);
const translate = (linux: number): number => FROM_LINUX.get(linux) ?? E.ENOSYS;

/** uvwasi_filetype_t. */
const FT = {
  UNKNOWN: 0,
  BLOCK_DEVICE: 1,
  CHARACTER_DEVICE: 2,
  DIRECTORY: 3,
  REGULAR_FILE: 4,
  SOCKET_DGRAM: 5,
  SOCKET_STREAM: 6,
  SYMBOLIC_LINK: 7
} as const;

/** uv_mapping.c's uvwasi__stat_to_filetype: FIFOs count as stream sockets. */
const FILETYPE_OF_MODE = new Map<number, number>([
  [S.S_IFREG, FT.REGULAR_FILE],
  [S.S_IFDIR, FT.DIRECTORY],
  [S.S_IFCHR, FT.CHARACTER_DEVICE],
  [S.S_IFLNK, FT.SYMBOLIC_LINK],
  [S.S_IFSOCK, FT.SOCKET_STREAM],
  [S.S_IFIFO, FT.SOCKET_STREAM],
  [S.S_IFBLK, FT.BLOCK_DEVICE]
]);
const filetypeOf = (mode: number): number => FILETYPE_OF_MODE.get(mode & S.S_IFMT) ?? FT.UNKNOWN;

/** uvwasi_fd_readdir's d_type, through libuv's uv_dirent_type_t; FIFOs are UNKNOWN there. */
const FILETYPE_OF_DIRENT = new Map<number, number>([
  [DT.DT_REG, FT.REGULAR_FILE],
  [DT.DT_DIR, FT.DIRECTORY],
  [DT.DT_SOCK, FT.SOCKET_STREAM],
  [DT.DT_LNK, FT.SYMBOLIC_LINK],
  [DT.DT_CHR, FT.CHARACTER_DEVICE],
  [DT.DT_BLK, FT.BLOCK_DEVICE]
]);

/**
 * Rights as wasi_rights.h's bits 0..29. Any requested bit above 29 folds into bit 30, which no
 * descriptor ever holds, so the masks and comparisons uvwasi does on u64 stay exact on int32.
 */
type Rights = number;
const R = {
  FD_DATASYNC: 1 << 0,
  FD_READ: 1 << 1,
  FD_SEEK: 1 << 2,
  FD_FDSTAT_SET_FLAGS: 1 << 3,
  FD_SYNC: 1 << 4,
  FD_TELL: 1 << 5,
  FD_WRITE: 1 << 6,
  FD_ADVISE: 1 << 7,
  FD_ALLOCATE: 1 << 8,
  PATH_CREATE_DIRECTORY: 1 << 9,
  PATH_CREATE_FILE: 1 << 10,
  PATH_LINK_SOURCE: 1 << 11,
  PATH_LINK_TARGET: 1 << 12,
  PATH_OPEN: 1 << 13,
  FD_READDIR: 1 << 14,
  PATH_READLINK: 1 << 15,
  PATH_RENAME_SOURCE: 1 << 16,
  PATH_RENAME_TARGET: 1 << 17,
  PATH_FILESTAT_GET: 1 << 18,
  PATH_FILESTAT_SET_SIZE: 1 << 19,
  PATH_FILESTAT_SET_TIMES: 1 << 20,
  FD_FILESTAT_GET: 1 << 21,
  FD_FILESTAT_SET_SIZE: 1 << 22,
  FD_FILESTAT_SET_TIMES: 1 << 23,
  PATH_SYMLINK: 1 << 24,
  PATH_REMOVE_DIRECTORY: 1 << 25,
  PATH_UNLINK_FILE: 1 << 26,
  POLL_FD_READWRITE: 1 << 27,
  SOCK_SHUTDOWN: 1 << 28,
  SOCK_ACCEPT: 1 << 29
} as const;
const RIGHTS_ALL = (1 << 30) - 1;
const REGULAR_FILE_BASE =
  R.FD_DATASYNC |
  R.FD_READ |
  R.FD_SEEK |
  R.FD_FDSTAT_SET_FLAGS |
  R.FD_SYNC |
  R.FD_TELL |
  R.FD_WRITE |
  R.FD_ADVISE |
  R.FD_ALLOCATE |
  R.FD_FILESTAT_GET |
  R.FD_FILESTAT_SET_SIZE |
  R.FD_FILESTAT_SET_TIMES |
  R.POLL_FD_READWRITE;
const DIRECTORY_BASE =
  R.FD_FDSTAT_SET_FLAGS |
  R.FD_SYNC |
  R.FD_ADVISE |
  R.PATH_CREATE_DIRECTORY |
  R.PATH_CREATE_FILE |
  R.PATH_LINK_SOURCE |
  R.PATH_LINK_TARGET |
  R.PATH_OPEN |
  R.FD_READDIR |
  R.PATH_READLINK |
  R.PATH_RENAME_SOURCE |
  R.PATH_RENAME_TARGET |
  R.PATH_FILESTAT_GET |
  R.PATH_FILESTAT_SET_SIZE |
  R.PATH_FILESTAT_SET_TIMES |
  R.FD_FILESTAT_GET |
  R.FD_FILESTAT_SET_TIMES |
  R.PATH_SYMLINK |
  R.PATH_UNLINK_FILE |
  R.PATH_REMOVE_DIRECTORY |
  R.POLL_FD_READWRITE;
const SOCKET_BASE =
  R.FD_READ |
  R.FD_FDSTAT_SET_FLAGS |
  R.FD_WRITE |
  R.FD_FILESTAT_GET |
  R.POLL_FD_READWRITE |
  R.SOCK_SHUTDOWN |
  R.SOCK_ACCEPT;
const TTY_BASE = R.FD_READ | R.FD_FDSTAT_SET_FLAGS | R.FD_WRITE | R.FD_FILESTAT_GET | R.POLL_FD_READWRITE;

/** wasi_rights.h's base and inheriting rights by file type; a character device that is a TTY gets TTY rights instead. */
const RIGHTS_BY_TYPE = new Map<number, readonly [Rights, Rights]>([
  [FT.REGULAR_FILE, [REGULAR_FILE_BASE, 0]],
  [FT.DIRECTORY, [DIRECTORY_BASE, DIRECTORY_BASE | REGULAR_FILE_BASE]],
  [FT.SOCKET_STREAM, [SOCKET_BASE, RIGHTS_ALL]],
  [FT.SOCKET_DGRAM, [SOCKET_BASE, RIGHTS_ALL]],
  [FT.CHARACTER_DEVICE, [RIGHTS_ALL, RIGHTS_ALL]],
  [FT.BLOCK_DEVICE, [RIGHTS_ALL, RIGHTS_ALL]]
]);

const rightsOf = (value: bigint): Rights => Number(value & 0x3fffffffn) | (value >> 30n === 0n ? 0 : 1 << 30);

const OFLAG = { CREAT: 1 << 0, DIRECTORY: 1 << 1, EXCL: 1 << 2, TRUNC: 1 << 3 } as const;
const FDFLAG = { APPEND: 1 << 0, DSYNC: 1 << 1, NONBLOCK: 1 << 2, RSYNC: 1 << 3, SYNC: 1 << 4 } as const;
const FST = { ATIM: 1 << 0, ATIM_NOW: 1 << 1, MTIM: 1 << 2, MTIM_NOW: 1 << 3 } as const;
const LOOKUP_SYMLINK_FOLLOW = 1;
const EVENTTYPE = { CLOCK: 0, FD_READ: 1, FD_WRITE: 2 } as const;
const SUBSCRIPTION_CLOCK_ABSTIME = 1;
const EVENT_FD_READWRITE_HANGUP = 1;
const SHUT_WR = 1 << 1;
const MAX_SYMLINK_FOLLOWS = 32;
const IOV_MAX = 1024;
const INT64_MAX = (1n << 63n) - 1n;
const SIZE = { iovec: 8, dirent: 24, fdstat: 24, filestat: 64, prestat: 8, event: 32, subscription: 48 } as const;

/** uv_mapping.c's uvwasi__translate_to_uv_signal; WASI signals it does not list are ENOSYS. */
const SIGNALS: readonly (number | undefined)[] = [
  undefined,
  SIG.SIGHUP,
  SIG.SIGINT,
  SIG.SIGQUIT,
  SIG.SIGILL,
  SIG.SIGTRAP,
  SIG.SIGABRT,
  SIG.SIGBUS,
  SIG.SIGFPE,
  SIG.SIGKILL,
  SIG.SIGUSR1,
  SIG.SIGSEGV,
  SIG.SIGUSR2,
  SIG.SIGPIPE,
  SIG.SIGALRM,
  SIG.SIGTERM,
  SIG.SIGCHLD,
  SIG.SIGCONT,
  SIG.SIGSTOP,
  SIG.SIGTSTP,
  SIG.SIGTTIN,
  SIG.SIGTTOU,
  SIG.SIGURG,
  SIG.SIGXCPU,
  SIG.SIGXFSZ,
  SIG.SIGVTALRM
];

/** A WASI errno raised inside an import; the import's boundary returns it. */
class WasiFault {
  readonly errno: number;
  constructor(errno: number) {
    this.errno = errno;
  }
}
const fail = (errno: number): never => {
  throw new WasiFault(errno);
};

// Binary strings: one char per byte, so path rules see bytes and non-UTF-8 names survive.
const encoder = new TextEncoder();
function binOf(bytes: Uint8Array): string {
  let out = "";
  for (let at = 0; at < bytes.length; at += 8192) out += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return out;
}
const binOfText = (text: string): string => binOf(encoder.encode(text));
const NON_ASCII = /[^\x00-\x7f]/;
/** A binary string as the kernel's Path: ASCII stays a string, anything else goes as its bytes. */
function pathOf(bin: string): Path {
  if (!NON_ASCII.test(bin)) return bin;
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// path_resolver.c, over binary strings.

/** uvwasi__normalize_path. */
function normalizePath(path: string): string {
  const absolute = path.startsWith("/");
  const segments = path.split("/");
  let out = "";
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] ?? "";
    if (segment === "") {
      if (out === "" && i < segments.length - 1 && absolute) out = "/";
    } else if (segment === ".") {
      continue;
    } else if (segment === "..") {
      const slash = out.lastIndexOf("/");
      const last = slash === -1 ? 0 : slash;
      if (out === "" || out === ".." || out.endsWith("/..")) {
        if (out !== "" && !out.endsWith("/")) out += "/";
        out += "..";
      } else {
        out = last === 0 && out.startsWith("/") ? "/" : out.slice(0, last);
      }
    } else {
      if (out !== "" && !out.endsWith("/")) out += "/";
      out += segment;
    }
  }
  if (out === "") out = absolute ? "/" : ".";
  if (path.endsWith("/") && !out.endsWith("/")) out += "/";
  return out;
}

/** uvwasi__is_path_sandboxed: a prefix check (not a component check, as upstream) plus the `..` rules. */
function isSandboxed(path: string, fdPath: string): boolean {
  if (fdPath.startsWith("/")) return path.startsWith(fdPath);
  if (fdPath === "." || fdPath === "./") return !(path === ".." || path.startsWith("../"));
  if (!path.startsWith(fdPath)) return false;
  let rest = path.slice(fdPath.length);
  if (rest.length < 2) return true;
  if (rest.startsWith("/")) rest = rest.slice(1);
  return !(rest === ".." || (rest.length > 2 && rest.startsWith("../")));
}

type FdEntry = {
  id: number;
  host: number;
  readonly type: number;
  /** The mapped path: a preopen's guest name, or the host path path_open resolved. */
  readonly path: string;
  readonly realPath: string;
  readonly normalized: string;
  base: Rights;
  inheriting: Rights;
  readonly preopen: boolean;
};

/**
 * uvwasi__resolve_path_to_host. `length` is the length uvwasi carries with the normalized path,
 * which for an absolute symlink target is the target's own length, not the normalized one.
 */
function toHost(fd: FdEntry, normalized: string, length: number): string {
  const fakeLength = fd.normalized === "." || fd.normalized === "./" ? 0 : fd.normalized.length;
  const strippedLength = length - fakeLength;
  const stripped = normalized.slice(fakeLength);
  let out = fd.realPath;
  if (strippedLength > 1 || (strippedLength === 1 && stripped[0] !== "/")) {
    if (stripped[0] !== "/") out += "/";
    out += stripped;
  }
  return out;
}

/** uvwasi's fd table: the lowest free slot wins, preopens are ordinary closable entries. */
class FdTable {
  readonly #slots: (FdEntry | undefined)[] = [];

  insert(entry: Omit<FdEntry, "id" | "normalized">): FdEntry {
    let id = this.#slots.indexOf(undefined);
    if (id === -1) id = this.#slots.length;
    const made: FdEntry = { ...entry, id, normalized: normalizePath(entry.path) };
    this.#slots[id] = made;
    return made;
  }

  /** uvwasi_fd_table_get: EBADF for no entry, ENOTCAPABLE when it lacks a requested right. */
  get(id: number, base: Rights, inheriting: Rights): FdEntry {
    const entry = this.#slots[id];
    if (entry === undefined) return fail(E.EBADF);
    if ((~entry.base & base) !== 0 || (~entry.inheriting & inheriting) !== 0) fail(E.ENOTCAPABLE);
    return entry;
  }

  /** Like get, but EBADF comes back as undefined (poll_oneoff keeps such subscriptions). */
  find(id: number): FdEntry | undefined {
    return this.#slots[id];
  }

  remove(id: number): void {
    this.#slots[id] = undefined;
    while (this.#slots.length > 0 && this.#slots[this.#slots.length - 1] === undefined) this.#slots.pop();
  }

  move(from: FdEntry, to: number): void {
    this.remove(from.id);
    from.id = to;
    this.#slots[to] = from;
  }
}

type View = { readonly u8: Uint8Array; readonly dv: DataView; readonly size: number };
type Kind = "u32" | "u64" | "s64";
type ArgOf<K extends Kind> = K extends "u32" ? number : bigint;
type ArgsOf<S extends readonly Kind[]> = { [I in keyof S]: S[I] extends Kind ? ArgOf<S[I]> : never };
type Import = {
  readonly sig: readonly Kind[];
  readonly run: (w: Wasi, ...args: (number | bigint)[]) => number | undefined;
};
const imp = <const S extends readonly Kind[]>(
  sig: S,
  run: (w: Wasi, ...args: ArgsOf<S>) => number | undefined
): Import => ({ sig, run: run as Import["run"] });

/** uvwasi_serdes_check_bounds. */
const inBounds = (offset: number, size: number, length: number): boolean => size > offset && length <= size - offset;

/** One `new _WASI(...)`: uvwasi_t's state plus node_wasi.cc's memory. */
class Wasi {
  readonly sys: Sys;
  readonly rt: Runtime;
  readonly clocks: Clocks;
  readonly fds = new FdTable();
  readonly argv: Uint8Array;
  readonly argvOffsets: readonly number[];
  readonly env: Uint8Array;
  readonly envOffsets: readonly number[];
  memory: WebAssembly.Memory | undefined;
  #buffer: ArrayBufferLike | undefined;
  #view: View | undefined;

  constructor(
    rt: Runtime,
    clocks: Clocks,
    args: readonly string[],
    env: readonly string[],
    preopens: readonly string[],
    stdio: readonly number[]
  ) {
    this.rt = rt;
    this.sys = rt.kernel.sys;
    this.clocks = clocks;
    [this.argv, this.argvOffsets] = packStrings(args);
    [this.env, this.envOffsets] = packStrings(env);
    ["<stdin>", "<stdout>", "<stderr>"].forEach((name, expected) => {
      const host = stdio[expected] ?? expected;
      const type = this.filetypeOfFd(host);
      const [base, inheriting] = this.rightsFor(host, O.O_RDWR, type);
      const entry = this.fds.insert({ host, type, path: name, realPath: name, base, inheriting, preopen: false });
      if (entry.id !== expected) fail(E.EBADF);
    });
    for (let i = 0; i + 1 < preopens.length; i += 2) {
      const real = this.realpath(binOfText(preopens[i + 1] ?? ""));
      const host = this.sys.openat(AT.AT_FDCWD, pathOf(real), O.O_RDONLY | O.O_CLOEXEC, 0o666);
      if (this.filetypeOfFd(host) !== FT.DIRECTORY) {
        this.sys.close(host);
        fail(E.ENOTDIR);
      }
      this.fds.insert({
        host,
        type: FT.DIRECTORY,
        path: binOfText(preopens[i] ?? ""),
        realPath: real,
        base: DIRECTORY_BASE,
        inheriting: DIRECTORY_BASE | REGULAR_FILE_BASE,
        preopen: true
      });
    }
  }

  /** The memory as of this call; a grow replaces the buffer, so views are rebuilt when it changes. */
  view(): View {
    const buffer = (this.memory as WebAssembly.Memory).buffer;
    if (buffer !== this.#buffer || this.#view === undefined) {
      this.#buffer = buffer;
      this.#view = { u8: new Uint8Array(buffer), dv: new DataView(buffer), size: buffer.byteLength };
    }
    return this.#view;
  }

  bounds(offset: number, length: number): void {
    if (!inBounds(offset, this.view().size, length)) fail(E.EOVERFLOW);
  }

  /** uvwasi_serdes_readv_iovec_t: [ptr, len, ptr, len, ...], each checked against the memory. */
  iovecs(at: number, count: number): number[] {
    const { dv, size } = this.view();
    const out: number[] = [];
    for (let i = 0; i < count; i += 1, at += SIZE.iovec) {
      const ptr = dv.getUint32(at, true);
      const length = dv.getUint32(at + 4, true);
      if (!inBounds(ptr, size, length)) fail(E.EOVERFLOW);
      out.push(ptr, length);
    }
    return out;
  }

  bin(ptr: number, length: number): string {
    return binOf(this.view().u8.subarray(ptr, ptr + length));
  }

  setU32(ptr: number, value: number): void {
    this.view().dv.setUint32(ptr, value >>> 0, true);
  }

  setU64(ptr: number, value: number | bigint): void {
    this.view().dv.setBigUint64(ptr, BigInt.asUintN(64, typeof value === "bigint" ? value : BigInt(value)), true);
  }

  /** uvwasi__get_filetype_by_fd. */
  filetypeOfFd(host: number): number {
    return filetypeOf(this.sys.fstat(host).st_mode);
  }

  /** uvwasi__get_rights. */
  rightsFor(host: number, flags: number, type: number): readonly [Rights, Rights] {
    if (type === FT.UNKNOWN) fail(E.EINVAL);
    let [base, inheriting] = RIGHTS_BY_TYPE.get(type) ?? [0, 0];
    if (type === FT.CHARACTER_DEVICE && this.isTty(host)) [base, inheriting] = [TTY_BASE, 0];
    const access = flags & O.O_ACCMODE;
    if (access === O.O_RDONLY) base &= ~R.FD_WRITE;
    else if (access === O.O_WRONLY) base &= ~R.FD_READ;
    return [base, inheriting];
  }

  isTty(host: number): boolean {
    try {
      this.sys.ioctl(host, "TCGETS");
      return true;
    } catch {
      return false;
    }
  }

  /** realpath(3), as uv_fs_realpath runs it for each preopen. */
  realpath(path: string): string {
    const absolute = path.startsWith("/") ? path : `${binOfText(this.sys.getcwd(PATH_MAX))}/${path}`;
    const pending = absolute.split("/").filter((part) => part !== "");
    const resolved: string[] = [];
    let links = 0;
    for (let part = pending.shift(); part !== undefined; part = pending.shift()) {
      if (part === ".") continue;
      if (part === "..") {
        resolved.pop();
        continue;
      }
      const candidate = `/${[...resolved, part].join("/")}`;
      if (
        (this.sys.newfstatat(AT.AT_FDCWD, pathOf(candidate), AT.AT_SYMLINK_NOFOLLOW).st_mode & S.S_IFMT) !==
        S.S_IFLNK
      ) {
        resolved.push(part);
        continue;
      }
      links += 1;
      if (links > 40) fail(E.ELOOP);
      const target = binOf(this.sys.readlinkat(AT.AT_FDCWD, pathOf(candidate), PATH_MAX));
      if (target.startsWith("/")) resolved.length = 0;
      pending.unshift(...target.split("/").filter((piece) => piece !== ""));
    }
    return `/${resolved.join("/")}`;
  }

  /** uvwasi__resolve_path: the host path for `path` (raw bytes from the guest) under `fd`. */
  resolve(fd: FdEntry, path: string, flags: number): string {
    if (path.startsWith("/")) fail(E.ENOTCAPABLE);
    let input = path;
    for (let follows = 0; ;) {
      // uvwasi requires the only NUL, if any, to be the last byte; an empty path fails the same check.
      if (input.length === 0 || input.slice(0, -1).includes("\0")) fail(E.EINVAL);
      if (input.endsWith("\0")) input = input.slice(0, -1);
      let normalized: string;
      let length: number;
      if (input.startsWith("/")) {
        normalized = normalizePath(input);
        length = input.length;
      } else {
        normalized = normalizePath(`${fd.normalized}/${input}`);
        length = normalized.length;
      }
      if (!isSandboxed(normalized, fd.normalized)) fail(E.ENOTCAPABLE);
      const host = toHost(fd, normalized, length);
      if ((flags & LOOKUP_SYMLINK_FOLLOW) === 0) return host;
      let target: string;
      try {
        target = binOf(this.sys.readlinkat(AT.AT_FDCWD, pathOf(host), PATH_MAX));
      } catch (error) {
        if (error instanceof SyscallError && (error.errno === ERRNO.EINVAL || error.errno === ERRNO.ENOENT))
          return host;
        throw error;
      }
      follows += 1;
      if (follows >= MAX_SYMLINK_FOLLOWS) fail(E.ELOOP);
      input = target.startsWith("/") ? target : `${normalized}/../${target}`;
    }
  }

  lstat(path: string): Stat {
    return this.sys.newfstatat(AT.AT_FDCWD, pathOf(path), AT.AT_SYMLINK_NOFOLLOW);
  }

  writeFilestat(ptr: number, st: Stat): void {
    const { dv } = this.view();
    dv.setBigUint64(ptr, BigInt.asUintN(64, st.st_dev), true);
    dv.setBigUint64(ptr + 8, BigInt.asUintN(64, st.st_ino), true);
    dv.setUint8(ptr + 16, filetypeOf(st.st_mode));
    this.setU64(ptr + 24, st.st_nlink);
    this.setU64(ptr + 32, st.st_size);
    this.setU64(ptr + 40, BigInt(st.st_atime) * NANOS + BigInt(st.st_atime_nsec));
    this.setU64(ptr + 48, BigInt(st.st_mtime) * NANOS + BigInt(st.st_mtime_nsec));
    this.setU64(ptr + 56, BigInt(st.st_ctime) * NANOS + BigInt(st.st_ctime_nsec));
  }

  /** uvwasi__get_filestat_set_times then uv_fs_futime/uv_fs_lutime: whole seconds, as libuv takes them. */
  setTimes(
    target: { readonly fd: number } | { readonly path: string },
    atim: bigint,
    mtim: bigint,
    flags: number
  ): void {
    let now = 0n;
    if ((flags & (FST.ATIM_NOW | FST.MTIM_NOW)) !== 0) now = this.clocks.realtime();
    let current: Stat | undefined;
    if ((flags & (FST.ATIM | FST.ATIM_NOW)) === 0 || (flags & (FST.MTIM | FST.MTIM_NOW)) === 0) {
      current = "fd" in target ? this.sys.fstat(target.fd) : this.lstat(target.path);
    }
    const pick = (nowFlag: number, setFlag: number, given: bigint, sec: number): number => {
      if ((flags & nowFlag) !== 0) return Number(now / NANOS);
      if ((flags & setFlag) !== 0) return Number(given / NANOS);
      return sec;
    };
    const atime = pick(FST.ATIM_NOW, FST.ATIM, atim, current?.st_atime ?? 0);
    const mtime = pick(FST.MTIM_NOW, FST.MTIM, mtim, current?.st_mtime ?? 0);
    const times = [
      { tv_sec: atime, tv_nsec: 0 },
      { tv_sec: mtime, tv_nsec: 0 }
    ] as const;
    if ("fd" in target) this.sys.utimensat(target.fd, null, times, 0);
    else this.sys.utimensat(AT.AT_FDCWD, pathOf(target.path), times, AT.AT_SYMLINK_NOFOLLOW);
  }

  /** uv_fs_read: one buffer is read/pread, more are readv/preadv, at most IOV_MAX of them. */
  readInto(host: number, iovs: readonly number[], offset: number): number {
    const count = Math.min(iovs.length / 2, IOV_MAX);
    if (count === 1) {
      const chunk = offset < 0 ? this.sys.read(host, iovs[1] ?? 0) : this.sys.pread64(host, iovs[1] ?? 0, offset);
      this.view().u8.set(chunk, iovs[0] ?? 0);
      return chunk.byteLength;
    }
    const lengths = Array.from({ length: count }, (_, i) => iovs[i * 2 + 1] ?? 0);
    const chunks = offset < 0 ? this.sys.readv(host, lengths) : this.sys.preadv(host, lengths, offset);
    const { u8 } = this.view();
    let total = 0;
    chunks.forEach((chunk, i) => {
      u8.set(chunk, iovs[i * 2] ?? 0);
      total += chunk.byteLength;
    });
    return total;
  }

  /** uv_fs_write, likewise. */
  writeFrom(host: number, iovs: readonly number[], offset: number): number {
    const count = Math.min(iovs.length / 2, IOV_MAX);
    const { u8 } = this.view();
    const slice = (i: number): Uint8Array => u8.subarray(iovs[i * 2] ?? 0, (iovs[i * 2] ?? 0) + (iovs[i * 2 + 1] ?? 0));
    if (count === 1) return offset < 0 ? this.sys.write(host, slice(0)) : this.sys.pwrite64(host, slice(0), offset);
    const buffers = Array.from({ length: count }, (_, i) => slice(i));
    return offset < 0 ? this.sys.writev(host, buffers) : this.sys.pwritev(host, buffers, offset);
  }
}

function packStrings(strings: readonly string[]): [Uint8Array, number[]] {
  const parts = strings.map((value) => encoder.encode(`${value}\0`));
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  const offsets: number[] = [];
  let at = 0;
  for (const part of parts) {
    offsets.push(at);
    out.set(part, at);
    at += part.byteLength;
  }
  return [out, offsets];
}

/** CLOCK_MONOTONIC and gettimeofday, read from the kernel once and advanced with the worker's clock, as process.hrtime is. */
type Clocks = { readonly monotonic: () => bigint; readonly realtime: () => bigint };
function clocksOf(rt: Runtime): Clocks {
  const { sys } = rt.kernel;
  const { clock } = rt.host;
  const mono = sys.clock_gettime(CLOCK.CLOCK_MONOTONIC);
  const monoOrigin = BigInt(mono.tv_sec) * NANOS + BigInt(mono.tv_nsec) - BigInt(Math.round(clock.now() * 1e6));
  const { tv } = sys.gettimeofday();
  const wallOriginUs = tv.tv_sec * 1e6 + tv.tv_usec - clock.now() * 1e3;
  return {
    monotonic: () => monoOrigin + BigInt(Math.round(clock.now() * 1e6)),
    // uvwasi's realtime is gettimeofday: microseconds.
    realtime: () => BigInt(Math.floor(wallOriginUs + clock.now() * 1e3)) * 1000n
  };
}

/** uvwasi_poll_oneoff over ppoll, returning the number of events written, keeping libuv's loop semantics: wait until every polled fd fired once, or the timer. */
function pollOneoff(w: Wasi, inPtr: number, outPtr: number, count: number): number {
  type FdEvent = {
    readonly fd: number;
    readonly userdata: bigint;
    readonly type: number;
    error: number;
    revents: number;
    readonly poll: Polled | undefined;
  };
  type Polled = { readonly host: number; readonly events: number; fired: boolean; owner: FdEvent | undefined };
  const { dv } = w.view();
  const events: FdEvent[] = [];
  const polled: Polled[] = [];
  let timeout: bigint | undefined;
  let timerUserdata = 0n;
  for (let i = 0; i < count; i += 1) {
    const at = inPtr + i * SIZE.subscription;
    const userdata = dv.getBigUint64(at, true);
    const type = dv.getUint8(at + 8);
    if (type === EVENTTYPE.CLOCK) {
      const given = dv.getBigUint64(at + 24, true);
      const flags = dv.getUint16(at + 40, true);
      const relative = flags === SUBSCRIPTION_CLOCK_ABSTIME ? BigInt.asUintN(64, given - w.clocks.realtime()) : given;
      if (timeout === undefined || relative < timeout) {
        timeout = relative;
        timerUserdata = userdata;
      }
      continue;
    }
    if (type !== EVENTTYPE.FD_READ && type !== EVENTTYPE.FD_WRITE) fail(E.EINVAL);
    const fd = dv.getUint32(at + 16, true);
    if (events.some((event) => event.poll !== undefined && event.fd === fd)) {
      // uvwasi shares the first subscription's poll handle for the same fd; only that one ever reports.
      events.push({ fd, userdata, type, error: E.ESUCCESS, revents: 0, poll: undefined });
      continue;
    }
    const rights = R.POLL_FD_READWRITE | (type === EVENTTYPE.FD_READ ? R.FD_READ : R.FD_WRITE);
    let entry: FdEntry | undefined;
    try {
      entry = w.fds.get(fd, rights, 0);
    } catch (error) {
      if (!(error instanceof WasiFault) || error.errno !== E.EBADF) throw error;
    }
    if (entry === undefined) {
      events.push({ fd, userdata, type, error: E.EBADF, revents: 0, poll: undefined });
      continue;
    }
    // uv_poll_init refuses what epoll cannot watch: regular files and directories (EPERM).
    const kind = w.sys.fstat(entry.host).st_mode & S.S_IFMT;
    if (kind === S.S_IFREG || kind === S.S_IFDIR) fail(E.EPERM);
    const poll: Polled = {
      host: entry.host,
      events: (type === EVENTTYPE.FD_READ ? POLL.POLLIN : POLL.POLLOUT) | POLL.POLLRDHUP,
      fired: false,
      owner: undefined
    };
    const event: FdEvent = { fd, userdata, type, error: E.ESUCCESS, revents: 0, poll };
    poll.owner = event;
    polled.push(poll);
    events.push(event);
  }

  // libuv's timer is in whole milliseconds; with fds it is unref'd, so it only bounds their wait.
  const ms = timeout === undefined ? undefined : timeout / 1_000_000n;
  const deadline =
    ms === undefined || ms > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : w.clocks.monotonic() + ms * 1_000_000n;
  let fired = 0;
  if (polled.length === 0) {
    if (events.length === 0 && deadline !== undefined) {
      const ns = deadline - w.clocks.monotonic();
      if (ns > 0n) w.sys.nanosleep({ tv_sec: Number(ns / NANOS), tv_nsec: Number(ns % NANOS) });
    } else if (events.length === 0 && ms !== undefined) {
      for (;;) w.sys.ppoll([], null, null);
    }
  }
  while (polled.some((poll) => !poll.fired)) {
    const waiting = polled.filter((poll) => !poll.fired);
    let wait: { tv_sec: number; tv_nsec: number } | null = null;
    if (deadline !== undefined) {
      const ns = deadline - w.clocks.monotonic();
      if (ns <= 0n) break;
      wait = { tv_sec: Number(ns / NANOS), tv_nsec: Number(ns % NANOS) };
    }
    const result = w.sys.ppoll(
      waiting.map(({ host, events: wanted }) => ({ fd: host, events: wanted, revents: 0 })),
      wait,
      null
    );
    if (result.ready === 0) break;
    result.fds.forEach((reply, i) => {
      const poll = waiting[i];
      if (poll === undefined || poll.owner === undefined) return;
      // uv__io_poll: keep what was asked plus ERR/HUP; a lone ERR or HUP stands for everything asked.
      let got = reply.revents & (poll.events | POLL.POLLERR | POLL.POLLHUP | POLL.POLLNVAL);
      if (got === POLL.POLLERR || got === POLL.POLLHUP || got === POLL.POLLNVAL) got |= poll.events;
      if (got === 0) return;
      poll.fired = true;
      fired += 1;
      if ((got & (POLL.POLLERR | POLL.POLLNVAL)) !== 0 && (got & POLL.POLLPRI) === 0) {
        poll.owner.error = E.EIO;
        return;
      }
      poll.owner.revents = got;
    });
  }

  const out = w.view().dv;
  for (let i = 0; i < count; i += 1) {
    const at = outPtr + i * SIZE.event;
    out.setBigUint64(at, 0n, true);
    out.setUint16(at + 8, 0, true);
    out.setUint8(at + 10, 0);
  }
  let written = 0;
  const put = (userdata: bigint, error: number, type: number, flags: number | undefined): void => {
    const at = outPtr + written * SIZE.event;
    out.setBigUint64(at, userdata, true);
    out.setUint16(at + 8, error, true);
    out.setUint8(at + 10, type);
    if (flags !== undefined) {
      out.setBigUint64(at + 16, 0n, true);
      out.setUint16(at + 24, flags, true);
    }
    written += 1;
  };
  if (fired === 0) {
    put(timerUserdata, E.ESUCCESS, EVENTTYPE.CLOCK, undefined);
    return written;
  }
  for (const event of events) {
    if (event.error !== E.ESUCCESS) put(event.userdata, event.error, event.type, 0);
    else if ((event.revents & POLL.POLLRDHUP) !== 0)
      put(event.userdata, E.ESUCCESS, event.type, EVENT_FD_READWRITE_HANGUP);
    else if ((event.revents & (POLL.POLLIN | POLL.POLLOUT)) !== 0) put(event.userdata, E.ESUCCESS, event.type, 0);
  }
  return written;
}

/** uvwasi_fd_readdir: reopens the directory each call and counts entries (without . and ..) as cookies, as libuv's readdir does. */
function readdir(w: Wasi, entry: FdEntry, bufPtr: number, bufLength: number, cookie: bigint): number {
  const dir = w.sys.openat(AT.AT_FDCWD, pathOf(entry.realPath), O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  try {
    let index = 0n;
    let used = 0;
    for (;;) {
      const batch = w.sys.getdents64(dir, 32768);
      if (batch.length === 0) return used;
      for (const dirent of batch) {
        if (dirent.d_name === "." || dirent.d_name === "..") continue;
        index += 1n;
        if (index <= cookie) continue;
        if (SIZE.dirent + used > bufLength) return bufLength;
        const name = encoder.encode(dirent.d_name);
        const { u8, dv } = w.view();
        const at = bufPtr + used;
        dv.setBigUint64(at, index, true);
        dv.setBigUint64(at + 8, 0n, true);
        dv.setUint32(at + 16, name.byteLength, true);
        dv.setUint8(at + 20, FILETYPE_OF_DIRENT.get(dirent.d_type) ?? FT.UNKNOWN);
        used += SIZE.dirent;
        const copied = Math.min(name.byteLength, bufLength - used);
        u8.set(name.subarray(0, copied), bufPtr + used);
        used += copied;
        if (bufLength - used === 0) return used;
      }
    }
  } finally {
    w.sys.close(dir);
  }
}

/** node_wasi.cc's ArgsGet and EnvironGet over uvwasi_args_get / uvwasi_environ_get. */
function stringsGet(w: Wasi, buf: Uint8Array, offsets: readonly number[], ptrs: number, bufPtr: number): number {
  w.bounds(bufPtr, buf.byteLength);
  w.bounds(ptrs, (offsets.length * 4) >>> 0);
  // node_wasi.cc passes an empty std::vector's data(), a null pointer, which uvwasi rejects.
  if (offsets.length === 0) return E.EINVAL;
  w.view().u8.set(buf, bufPtr);
  offsets.forEach((offset, i) => w.setU32(ptrs + i * 4, bufPtr + offset));
  return E.ESUCCESS;
}

function stringsSizesGet(
  w: Wasi,
  buf: Uint8Array,
  offsets: readonly number[],
  countPtr: number,
  sizePtr: number
): number {
  w.bounds(countPtr, 4);
  w.bounds(sizePtr, 4);
  w.setU32(countPtr, offsets.length);
  w.setU32(sizePtr, buf.byteLength);
  return E.ESUCCESS;
}

/** VALIDATE_FSTFLAGS_OR_RETURN. */
const badFstFlags = (flags: number): boolean =>
  (flags & ~(FST.ATIM | FST.ATIM_NOW | FST.MTIM | FST.MTIM_NOW)) !== 0 ||
  (flags & (FST.ATIM | FST.ATIM_NOW)) === (FST.ATIM | FST.ATIM_NOW) ||
  (flags & (FST.MTIM | FST.MTIM_NOW)) === (FST.MTIM | FST.MTIM_NOW);

/** Every import node_wasi.cc's InitializePreview1 registers, with its wasm parameter types. */
const IMPORTS: Readonly<Record<string, Import>> = {
  args_get: imp(["u32", "u32"], (w, argv, buf) => stringsGet(w, w.argv, w.argvOffsets, argv, buf)),
  args_sizes_get: imp(["u32", "u32"], (w, count, size) => stringsSizesGet(w, w.argv, w.argvOffsets, count, size)),
  environ_get: imp(["u32", "u32"], (w, env, buf) => stringsGet(w, w.env, w.envOffsets, env, buf)),
  environ_sizes_get: imp(["u32", "u32"], (w, count, size) => stringsSizesGet(w, w.env, w.envOffsets, count, size)),

  clock_res_get: imp(["u32", "u32"], (w, id, ptr) => {
    w.bounds(ptr, 8);
    if (id === CLOCK.CLOCK_REALTIME || id === CLOCK.CLOCK_MONOTONIC) w.setU64(ptr, 1);
    else if (id === CLOCK.CLOCK_PROCESS_CPUTIME_ID || id === CLOCK.CLOCK_THREAD_CPUTIME_ID) {
      let resolution = 1_000_000n;
      try {
        const ts = w.sys.clock_getres(id);
        resolution = BigInt(ts.tv_sec) * NANOS + BigInt(ts.tv_nsec);
      } catch (error) {
        if (!(error instanceof SyscallError)) throw error;
      }
      w.setU64(ptr, resolution);
    } else return E.EINVAL;
    return E.ESUCCESS;
  }),
  clock_time_get: imp(["u32", "u64", "u32"], (w, id, _precision, ptr) => {
    w.bounds(ptr, 8);
    if (id === CLOCK.CLOCK_MONOTONIC) w.setU64(ptr, w.clocks.monotonic());
    else if (id === CLOCK.CLOCK_REALTIME) w.setU64(ptr, w.clocks.realtime());
    else if (id === CLOCK.CLOCK_PROCESS_CPUTIME_ID || id === CLOCK.CLOCK_THREAD_CPUTIME_ID) {
      const ts = w.sys.clock_gettime(id);
      w.setU64(ptr, BigInt(ts.tv_sec) * NANOS + BigInt(ts.tv_nsec));
    } else return E.EINVAL;
    return E.ESUCCESS;
  }),

  fd_advise: imp(["u32", "u64", "u64", "u32"], (w, fd, _offset, _length, advice) => {
    if (advice > 5) return E.EINVAL;
    const entry = w.fds.get(fd, R.FD_ADVISE, 0);
    // The kernel has no fadvise64; the advice is only advice, so a non-directory succeeds.
    if ((w.sys.fstat(entry.host).st_mode & S.S_IFMT) === S.S_IFDIR) return E.EBADF;
    return E.ESUCCESS;
  }),
  fd_allocate: imp(["u32", "u64", "u64"], (w, fd, offset, length) => {
    const entry = w.fds.get(fd, R.FD_ALLOCATE, 0);
    // There is no fallocate syscall: uvwasi's non-POSIX path, fstat and grow with ftruncate.
    const end = Number(offset + length);
    if (w.sys.fstat(entry.host).st_size < end) w.sys.ftruncate(entry.host, end);
    return E.ESUCCESS;
  }),
  fd_close: imp(["u32"], (w, fd) => {
    const entry = w.fds.get(fd, 0, 0);
    w.sys.close(entry.host);
    w.fds.remove(fd);
    return E.ESUCCESS;
  }),
  fd_datasync: imp(["u32"], (w, fd) => {
    w.sys.fdatasync(w.fds.get(fd, R.FD_DATASYNC, 0).host);
    return E.ESUCCESS;
  }),
  fd_fdstat_get: imp(["u32", "u32"], (w, fd, ptr) => {
    w.bounds(ptr, SIZE.fdstat);
    const entry = w.fds.get(fd, 0, 0);
    // uvwasi reports fcntl(F_GETFL) as is, host O_* bits and all.
    const flags = w.sys.fcntl(entry.host, F.F_GETFL, 0);
    const { dv } = w.view();
    dv.setUint8(ptr, entry.type);
    dv.setUint16(ptr + 2, flags & 0xffff, true);
    w.setU64(ptr + 8, entry.base);
    w.setU64(ptr + 16, entry.inheriting);
    return E.ESUCCESS;
  }),
  fd_fdstat_set_flags: imp(["u32", "u32"], (w, fd, flags) => {
    const entry = w.fds.get(fd, R.FD_FDSTAT_SET_FLAGS, 0);
    let mapped = 0;
    if ((flags & FDFLAG.APPEND) !== 0) mapped |= O.O_APPEND;
    if ((flags & FDFLAG.DSYNC) !== 0) mapped |= O.O_DSYNC;
    if ((flags & FDFLAG.NONBLOCK) !== 0) mapped |= O.O_NONBLOCK;
    if ((flags & FDFLAG.RSYNC) !== 0) mapped |= O.O_RSYNC;
    if ((flags & FDFLAG.SYNC) !== 0) mapped |= O.O_SYNC;
    w.sys.fcntl(entry.host, F.F_SETFL, mapped);
    return E.ESUCCESS;
  }),
  fd_fdstat_set_rights: imp(["u32", "u64", "u64"], (w, fd, base, inheriting) => {
    const entry = w.fds.get(fd, 0, 0);
    const wantBase = rightsOf(base);
    const wantInheriting = rightsOf(inheriting);
    if ((wantBase & ~entry.base) !== 0 || (wantInheriting & ~entry.inheriting) !== 0) return E.ENOTCAPABLE;
    entry.base = wantBase;
    entry.inheriting = wantInheriting;
    return E.ESUCCESS;
  }),
  fd_filestat_get: imp(["u32", "u32"], (w, fd, ptr) => {
    w.bounds(ptr, SIZE.filestat);
    w.writeFilestat(ptr, w.sys.fstat(w.fds.get(fd, R.FD_FILESTAT_GET, 0).host));
    return E.ESUCCESS;
  }),
  fd_filestat_set_size: imp(["u32", "u64"], (w, fd, size) => {
    w.sys.ftruncate(w.fds.get(fd, R.FD_FILESTAT_SET_SIZE, 0).host, Number(BigInt.asIntN(64, size)));
    return E.ESUCCESS;
  }),
  fd_filestat_set_times: imp(["u32", "u64", "u64", "u32"], (w, fd, atim, mtim, flags) => {
    if (badFstFlags(flags)) return E.EINVAL;
    w.setTimes({ fd: w.fds.get(fd, R.FD_FILESTAT_SET_TIMES, 0).host }, atim, mtim, flags);
    return E.ESUCCESS;
  }),
  fd_pread: imp(["u32", "u32", "u32", "u64", "u32"], (w, fd, iovsPtr, iovsLength, offset, nreadPtr) => {
    w.bounds(iovsPtr, (iovsLength * SIZE.iovec) >>> 0);
    w.bounds(nreadPtr, 4);
    const iovs = w.iovecs(iovsPtr, iovsLength);
    if (offset > INT64_MAX) return E.EINVAL;
    const entry = w.fds.get(fd, R.FD_READ | R.FD_SEEK, 0);
    w.setU32(nreadPtr, iovsLength === 0 ? 0 : w.readInto(entry.host, iovs, Number(offset)));
    return E.ESUCCESS;
  }),
  fd_prestat_get: imp(["u32", "u32"], (w, fd, ptr) => {
    w.bounds(ptr, SIZE.prestat);
    const entry = w.fds.get(fd, 0, 0);
    if (!entry.preopen) return E.EINVAL;
    w.view().dv.setUint8(ptr, 0);
    w.setU32(ptr + 4, entry.path.length);
    return E.ESUCCESS;
  }),
  fd_prestat_dir_name: imp(["u32", "u32", "u32"], (w, fd, ptr, length) => {
    w.bounds(ptr, length);
    const entry = w.fds.get(fd, 0, 0);
    if (!entry.preopen) return E.EBADF;
    if (entry.path.length > length) return E.ENOBUFS;
    const { u8 } = w.view();
    for (let i = 0; i < entry.path.length; i += 1) u8[ptr + i] = entry.path.charCodeAt(i);
    return E.ESUCCESS;
  }),
  fd_pwrite: imp(["u32", "u32", "u32", "u64", "u32"], (w, fd, iovsPtr, iovsLength, offset, nwrittenPtr) => {
    w.bounds(iovsPtr, (iovsLength * SIZE.iovec) >>> 0);
    w.bounds(nwrittenPtr, 4);
    const iovs = w.iovecs(iovsPtr, iovsLength);
    if (offset > INT64_MAX) return E.EINVAL;
    const entry = w.fds.get(fd, R.FD_WRITE | R.FD_SEEK, 0);
    w.setU32(nwrittenPtr, iovsLength === 0 ? 0 : w.writeFrom(entry.host, iovs, Number(offset)));
    return E.ESUCCESS;
  }),
  fd_read: imp(["u32", "u32", "u32", "u32"], (w, fd, iovsPtr, iovsLength, nreadPtr) => {
    w.bounds(iovsPtr, (iovsLength * SIZE.iovec) >>> 0);
    w.bounds(nreadPtr, 4);
    const iovs = w.iovecs(iovsPtr, iovsLength);
    const entry = w.fds.get(fd, R.FD_READ, 0);
    w.setU32(nreadPtr, iovsLength === 0 ? 0 : w.readInto(entry.host, iovs, -1));
    return E.ESUCCESS;
  }),
  fd_readdir: imp(["u32", "u32", "u32", "u64", "u32"], (w, fd, bufPtr, bufLength, cookie, usedPtr) => {
    w.bounds(bufPtr, bufLength);
    w.bounds(usedPtr, 4);
    w.setU32(usedPtr, readdir(w, w.fds.get(fd, R.FD_READDIR, 0), bufPtr, bufLength, cookie));
    return E.ESUCCESS;
  }),
  fd_renumber: imp(["u32", "u32"], (w, from, to) => {
    if (from === to) return E.ESUCCESS;
    const source = w.fds.find(from);
    const target = w.fds.find(to);
    if (source === undefined || target === undefined) return E.EBADF;
    w.sys.close(target.host);
    w.fds.move(source, to);
    return E.ESUCCESS;
  }),
  fd_seek: imp(["u32", "s64", "u32", "u32"], (w, fd, offset, whence, ptr) => {
    w.bounds(ptr, 8);
    const entry = w.fds.get(fd, R.FD_SEEK, 0);
    const host = [SEEK.SEEK_SET, SEEK.SEEK_CUR, SEEK.SEEK_END][whence];
    if (host === undefined) return E.EINVAL;
    w.setU64(ptr, w.sys.lseek(entry.host, Number(offset), host));
    return E.ESUCCESS;
  }),
  fd_sync: imp(["u32"], (w, fd) => {
    w.sys.fsync(w.fds.get(fd, R.FD_SYNC, 0).host);
    return E.ESUCCESS;
  }),
  fd_tell: imp(["u32", "u32"], (w, fd, ptr) => {
    w.bounds(ptr, 8);
    w.setU64(ptr, w.sys.lseek(w.fds.get(fd, R.FD_TELL, 0).host, 0, SEEK.SEEK_CUR));
    return E.ESUCCESS;
  }),
  fd_write: imp(["u32", "u32", "u32", "u32"], (w, fd, iovsPtr, iovsLength, nwrittenPtr) => {
    w.bounds(iovsPtr, (iovsLength * SIZE.iovec) >>> 0);
    w.bounds(nwrittenPtr, 4);
    const iovs = w.iovecs(iovsPtr, iovsLength);
    const entry = w.fds.get(fd, R.FD_WRITE, 0);
    w.setU32(nwrittenPtr, iovsLength === 0 ? 0 : w.writeFrom(entry.host, iovs, -1));
    return E.ESUCCESS;
  }),

  path_create_directory: imp(["u32", "u32", "u32"], (w, fd, ptr, length) => {
    w.bounds(ptr, length);
    const entry = w.fds.get(fd, R.PATH_CREATE_DIRECTORY, 0);
    w.sys.mkdirat(AT.AT_FDCWD, pathOf(w.resolve(entry, w.bin(ptr, length), 0)), 0o777);
    return E.ESUCCESS;
  }),
  path_filestat_get: imp(["u32", "u32", "u32", "u32", "u32"], (w, fd, flags, ptr, length, bufPtr) => {
    w.bounds(ptr, length);
    w.bounds(bufPtr, SIZE.filestat);
    const entry = w.fds.get(fd, R.PATH_FILESTAT_GET, 0);
    w.writeFilestat(bufPtr, w.lstat(w.resolve(entry, w.bin(ptr, length), flags)));
    return E.ESUCCESS;
  }),
  path_filestat_set_times: imp(
    ["u32", "u32", "u32", "u32", "u64", "u64", "u32"],
    (w, fd, flags, ptr, length, atim, mtim, fstFlags) => {
      w.bounds(ptr, length);
      const entry = w.fds.get(fd, R.PATH_FILESTAT_SET_TIMES, 0);
      if (badFstFlags(fstFlags)) return E.EINVAL;
      w.setTimes({ path: w.resolve(entry, w.bin(ptr, length), flags) }, atim, mtim, fstFlags);
      return E.ESUCCESS;
    }
  ),
  path_link: imp(
    ["u32", "u32", "u32", "u32", "u32", "u32", "u32"],
    (w, oldFd, oldFlags, oldPtr, oldLength, newFd, newPtr, newLength) => {
      w.bounds(oldPtr, oldLength);
      w.bounds(newPtr, newLength);
      const [source, target] =
        oldFd === newFd
          ? [w.fds.get(oldFd, R.PATH_LINK_SOURCE | R.PATH_LINK_TARGET, 0), undefined]
          : [w.fds.get(oldFd, R.PATH_LINK_SOURCE, 0), w.fds.get(newFd, R.PATH_LINK_TARGET, 0)];
      const from = w.resolve(source, w.bin(oldPtr, oldLength), oldFlags);
      const to = w.resolve(target ?? source, w.bin(newPtr, newLength), 0);
      w.sys.linkat(AT.AT_FDCWD, pathOf(from), AT.AT_FDCWD, pathOf(to), 0);
      return E.ESUCCESS;
    }
  ),
  path_open: imp(
    ["u32", "u32", "u32", "u32", "u32", "u64", "u64", "u32", "u32"],
    (w, dirfd, dirflags, ptr, length, oflags, rightsBase, rightsInheriting, fdflags, fdPtr) => {
      w.bounds(ptr, length);
      w.bounds(fdPtr, 4);
      oflags &= 0xffff;
      fdflags &= 0xffff;
      const base = rightsOf(rightsBase);
      const inheriting = rightsOf(rightsInheriting);
      const read = (base & (R.FD_READ | R.FD_READDIR)) !== 0;
      const write = (base & (R.FD_DATASYNC | R.FD_WRITE | R.FD_ALLOCATE | R.FD_FILESTAT_SET_SIZE)) !== 0;
      let flags = write ? (read ? O.O_RDWR : O.O_WRONLY) : O.O_RDONLY;
      let neededBase = R.PATH_OPEN;
      let neededInheriting = base | inheriting;
      if ((oflags & OFLAG.CREAT) !== 0) {
        flags |= O.O_CREAT;
        neededBase |= R.PATH_CREATE_FILE;
      }
      if ((oflags & OFLAG.DIRECTORY) !== 0) flags |= O.O_DIRECTORY;
      if ((oflags & OFLAG.EXCL) !== 0) flags |= O.O_EXCL;
      if ((oflags & OFLAG.TRUNC) !== 0) {
        flags |= O.O_TRUNC;
        neededBase |= R.PATH_FILESTAT_SET_SIZE;
      }
      if ((fdflags & FDFLAG.APPEND) !== 0) flags |= O.O_APPEND;
      if ((fdflags & FDFLAG.DSYNC) !== 0) {
        flags |= O.O_DSYNC;
        neededInheriting |= R.FD_DATASYNC;
      }
      if ((fdflags & FDFLAG.NONBLOCK) !== 0) flags |= O.O_NONBLOCK;
      if ((fdflags & FDFLAG.RSYNC) !== 0) {
        flags |= O.O_RSYNC;
        neededInheriting |= R.FD_SYNC;
      }
      if ((fdflags & FDFLAG.SYNC) !== 0) {
        flags |= O.O_SYNC;
        neededInheriting |= R.FD_SYNC;
      }
      if (write && (flags & (O.O_APPEND | O.O_TRUNC)) === 0) neededInheriting |= R.FD_SEEK;
      const dir = w.fds.get(dirfd, neededBase, neededInheriting);
      const resolved = w.resolve(dir, w.bin(ptr, length), dirflags);
      const host = w.sys.openat(AT.AT_FDCWD, pathOf(resolved), flags | O.O_CLOEXEC, 0o666);
      try {
        const type = w.filetypeOfFd(host);
        if (type !== FT.DIRECTORY && ((oflags & OFLAG.DIRECTORY) !== 0 || resolved.endsWith("/"))) fail(E.ENOTDIR);
        const [maxBase, maxInheriting] = w.rightsFor(host, flags, type);
        const entry = w.fds.insert({
          host,
          type,
          path: resolved,
          realPath: resolved,
          base: base & maxBase,
          inheriting: inheriting & maxInheriting,
          preopen: false
        });
        w.setU32(fdPtr, entry.id);
      } catch (error) {
        w.sys.close(host);
        throw error;
      }
      return E.ESUCCESS;
    }
  ),
  path_readlink: imp(["u32", "u32", "u32", "u32", "u32", "u32"], (w, fd, ptr, length, bufPtr, bufLength, usedPtr) => {
    w.bounds(ptr, length);
    w.bounds(bufPtr, bufLength);
    w.bounds(usedPtr, 4);
    const entry = w.fds.get(fd, R.PATH_READLINK, 0);
    const target = w.sys.readlinkat(AT.AT_FDCWD, pathOf(w.resolve(entry, w.bin(ptr, length), 0)), PATH_MAX);
    const nul = target.indexOf(0);
    const size = Math.min(nul === -1 ? target.byteLength : nul, bufLength);
    if (size >= bufLength) return E.ENOBUFS;
    const { u8 } = w.view();
    u8.set(target.subarray(0, size), bufPtr);
    u8[bufPtr + size] = 0;
    w.setU32(usedPtr, size);
    return E.ESUCCESS;
  }),
  path_remove_directory: imp(["u32", "u32", "u32"], (w, fd, ptr, length) => {
    w.bounds(ptr, length);
    const entry = w.fds.get(fd, R.PATH_REMOVE_DIRECTORY, 0);
    w.sys.unlinkat(AT.AT_FDCWD, pathOf(w.resolve(entry, w.bin(ptr, length), 0)), AT.AT_REMOVEDIR);
    return E.ESUCCESS;
  }),
  path_rename: imp(
    ["u32", "u32", "u32", "u32", "u32", "u32"],
    (w, oldFd, oldPtr, oldLength, newFd, newPtr, newLength) => {
      w.bounds(oldPtr, oldLength);
      w.bounds(newPtr, newLength);
      const [source, target] =
        oldFd === newFd
          ? [w.fds.get(oldFd, R.PATH_RENAME_SOURCE | R.PATH_RENAME_TARGET, 0), undefined]
          : [w.fds.get(oldFd, R.PATH_RENAME_SOURCE, 0), w.fds.get(newFd, R.PATH_RENAME_TARGET, 0)];
      const from = w.resolve(source, w.bin(oldPtr, oldLength), 0);
      const to = w.resolve(target ?? source, w.bin(newPtr, newLength), 0);
      w.sys.renameat2(AT.AT_FDCWD, pathOf(from), AT.AT_FDCWD, pathOf(to), 0);
      return E.ESUCCESS;
    }
  ),
  path_symlink: imp(["u32", "u32", "u32", "u32", "u32"], (w, oldPtr, oldLength, fd, newPtr, newLength) => {
    w.bounds(oldPtr, oldLength);
    w.bounds(newPtr, newLength);
    const entry = w.fds.get(fd, R.PATH_SYMLINK, 0);
    const old = w.bin(oldPtr, oldLength);
    if (old.startsWith("/")) return E.EPERM;
    w.resolve(entry, old, 0);
    const link = w.resolve(entry, w.bin(newPtr, newLength), 0);
    const nul = old.indexOf("\0");
    w.sys.symlinkat(pathOf(nul === -1 ? old : old.slice(0, nul)), AT.AT_FDCWD, pathOf(link));
    return E.ESUCCESS;
  }),
  path_unlink_file: imp(["u32", "u32", "u32"], (w, fd, ptr, length) => {
    w.bounds(ptr, length);
    const entry = w.fds.get(fd, R.PATH_UNLINK_FILE, 0);
    w.sys.unlinkat(AT.AT_FDCWD, pathOf(w.resolve(entry, w.bin(ptr, length), 0)), 0);
    return E.ESUCCESS;
  }),

  poll_oneoff: imp(["u32", "u32", "u32", "u32"], (w, inPtr, outPtr, count, neventsPtr) => {
    w.bounds(inPtr, (count * SIZE.subscription) >>> 0);
    w.bounds(outPtr, (count * SIZE.event) >>> 0);
    w.bounds(neventsPtr, 4);
    if (count === 0) return E.EINVAL;
    w.setU32(neventsPtr, pollOneoff(w, inPtr, outPtr, count));
    return E.ESUCCESS;
  }),
  proc_exit: imp(["u32"], (w, code) => w.rt.exit(code & 0xff)),
  proc_raise: imp(["u32"], (w, sig) => {
    const host = SIGNALS[sig];
    if (host === undefined) return E.ENOSYS;
    w.sys.kill(w.sys.getpid(), host);
    return E.ESUCCESS;
  }),
  random_get: imp(["u32", "u32"], (w, ptr, length) => {
    w.bounds(ptr, length);
    for (let done = 0; done < length;) {
      const chunk = w.sys.getrandom(Math.min(length - done, 65536), 0);
      w.view().u8.set(chunk, ptr + done);
      done += chunk.byteLength;
    }
    return E.ESUCCESS;
  }),
  // The kernel has no sched_yield; a worker has nothing to yield to inside a synchronous call.
  sched_yield: imp([], () => E.ESUCCESS),

  // Node never preopens sockets, so no descriptor here is a uvwasi socket. uvwasi's checks run as
  // upstream; where it would then use the missing socket handle, this answers ENOTSOCK.
  sock_accept: imp(["u32", "u32", "u32"], (w, sock, flags) => {
    if ((flags & ~FDFLAG.NONBLOCK) !== 0) return E.ENOTSUP;
    w.fds.get(sock, SOCKET_BASE, 0);
    return E.ENOTSOCK;
  }),
  sock_recv: imp(
    ["u32", "u32", "u32", "u32", "u32", "u32"],
    (w, sock, dataPtr, dataLength, flags, lengthPtr, flagsPtr) => {
      w.bounds(dataPtr, (dataLength * SIZE.iovec) >>> 0);
      w.bounds(lengthPtr, 4);
      w.bounds(flagsPtr, 4);
      w.iovecs(dataPtr, dataLength);
      if (dataLength === 0) return E.EINVAL;
      if (flags !== 0) return E.ENOTSUP;
      w.fds.get(sock, SOCKET_BASE, 0);
      return E.ENOTSOCK;
    }
  ),
  sock_send: imp(["u32", "u32", "u32", "u32", "u32"], (w, sock, dataPtr, dataLength, flags, lengthPtr) => {
    w.bounds(dataPtr, (dataLength * SIZE.iovec) >>> 0);
    w.bounds(lengthPtr, 4);
    w.iovecs(dataPtr, dataLength);
    if (dataLength === 0 || flags !== 0) return E.EINVAL;
    w.fds.get(sock, SOCKET_BASE, 0);
    return E.ENOTSOCK;
  }),
  sock_shutdown: imp(["u32", "u32"], (w, sock, how) => {
    if ((how & ~SHUT_WR) !== 0) return E.ENOTSUP;
    w.fds.get(sock, SOCKET_BASE, 0);
    return E.ENOTSOCK;
  })
};

/** node_wasi.cc's slow-path ConvertType: a u32 is a number (wasm's i32 arrives signed, read as unsigned, as the fast path does), a u64/s64 is a BigInt. */
function convert(kind: Kind, value: unknown): number | bigint | undefined {
  if (kind === "u32")
    return typeof value === "number" && Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff
      ? value >>> 0
      : undefined;
  if (typeof value !== "bigint") return undefined;
  return kind === "u64" ? BigInt.asUintN(64, value) : BigInt.asIntN(64, value);
}

/** node_errors.h's THROW_ERR_*: the plain constructor's error with a `code`; these codes are not in lib's internal/errors. */
const nativeError = (Make: ErrorConstructor, code: string, message: string): Error =>
  Object.assign(new Make(message), { code });

export function wasiBinding(rt: Runtime): BindingObject {
  const STATE = Symbol("wasi");
  let clocks: Clocks | undefined;
  class WASI {
    constructor(args: string[], env: string[], preopens: string[], stdio: number[]) {
      let state: Wasi;
      try {
        state = new Wasi(rt, (clocks ??= clocksOf(rt)), args, env, preopens, stdio);
      } catch (error) {
        const errno =
          error instanceof WasiFault ? error.errno : error instanceof SyscallError ? translate(error.errno) : undefined;
        if (errno === undefined) throw error;
        // WASIException: "<code>, uvwasi_init" with errno, code and syscall.
        const code = `UVWASI_${WASI_ERRNO[errno] ?? "UNKNOWN_ERROR"}`;
        throw Object.assign(new Error(`${code}, uvwasi_init`), { errno, code, syscall: "uvwasi_init" });
      }
      Object.defineProperty(this, STATE, { value: state });
      // An instance method in node_wasi.cc, so an own enumerable property that lib/wasi.js can delete.
      Object.defineProperty(this, "_setMemory", {
        enumerable: true,
        configurable: true,
        writable: true,
        value: function _setMemory(memory: unknown): void {
          if (!(memory instanceof WebAssembly.Memory)) {
            throw nativeError(
              TypeError,
              "ERR_INVALID_ARG_TYPE",
              '"instance.exports.memory" property must be a WebAssembly.Memory object'
            );
          }
          state.memory = memory;
        }
      });
    }
  }

  for (const [name, { sig, run }] of Object.entries(IMPORTS)) {
    const method = function (this: unknown, ...args: unknown[]): number | undefined {
      if (args.length !== sig.length) return E.EINVAL;
      const values: (number | bigint)[] = [];
      for (let i = 0; i < sig.length; i += 1) {
        const value = convert(sig[i] as Kind, args[i]);
        if (value === undefined) return E.EINVAL;
        values.push(value);
      }
      const state: unknown = Reflect.get(Object(this), STATE);
      if (!(state instanceof Wasi)) return undefined;
      if (state.memory === undefined)
        throw nativeError(Error, "ERR_WASI_NOT_STARTED", "wasi.start() has not been called");
      try {
        return run(state, ...values);
      } catch (error) {
        if (error instanceof WasiFault) return error.errno;
        if (error instanceof SyscallError) return translate(error.errno);
        throw error;
      }
    };
    Object.defineProperty(method, "name", { value: name });
    Object.defineProperty(method, "length", { value: sig.length });
    // C++ prototype methods are enumerable; lib/wasi.js binds every enumerable member of the instance.
    Object.defineProperty(WASI.prototype, name, {
      value: method,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return { WASI };
}
