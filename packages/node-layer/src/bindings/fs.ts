// fs and fs_dir over the kernel's file syscalls. Every call is a blocking syscall on the `sync`
// slot; the callback and promise forms deliver their result as a later loop callback, as libuv's
// threadpool would.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Path, Statx } from "../../../protocol/src/sys/index.ts";

import { isCallable } from "../builtins.ts";
import { FS_CONSTANTS } from "../generated/node-data.ts";
import type { BindingObject } from "../registry.ts";
import { notImplemented } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { FIRST_READ, READ_CHUNK, readWholeFile } from "../kernel.ts";
import { bytesOf, decodeBytes, encodingNamed } from "./buffer.ts";
import { statWatcherClass } from "./fs-event.ts";
import { CpError, codeError, cpOperations, errnoException } from "./fs-cp.ts";
import type { CpFailure, CpOptions } from "./fs-cp.ts";
import { AsyncWrap, asResource, requestWrap } from "./async-wrap.ts";
import { STREAM_STATE, UV_EOF, streamContext } from "./stream-handle.ts";
import { PIPE_SOURCE } from "./stream-pipe.ts";
import type { PipeSource } from "./stream-pipe.ts";

const { open: O, at: AT, mode: S, dirent: DT, statx: STATX, epoll: EPOLL } = SYSCALL_FLAGS;
const IOV_MAX = SYSCALL_FLAGS.limits.UIO_MAXIOV;

export const STAT_FIELDS = 18;
const STATX_WANTED = STATX.STATX_BASIC_STATS | STATX.STATX_BTIME;
const PATH_MAX = 4096;

/** linux_dirent64.d_type to libuv's uv_dirent_type_t. */
const DIRENT_TYPE: ReadonlyMap<number, number> = new Map([
  [DT.DT_UNKNOWN, FS_CONSTANTS["UV_DIRENT_UNKNOWN"] ?? 0],
  [DT.DT_REG, FS_CONSTANTS["UV_DIRENT_FILE"] ?? 1],
  [DT.DT_DIR, FS_CONSTANTS["UV_DIRENT_DIR"] ?? 2],
  [DT.DT_LNK, FS_CONSTANTS["UV_DIRENT_LINK"] ?? 3],
  [DT.DT_FIFO, FS_CONSTANTS["UV_DIRENT_FIFO"] ?? 4],
  [DT.DT_SOCK, FS_CONSTANTS["UV_DIRENT_SOCKET"] ?? 5],
  [DT.DT_CHR, FS_CONSTANTS["UV_DIRENT_CHAR"] ?? 6],
  [DT.DT_BLK, FS_CONSTANTS["UV_DIRENT_BLOCK"] ?? 7]
]);

/** The JS object Node passes as the last argument of an asynchronous fs call. */
type FsRequest = { oncomplete?: (...args: unknown[]) => unknown; readonly bigint?: boolean };
type Request = FsRequest | symbol | undefined;

type FsFailure = {
  readonly errno: number;
  readonly syscall: string;
  readonly path?: Path | undefined;
  readonly dest?: Path | undefined;
};

class FsError extends Error {
  readonly failure: FsFailure;
  constructor(failure: FsFailure) {
    super(`${failure.syscall} failed with errno ${failure.errno}`);
    this.failure = failure;
  }
}

// ignoreBOM: Node hands back a leading BOM in file contents, as Buffer#toString does.
const text = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();
const pathText = (path: Path): string => (typeof path === "string" ? path : text.decode(path));

/** Wraps the syscalls one fs operation makes so a failure carries Node's syscall name and paths. */
function op<T>(syscall: string, path: Path | undefined, run: () => T, dest?: Path): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof SyscallError) throw new FsError({ errno: error.errno, syscall, path, dest });
    throw error;
  }
}

/** node::UVException: the error lib/ throws for a failed libuv request. */
function uvExceptionOf(rt: Runtime): (failure: FsFailure) => Error {
  return (failure) => {
    const errors = Object(requireBuiltin(rt, "internal/errors"));
    const UVException: unknown = Reflect.get(errors, "UVException");
    if (!isCallable(UVException)) return new Error(`${failure.syscall} failed: errno ${failure.errno}`);
    const made: unknown = Reflect.construct(UVException, [
      {
        errno: -failure.errno,
        syscall: failure.syscall,
        path: failure.path === undefined ? undefined : pathText(failure.path),
        dest: failure.dest === undefined ? undefined : pathText(failure.dest)
      }
    ]);
    return made instanceof Error ? made : new Error(String(made));
  };
}

/** Settles one fs call in the form Node asked for: return or throw, callback, or promise. */
function settler(rt: Runtime, kUsePromises: symbol): <T>(request: Request, run: () => T) => T | Promise<T> | undefined {
  const { loop } = rt;
  const uvException = uvExceptionOf(rt);

  /** Settles one call in the form Node asked for: throw or return, callback, or promise. */
  return function settle<T>(request: Request, run: () => T): T | Promise<T> | undefined {
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: run() };
    } catch (error) {
      outcome = { ok: false, error: error instanceof FsError ? uvException(error.failure) : error };
    }
    if (request === undefined) {
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    }
    if (request === kUsePromises) {
      const settled = Promise.withResolvers<T>();
      // FSReqPromise: made by this call, in the caller's frame.
      const resource = requestWrap();
      loop.post(() =>
        loop.callback(resource, () => {
          if (outcome.ok) settled.resolve(outcome.value);
          else settled.reject(outcome.error);
        })
      );
      return settled.promise;
    }
    if (typeof request === "object") {
      loop.post(() =>
        loop.callback(asResource(request), () => {
          const oncomplete = request.oncomplete;
          if (oncomplete === undefined) return;
          if (!outcome.ok) oncomplete.call(request, outcome.error);
          else if (outcome.value === undefined) oncomplete.call(request, null);
          else oncomplete.call(request, null, outcome.value);
        })
      );
    }
    return undefined;
  };
}

/** node::Buffer::New and StringBytes::Encode for the binding's results. */
function pathEncoding(rt: Runtime) {
  /** A Node Buffer over `bytes`, as node::Buffer::New hands file contents to JS. */
  const toBuffer = (bytes: Uint8Array): unknown => {
    const Buffer: unknown = Reflect.get(Object(requireBuiltin(rt, "buffer")), "Buffer");
    const from: unknown = Reflect.get(Object(Buffer), "from");
    return isCallable(from) ? Reflect.apply(from, Buffer, [bytes.buffer, bytes.byteOffset, bytes.byteLength]) : bytes;
  };
  /** StringBytes::Encode of a path's bytes in the encoding lib/ asked for (ParseEncoding: UTF8 by default). */
  const encodePath = (name: string | Uint8Array, encoding: unknown): unknown => {
    const named = typeof encoding === "string" ? encodingNamed(encoding) : "utf8";
    if (named === "utf8" && typeof name === "string") return name;
    const bytes = typeof name === "string" ? encoder.encode(name) : name;
    return named === "buffer" ? toBuffer(bytes.slice()) : decodeBytes(bytes, named);
  };
  return { toBuffer, encodePath };
}

/** strcmp: byte order, as uv_fs_scandir sorts. */
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

/** Reads a directory to its end: names (and their bytes) and uv_dirent types, in getdents order. */
function readEntries(sys: Runtime["kernel"]["sys"], fd: number): { name: string; raw: Uint8Array; type: number }[] {
  const entries: { name: string; raw: Uint8Array; type: number }[] = [];
  for (;;) {
    const batch = sys.getdents64(fd, 32768);
    if (batch.length === 0) break;
    for (const entry of batch) {
      if (entry.d_name === "." || entry.d_name === "..") continue;
      entries.push({ name: entry.d_name, raw: entry.d_name_bytes, type: DIRENT_TYPE.get(entry.d_type) ?? 0 });
    }
  }
  return entries;
}

const promisesSymbol = (rt: Runtime): symbol =>
  rt.perIsolateSymbols["fs_use_promises_symbol"] ?? Symbol("fs_use_promises_symbol");

export function fsBinding(rt: Runtime): BindingObject {
  const { sys } = rt.kernel;
  const { loop } = rt;
  /** Node 24's lib/fs.js leaves descriptor checks to the binding (node_file.cc GetValidatedFd). */
  const fdArg = (fd: unknown): number => {
    const validateInt32: unknown = Reflect.get(Object(requireBuiltin(rt, "internal/validators")), "validateInt32");
    if (isCallable(validateInt32)) validateInt32(fd, "fd", 0);
    return Number(fd);
  };
  /** A member whose C++ starts with GetValidatedFd(args[0]). */
  const validFd =
    <A extends unknown[], R>(run: (fd: number, ...rest: A) => R) =>
    (fd: unknown, ...rest: A): R =>
      run(fdArg(fd), ...rest);
  const kUsePromises = promisesSymbol(rt);
  const settle = settler(rt, kUsePromises);
  const statValues = new Float64Array(STAT_FIELDS * 2);
  const bigintStatValues = new BigInt64Array(STAT_FIELDS * 2);
  const statFsValues = new Float64Array(7);
  const bigintStatFsValues = new BigInt64Array(7);

  const bigintOf = (request: Request, useBigint: boolean): boolean =>
    typeof request === "object" ? request.bigint === true : useBigint;

  const { toBuffer, encodePath } = pathEncoding(rt);

  /** Fills Node's 18 stat fields from statx: dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks, then four timestamps. */
  function packStat(st: Statx, into: Float64Array | BigInt64Array, offset = 0): Float64Array | BigInt64Array {
    const fields = [
      st.stx_dev_major * 256 + st.stx_dev_minor,
      st.stx_mode,
      st.stx_nlink,
      st.stx_uid,
      st.stx_gid,
      st.stx_rdev_major * 256 + st.stx_rdev_minor,
      st.stx_blksize,
      Number(st.stx_ino),
      Number(st.stx_size),
      Number(st.stx_blocks),
      st.stx_atime_sec,
      st.stx_atime_nsec,
      st.stx_mtime_sec,
      st.stx_mtime_nsec,
      st.stx_ctime_sec,
      st.stx_ctime_nsec,
      st.stx_btime_sec,
      st.stx_btime_nsec
    ];
    fields.forEach((value, index) => {
      if (into instanceof BigInt64Array) into[offset + index] = BigInt(value);
      else into[offset + index] = value;
    });
    return into;
  }

  const statResult = (request: Request, useBigint: boolean, st: Statx): Float64Array | BigInt64Array => {
    const big = bigintOf(request, useBigint);
    if (request === undefined) return packStat(st, big ? bigintStatValues : statValues);
    return packStat(st, big ? new BigInt64Array(STAT_FIELDS) : new Float64Array(STAT_FIELDS));
  };

  const statPath = (path: Path, follow: boolean): Statx =>
    sys.statx(AT.AT_FDCWD, path, follow ? 0 : AT.AT_SYMLINK_NOFOLLOW, STATX_WANTED);
  const statFd = (fd: number): Statx => sys.statx(fd, "", AT.AT_EMPTY_PATH, STATX_WANTED);

  /**
   * Stat and LStat. With throwIfNoEntry false, a missing entry gives undefined: ENOENT or ENOTDIR for
   * stat, ENOENT only for sync lstat; async lstat ignores the flag (AfterStat).
   */
  function stat(syscall: string, follow: boolean) {
    const missing = (errno: number, request: Request): boolean =>
      errno === 2 || (errno === 20 && (follow || request !== undefined));
    return (path: Path, useBigint: boolean, request: Request, throwIfNoEntry?: unknown): unknown => {
      const tolerate = throwIfNoEntry === false && (follow || request === undefined);
      return settle(request, () => {
        try {
          return statResult(request, useBigint, statPath(path, follow));
        } catch (error) {
          if (tolerate && error instanceof SyscallError && missing(error.errno, request)) return undefined;
          return op(syscall, path, () => {
            throw error;
          });
        }
      });
    };
  }

  /**
   * An asynchronous read of a pipe or socket waits off the event loop, as libuv's threadpool read
   * does: the loop watches the descriptor and reads once it is readable (data, EOF or an error), so
   * timers and other callbacks run meanwhile. Reading at once blocked the whole process until data
   * came: esbuild-wasm's service reads its stdin with `fs.read` while its Go timers must fire, and
   * hung. Reads on one descriptor stay in call order. Other files, positional reads, synchronous
   * calls, and a descriptor a stream handle already watches (one watcher per descriptor) read at once.
   */
  const waitingReads = new Map<number, (() => void)[]>();
  function whenReadable<T>(
    fd: number,
    position: unknown,
    request: Request,
    read: () => T | Promise<T> | undefined
  ): T | Promise<T> | undefined {
    const queued = waitingReads.get(fd);
    if (queued === undefined) {
      if (request === undefined || positionOf(position) !== null || loop.watching(fd)) return read();
      let kind: number;
      try {
        kind = sys.fstat(fd).st_mode & S.S_IFMT;
      } catch {
        return read();
      }
      if (kind !== S.S_IFIFO && kind !== S.S_IFSOCK) return read();
    }
    const result = request === kUsePromises ? Promise.withResolvers<T>() : undefined;
    const run = (): void => {
      const outcome = read();
      if (result !== undefined) Promise.resolve(outcome as T | Promise<T>).then(result.resolve, result.reject);
    };
    const handle = {};
    loop.ref(handle);
    const start = (): void =>
      loop.watch(fd, EPOLL.EPOLLIN, () => {
        loop.unwatch(fd);
        loop.unref(handle);
        const rest = waitingReads.get(fd) ?? [];
        rest.shift();
        run();
        if (rest.length === 0) waitingReads.delete(fd);
        else rest[0]?.();
      });
    if (queued === undefined) {
      waitingReads.set(fd, [start]);
      start();
    } else queued.push(start);
    return result?.promise;
  }

  /** Reads to EOF, sizing each request by what fstat says is left (see FIRST_READ). */
  function readAll(fd: number): Uint8Array {
    const chunks: Uint8Array[] = [];
    let total = 0;
    const size = sys.fstat(fd).st_size;
    for (;;) {
      const chunk = sys.read(fd, size > total ? Math.min(size - total, READ_CHUNK) : FIRST_READ);
      if (chunk.byteLength === 0) break;
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out;
  }

  function readFileBytes(path: Path | number, flags: number): Uint8Array {
    if (typeof path === "number") return op("read", undefined, () => readAll(path));
    if ((flags & ~O.O_CLOEXEC) === O.O_RDONLY) return op("open", path, () => readWholeFile(sys, path));
    const fd = op("open", path, () => sys.openat(AT.AT_FDCWD, path, flags | O.O_CLOEXEC, 0o666));
    try {
      return op("read", undefined, () => readAll(fd));
    } finally {
      sys.close(fd);
    }
  }

  function writeAll(fd: number, bytes: Uint8Array, position: number | null): number {
    let done = 0;
    while (done < bytes.byteLength) {
      const part = bytes.subarray(done);
      done += position === null ? sys.write(fd, part) : sys.pwrite64(fd, part, position + done);
    }
    return done;
  }

  const positionOf = (position: unknown): number | null => {
    if (position === null || position === undefined) return null;
    const value = typeof position === "bigint" ? Number(position) : Number(position);
    return value < 0 ? null : value;
  };

  function listDirectory(path: Path): { names: string[]; raw: Uint8Array[]; types: number[] } {
    const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
    try {
      // libuv's uv_fs_scandir sorts with strcmp.
      const entries = readEntries(sys, fd).sort((a, b) => compareBytes(a.raw, b.raw));
      return {
        names: entries.map((entry) => entry.name),
        raw: entries.map((entry) => entry.raw),
        types: entries.map((entry) => entry.type)
      };
    } finally {
      sys.close(fd);
    }
  }

  function mkdirp(path: string, mode: number): string | undefined {
    try {
      sys.mkdirat(AT.AT_FDCWD, path, mode);
      return path;
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      if (error.errno === 17) {
        const existing = sys.newfstatat(AT.AT_FDCWD, path, 0);
        if ((existing.st_mode & S.S_IFMT) === S.S_IFDIR) return undefined;
        throw error;
      }
      if (error.errno !== 2) throw error;
      const parent = path.replace(/\/+[^/]+\/*$/, "") || "/";
      if (parent === path) throw error;
      const first = mkdirp(parent, mode);
      sys.mkdirat(AT.AT_FDCWD, path, mode);
      return first ?? path;
    }
  }

  function realpath(path: string): string {
    const absolute = path.startsWith("/") ? path : `${sys.getcwd(PATH_MAX)}/${path}`;
    const pending = absolute.split("/").filter((part) => part !== "");
    const resolved: string[] = [];
    let links = 0;
    while (pending.length > 0) {
      const part = pending.shift() ?? "";
      if (part === ".") continue;
      if (part === "..") {
        resolved.pop();
        continue;
      }
      const candidate = `/${[...resolved, part].join("/")}`;
      const st = sys.newfstatat(AT.AT_FDCWD, candidate, AT.AT_SYMLINK_NOFOLLOW);
      if ((st.st_mode & S.S_IFMT) !== S.S_IFLNK) {
        resolved.push(part);
        continue;
      }
      links += 1;
      if (links > 40) throw new SyscallError(78, 40);
      const target = text.decode(sys.readlinkat(AT.AT_FDCWD, candidate, PATH_MAX));
      if (target.startsWith("/")) resolved.length = 0;
      pending.unshift(...target.split("/").filter((piece) => piece !== ""));
    }
    return `/${resolved.join("/")}`;
  }

  function removeTree(path: string): void {
    const st = sys.newfstatat(AT.AT_FDCWD, path, AT.AT_SYMLINK_NOFOLLOW);
    if ((st.st_mode & S.S_IFMT) !== S.S_IFDIR) {
      sys.unlinkat(AT.AT_FDCWD, path, 0);
      return;
    }
    for (const name of listDirectory(path).names) removeTree(`${path}/${name}`);
    sys.unlinkat(AT.AT_FDCWD, path, AT.AT_REMOVEDIR);
  }

  /** uv_fs_copyfile: the data, then the source's mode; `exclusive` is COPYFILE_EXCL. Throws SyscallError. */
  function copyData(source: Path, dest: Path, exclusive: boolean): void {
    const from = sys.openat(AT.AT_FDCWD, source, O.O_RDONLY | O.O_CLOEXEC, 0);
    try {
      const st = sys.fstat(from);
      const to = sys.openat(
        AT.AT_FDCWD,
        dest,
        O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC | (exclusive ? O.O_EXCL : 0),
        st.st_mode & 0o7777
      );
      try {
        for (;;) {
          const chunk = sys.read(from, Math.max(FIRST_READ, Math.min(st.st_size, READ_CHUNK)));
          if (chunk.byteLength === 0) break;
          writeAll(to, chunk, null);
        }
        sys.fchmod(to, st.st_mode & 0o7777);
      } finally {
        sys.close(to);
      }
    } finally {
      sys.close(from);
    }
  }

  const copyFile = (source: Path, dest: Path, mode: number): void =>
    op("copyfile", source, () => copyData(source, dest, (mode & (FS_CONSTANTS["COPYFILE_EXCL"] ?? 1)) !== 0), dest);

  const TEMP_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  function mkdtemp(prefix: string): string {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const suffix = Array.from(sys.getrandom(6, 0), (byte) => TEMP_CHARS[byte % TEMP_CHARS.length]).join("");
      const path = `${prefix}${suffix}`;
      try {
        sys.mkdirat(AT.AT_FDCWD, path, 0o700);
        return path;
      } catch (error) {
        if (!(error instanceof SyscallError) || error.errno !== 17) throw error;
      }
    }
    throw new SyscallError(34, 17);
  }

  /** uv_fs_mkstemp: the template's six X's replaced until an O_EXCL open succeeds. */
  function mkstemp(prefix: string): readonly [string, number] {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const suffix = Array.from(sys.getrandom(6, 0), (byte) => TEMP_CHARS[byte % TEMP_CHARS.length]).join("");
      const path = `${prefix}${suffix}`;
      try {
        return [path, sys.openat(AT.AT_FDCWD, path, O.O_RDWR | O.O_CREAT | O.O_EXCL | O.O_CLOEXEC, 0o600)];
      } catch (error) {
        if (!(error instanceof SyscallError) || error.errno !== 17) throw error;
      }
    }
    throw new SyscallError(257, 17);
  }

  /** One directory of a recursive readdir: node_file.cc's ScannedDirectory. */
  type ScannedDirectory = { readonly relative: string; readonly names: string[]; readonly types: number[] };
  /** AppendPathComponent: a separator unless `base` already ends in one. */
  const appendComponent = (base: string, name: string): string =>
    name === "" ? base : base === "" ? name : base.endsWith("/") ? `${base}${name}` : `${base}/${name}`;
  const UV_DIRENT_UNKNOWN = FS_CONSTANTS["UV_DIRENT_UNKNOWN"] ?? 0;
  const UV_DIRENT_DIR = FS_CONSTANTS["UV_DIRENT_DIR"] ?? 2;
  const UV_DIRENT_LINK = FS_CONSTANTS["UV_DIRENT_LINK"] ?? 3;
  /** DirentTypeFromMode: on Linux d_type is the S_IFMT bits shifted down. */
  const direntTypeOfMode = (mode: number): number => DIRENT_TYPE.get((mode & S.S_IFMT) >> 12) ?? UV_DIRENT_UNKNOWN;

  /**
   * RecursiveReadDir: every directory under `root` in breadth-first order, each one's entries as
   * uv_fs_scandir reports them; links to directories are followed. A directory that cannot be read
   * fails the walk with scandir and its path.
   */
  function walkTree(root: string): ScannedDirectory[] {
    const dirs: ScannedDirectory[] = [{ relative: "", names: [], types: [] }];
    for (let next = 0; next < dirs.length; next += 1) {
      const dir = dirs[next];
      if (dir === undefined) break;
      const path = appendComponent(root, dir.relative);
      const { names, types } = op("scandir", path, () => listDirectory(path));
      names.forEach((name, index) => {
        let type = types[index] ?? UV_DIRENT_UNKNOWN;
        let isDir = false;
        if (type === UV_DIRENT_UNKNOWN || type === UV_DIRENT_LINK) {
          const child = appendComponent(path, name);
          try {
            if (type === UV_DIRENT_UNKNOWN)
              type = direntTypeOfMode(sys.newfstatat(AT.AT_FDCWD, child, AT.AT_SYMLINK_NOFOLLOW).st_mode);
            if (type === UV_DIRENT_LINK)
              isDir = (sys.newfstatat(AT.AT_FDCWD, child, 0).st_mode & S.S_IFMT) === S.S_IFDIR;
          } catch (error) {
            if (!(error instanceof SyscallError)) throw error;
          }
        }
        if (type === UV_DIRENT_DIR) isDir = true;
        dir.names.push(name);
        dir.types.push(type);
        if (isDir) dirs.push({ relative: appendComponent(dir.relative, name), names: [], types: [] });
      });
    }
    return dirs;
  }

  /**
   * MarshalRecursiveReadDir: relative paths without types; with types [names, Uint8Array types,
   * Uint32Array counts, relative dirs], the types and (4-byte aligned) counts in one ArrayBuffer.
   */
  function marshalTree(dirs: readonly ScannedDirectory[], encoding: unknown, withTypes: boolean): unknown {
    const names: unknown[] = [];
    const types: number[] = [];
    const counts: number[] = [];
    const relatives: unknown[] = [];
    for (const dir of dirs) {
      dir.names.forEach((name, index) => {
        names.push(encodePath(withTypes ? name : appendComponent(dir.relative, name), encoding));
        types.push(dir.types[index] ?? UV_DIRENT_UNKNOWN);
      });
      if (!withTypes) continue;
      counts.push(dir.names.length);
      relatives.push(encodePath(dir.relative, encoding));
    }
    if (!withTypes) return names;
    const countsOffset = (types.length + 3) & ~3;
    const memory = new ArrayBuffer(countsOffset + counts.length * 4);
    const typeView = new Uint8Array(memory, 0, types.length);
    typeView.set(types);
    const countView = new Uint32Array(memory, countsOffset, counts.length);
    countView.set(counts);
    return [names, typeView, countView, relatives];
  }

  const timespec = (seconds: number) => {
    const whole = Math.floor(seconds);
    return { tv_sec: whole, tv_nsec: Math.round((seconds - whole) * 1e9) };
  };
  const times = (atime: number, mtime: number) => [timespec(atime), timespec(mtime)] as const;

  class FSReqCallback extends AsyncWrap {
    oncomplete: ((...args: unknown[]) => unknown) | undefined = undefined;
    context: unknown = undefined;
    readonly bigint: boolean;
    constructor(bigint?: boolean) {
      super();
      this.bigint = bigint === true;
    }
    /** CancelFSReq: the request has already run on the blocking slot; lib/ ignores what it reports after an abort. */
    cancel(): void {}
  }

  const streamBaseState = streamContext(rt).state;

  /**
   * FileHandle: an open descriptor for fs/promises, and a StreamBase a StreamPipe reads from (http2's
   * respondWithFile): `length` bytes from `offset` (-1: the file position, everything), read in
   * 64 KiB chunks as libuv requests complete, one per loop turn.
   */
  class FileHandle extends AsyncWrap {
    #fd: number;
    #offset: number;
    #length: number;
    #reading = false;
    #scheduled = false;
    #onRead: ((nread: number, bytes: Uint8Array | undefined) => void) | undefined;
    onread: unknown = undefined;
    readonly isStreamBase = true;

    constructor(fd: number, offset?: number, length?: number) {
      super();
      this.#fd = fd;
      this.#offset = typeof offset === "number" ? offset : -1;
      this.#length = typeof length === "number" ? length : -1;
    }
    get fd(): number {
      return this.#fd;
    }

    readonly [PIPE_SOURCE]: PipeSource = {
      start: (onRead) => {
        this.#onRead = onRead;
        this.#reading = true;
        this.#schedule();
      },
      stop: () => {
        this.#reading = false;
      },
      passRead: (nread) => {
        const onread = this.onread;
        if (!isCallable(onread)) return;
        loop.callback(this, () => {
          streamBaseState[STREAM_STATE.kReadBytesOrError] = nread;
          streamBaseState[STREAM_STATE.kArrayBufferOffset] = 0;
          Reflect.apply(onread, this, [undefined]);
        });
      }
    };

    #schedule(): void {
      if (this.#scheduled) return;
      this.#scheduled = true;
      loop.post(() => {
        this.#scheduled = false;
        this.#readChunk();
      });
    }

    /** FileHandle::ReadStart's uv_fs_read and its callback. */
    #readChunk(): void {
      const deliver = this.#onRead;
      if (!this.#reading || deliver === undefined) return;
      if (this.#fd < 0 || this.#length === 0) return deliver(UV_EOF, undefined);
      const size = this.#length >= 0 && this.#length <= 65536 ? this.#length : 65536;
      let bytes: Uint8Array;
      try {
        bytes = this.#offset >= 0 ? sys.pread64(this.#fd, size, this.#offset) : sys.read(this.#fd, size);
      } catch (error) {
        if (error instanceof SyscallError) return deliver(-error.errno, undefined);
        throw error;
      }
      if (bytes.byteLength === 0) return deliver(UV_EOF, undefined);
      if (this.#length >= 0) this.#length -= bytes.byteLength;
      if (this.#offset >= 0) this.#offset += bytes.byteLength;
      deliver(bytes.byteLength, bytes);
      if (this.#reading) this.#schedule();
    }
    getAsyncId(): number {
      return -1;
    }
    close(): unknown {
      const fd = this.#fd;
      this.#fd = -1;
      return settle(kUsePromises, () => op("close", undefined, () => sys.close(fd)));
    }
    /** FileHandle::CloseSync: a no-op once closed; a failed close throws UVException(close). */
    closeSync(): void {
      const fd = this.#fd;
      if (fd < 0) return;
      this.#fd = -1;
      settle(undefined, () => op("close", undefined, () => sys.close(fd)));
    }
    releaseFD(): number {
      const fd = this.#fd;
      this.#fd = -1;
      return fd;
    }
  }

  const uvException = uvExceptionOf(rt);
  /** A job's result reaches `ondone` as the threadpool's after-work callback would: a later loop callback. */
  const finishJob = (job: AsyncWrap & { ondone: unknown }, args: readonly unknown[]): void => {
    loop.post(() =>
      loop.callback(job, () => {
        const ondone = job.ondone;
        if (isCallable(ondone)) Reflect.apply(ondone, job, args);
      })
    );
  };
  const failureOf = (error: unknown, syscall: string, path?: Path): FsFailure => {
    if (error instanceof SyscallError) return { errno: error.errno, syscall, path };
    throw error;
  };
  const closeQuietly = (fd: number): void => {
    try {
      sys.close(fd);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
  };

  /** Reads up to `size` bytes, stopping early at EOF (the size fstat announced). */
  function readUpTo(fd: number, size: number): Uint8Array {
    const out = new Uint8Array(size);
    let length = 0;
    while (length < size) {
      const chunk = sys.read(fd, Math.min(size - length, READ_CHUNK));
      if (chunk.byteLength === 0) break;
      out.set(chunk, length);
      length += chunk.byteLength;
    }
    return out.subarray(0, length);
  }

  /**
   * ReadFileJob: open + fstat + read + close in one request. `ondone(err, buffer, fd, size, closeErr)`:
   * an error (open, fstat or read, with the path); or, for a file over `limit` or not a regular file,
   * the open fd and its size for lib/'s chunked reader; or the contents, with closeErr if only close failed.
   */
  class ReadFileJob extends AsyncWrap {
    ondone: unknown = undefined;
    context: unknown = undefined;
    readonly #path: Path;
    readonly #flags: number;
    readonly #limit: number;
    #scheduled = false;

    constructor(path: Path, flags: number, limit: number, _trackFd?: boolean) {
      super();
      this.#path = path;
      this.#flags = flags;
      this.#limit = limit < 0 ? 0 : limit;
    }

    /** Schedules the job; returns the permission error the layer never has (no permission model). */
    run(): undefined {
      if (this.#scheduled) throw new Error("ReadFileJob.run() called twice");
      this.#scheduled = true;
      finishJob(this, this.#work());
      return undefined;
    }

    #work(): unknown[] {
      const path = this.#path;
      const result: unknown[] = [null, undefined, -1, undefined, undefined];
      let fd: number;
      try {
        fd = sys.openat(AT.AT_FDCWD, path, this.#flags | O.O_CLOEXEC, 0o666);
      } catch (error) {
        result[0] = uvException(failureOf(error, "open", path));
        return result;
      }
      let st;
      try {
        st = sys.fstat(fd);
      } catch (error) {
        closeQuietly(fd);
        result[0] = uvException(failureOf(error, "fstat", path));
        return result;
      }
      const regular = (st.st_mode & S.S_IFMT) === S.S_IFREG;
      const size = regular ? st.st_size : 0;
      if (size > this.#limit || !regular) {
        result[2] = fd;
        result[3] = size;
        return result;
      }
      let bytes: Uint8Array | undefined;
      let failure: FsFailure | undefined;
      try {
        // A regular file of size 0 (procfs) grows until EOF.
        bytes = size > 0 ? readUpTo(fd, size) : readAll(fd);
      } catch (error) {
        failure = failureOf(error, "read", path);
      }
      let closeFailure: FsFailure | undefined;
      try {
        sys.close(fd);
      } catch (error) {
        closeFailure = failureOf(error, "close");
      }
      if (failure !== undefined || bytes === undefined) {
        result[0] = uvException(failure ?? { errno: 5, syscall: "read", path });
        return result;
      }
      result[1] = toBuffer(bytes);
      if (closeFailure !== undefined) result[4] = uvException(closeFailure);
      return result;
    }
  }

  /** WriteFileJob: open + write all + close in one request; `ondone(err)`, the path only on a failed open. */
  class WriteFileJob extends AsyncWrap {
    ondone: unknown = undefined;
    readonly #path: Path;
    readonly #flags: number;
    readonly #mode: number;
    readonly #data: Uint8Array;
    #scheduled = false;

    constructor(path: Path, flags: number, mode: number, data: ArrayBufferView) {
      super();
      this.#path = path;
      this.#flags = flags;
      this.#mode = mode;
      this.#data = bytesOf(data);
    }

    run(): undefined {
      if (this.#scheduled) throw new Error("WriteFileJob.run() called twice");
      this.#scheduled = true;
      finishJob(this, [this.#work()]);
      return undefined;
    }

    #work(): unknown {
      let fd: number;
      try {
        fd = sys.openat(AT.AT_FDCWD, this.#path, this.#flags | O.O_CLOEXEC, this.#mode);
      } catch (error) {
        return uvException(failureOf(error, "open", this.#path));
      }
      let failure: FsFailure | undefined;
      try {
        writeAll(fd, this.#data, null);
      } catch (error) {
        failure = failureOf(error, "write");
      }
      try {
        sys.close(fd);
      } catch (error) {
        failure ??= failureOf(error, "close");
      }
      return failure === undefined ? null : uvException(failure);
    }
  }

  const cp = cpOperations({
    sys,
    list: (path) => listDirectory(path).names,
    mkdirp: (path, mode) => mkdirp(path, mode),
    copy: (source, dest, exclusive) => copyData(source, dest, exclusive),
    realpath
  });
  /** CpError::ToException. */
  const cpException = (failure: CpFailure): Error => {
    switch (failure.kind) {
      case "errno":
        return errnoException(failure.errno, failure.syscall, failure.path);
      case "uv":
        return uvException(failure);
      case "code":
        return codeError(failure.code, failure.message);
      case "special":
        return codeError("ERR_FS_CP_UNKNOWN", `Cannot copy an unknown file type: ${failure.path}`);
    }
  };
  /** Runs one fs.cp step on the blocking slot, throwing what the C++ would. */
  const cpSync = (run: () => void): void => {
    try {
      run();
    } catch (error) {
      if (error instanceof CpError) throw cpException(error.failure);
      throw error;
    }
  };

  /** CpDirJob: CopyDirRecursive into a fresh destination; `ondone(err, specialFile, specialFilePath)`. */
  class CpDirJob extends AsyncWrap {
    ondone: unknown = undefined;
    readonly #src: string;
    readonly #dest: string;
    readonly #options: CpOptions;
    #scheduled = false;

    constructor(
      src: Path,
      dest: Path,
      force: unknown,
      dereference: unknown,
      errorOnExist: unknown,
      verbatimSymlinks: unknown,
      preserveTimestamps: unknown,
      _mode: number
    ) {
      super();
      this.#src = pathText(src);
      this.#dest = pathText(dest);
      this.#options = {
        force: force === true,
        dereference: dereference === true,
        errorOnExist: errorOnExist === true,
        verbatimSymlinks: verbatimSymlinks === true,
        preserveTimestamps: preserveTimestamps === true,
        freshDestination: true
      };
    }

    run(): void {
      if (this.#scheduled) throw new Error("CpDirJob.run() called twice");
      this.#scheduled = true;
      let args: unknown[] = [null, undefined, undefined];
      try {
        cp.copyDirRecursive(this.#src, this.#dest, this.#options);
      } catch (error) {
        if (!(error instanceof CpError)) throw error;
        const failure = error.failure;
        args =
          failure.kind === "special"
            ? [null, failure.file, failure.path]
            : [cpException(failure), undefined, undefined];
      }
      finishJob(this, args);
    }
  }

  return {
    kFsStatsFieldsNumber: STAT_FIELDS,
    kUsePromises,
    statValues,
    bigintStatValues,
    statFsValues,
    bigintStatFsValues,
    FSReqCallback,
    FileHandle,
    StatWatcher: statWatcherClass(rt, {
      stat: (path) => statPath(path, true),
      pack: packStat,
      statValues,
      bigintStatValues
    }),
    access: (path: Path, mode: number, request: Request) =>
      settle(request, () => op("access", path, () => sys.faccessat(AT.AT_FDCWD, path, mode))),
    existsSync(path: Path): boolean {
      try {
        sys.faccessat(AT.AT_FDCWD, path, 0);
        return true;
      } catch {
        return false;
      }
    },
    open: (path: Path, flags: number, mode: number, request: Request) =>
      settle(request, () => op("open", path, () => sys.openat(AT.AT_FDCWD, path, flags | O.O_CLOEXEC, mode))),
    openFileHandle: (path: Path, flags: number, mode: number, request: Request) =>
      settle(
        request,
        () => new FileHandle(op("open", path, () => sys.openat(AT.AT_FDCWD, path, flags | O.O_CLOEXEC, mode)))
      ),
    close(fd: number, request: Request) {
      const valid = fdArg(fd);
      return settle(request, () => op("close", undefined, () => sys.close(valid)));
    },
    read(fd: number, buffer: ArrayBufferView, offset: number, length: number, position: unknown, request: Request) {
      fdArg(fd);
      return whenReadable(fd, position, request, () =>
        settle(request, () =>
          op("read", undefined, () => {
            const at = positionOf(position);
            const chunk = at === null ? sys.read(fd, length) : sys.pread64(fd, length, at);
            bytesOf(buffer).set(chunk, offset);
            return chunk.byteLength;
          })
        )
      );
    },
    readBuffers(fd: number, buffers: readonly ArrayBufferView[], position: unknown, request: Request) {
      fdArg(fd);
      return whenReadable(fd, position, request, () =>
        settle(request, () =>
          op("read", undefined, () => {
            const at = positionOf(position);
            // uv__fs_read reads into at most IOV_MAX buffers; the caller sees a short read.
            const lengths = buffers.slice(0, IOV_MAX).map((buffer) => buffer.byteLength);
            const parts = at === null ? sys.readv(fd, lengths) : sys.preadv(fd, lengths, at);
            let total = 0;
            parts.forEach((part, index) => {
              const target = buffers[index];
              if (target !== undefined) bytesOf(target).set(part);
              total += part.byteLength;
            });
            return total;
          })
        )
      );
    },
    writeBuffer(
      fd: number,
      buffer: ArrayBufferView,
      offset: number,
      length: number,
      position: unknown,
      request: Request
    ) {
      fdArg(fd);
      return settle(request, () =>
        op("write", undefined, () => {
          const bytes = bytesOf(buffer).subarray(offset, offset + length);
          const at = positionOf(position);
          return at === null ? sys.write(fd, bytes) : sys.pwrite64(fd, bytes, at);
        })
      );
    },
    writeBuffers(fd: number, buffers: readonly ArrayBufferView[], position: unknown, request: Request) {
      fdArg(fd);
      return settle(request, () =>
        op("write", undefined, () => {
          const at = positionOf(position);
          // uv__fs_write_all: more than IOV_MAX buffers go out IOV_MAX at a time until all are written.
          const views = buffers.map(bytesOf);
          let next = 0;
          let total = 0;
          while (next < views.length) {
            let written =
              at === null
                ? sys.writev(fd, views.slice(next, next + IOV_MAX))
                : sys.pwritev(fd, views.slice(next, next + IOV_MAX), at + total);
            if (written === 0) break;
            total += written;
            while (next < views.length && written >= (views[next]?.byteLength ?? 0))
              written -= views[next++]?.byteLength ?? 0;
            const partial = views[next];
            if (written > 0 && partial !== undefined) views[next] = partial.subarray(written);
          }
          return total;
        })
      );
    },
    writeString(fd: number, value: string, position: unknown, encoding: string, request: Request) {
      fdArg(fd);
      return settle(request, () =>
        op("write", undefined, () => {
          const Buffer: unknown = Reflect.get(Object(requireBuiltin(rt, "buffer")), "Buffer");
          const from: unknown = Reflect.get(Object(Buffer), "from");
          const encoded: unknown = isCallable(from) ? Reflect.apply(from, Buffer, [value, encoding]) : undefined;
          const bytes = ArrayBuffer.isView(encoded) ? bytesOf(encoded) : encoder.encode(value);
          const at = positionOf(position);
          return at === null ? sys.write(fd, bytes) : sys.pwrite64(fd, bytes, at);
        })
      );
    },
    readFileUtf8: (path: Path | number, flags: number) =>
      settle(undefined, () => text.decode(readFileBytes(path, flags))),
    writeFileUtf8(path: Path | number, data: string, flags: number, mode: number) {
      return settle(undefined, () => {
        const bytes = encoder.encode(data);
        if (typeof path === "number") return void op("write", undefined, () => writeAll(path, bytes, null));
        const fd = op("open", path, () => sys.openat(AT.AT_FDCWD, path, flags | O.O_CLOEXEC, mode));
        try {
          op("write", undefined, () => writeAll(fd, bytes, null));
        } finally {
          sys.close(fd);
        }
        return undefined;
      });
    },
    stat: stat("stat", true),
    lstat: stat("lstat", false),
    fstat(fd: number, useBigint: boolean, request: Request) {
      const valid = fdArg(fd);
      return settle(request, () =>
        statResult(
          request,
          useBigint,
          op("fstat", undefined, () => statFd(valid))
        )
      );
    },
    statfs(path: Path, useBigint: boolean, request: Request) {
      return settle(request, () => {
        const st = op("statfs", path, () => sys.statfs(path));
        const values = [st.f_type, st.f_bsize, st.f_blocks, st.f_bfree, st.f_bavail, st.f_files, st.f_ffree].map(
          Number
        );
        const big = bigintOf(request, useBigint);
        const into =
          request === undefined
            ? big
              ? bigintStatFsValues
              : statFsValues
            : big
              ? new BigInt64Array(7)
              : new Float64Array(7);
        values.forEach((value, index) => {
          if (into instanceof BigInt64Array) into[index] = BigInt(value);
          else into[index] = value;
        });
        return into;
      });
    },
    readdir(path: Path, encoding: string | undefined, withTypes: boolean, request: Request) {
      return settle(request, () => {
        const { raw, types } = op("scandir", path, () => listDirectory(path));
        const encoded = raw.map((name) => encodePath(name, encoding));
        return withTypes ? [encoded, types] : encoded;
      });
    },
    mkdir(path: Path, mode: number, recursive: boolean, request: Request) {
      return settle(request, () =>
        op("mkdir", path, () => (recursive ? mkdirp(pathText(path), mode) : void sys.mkdirat(AT.AT_FDCWD, path, mode)))
      );
    },
    mkdtemp: (prefix: Path, encoding: string | undefined, request: Request) =>
      settle(request, () =>
        encodePath(
          op("mkdtemp", `${pathText(prefix)}XXXXXX`, () => mkdtemp(pathText(prefix))),
          encoding
        )
      ),
    rmdir: (path: Path, request: Request) =>
      settle(request, () => op("rmdir", path, () => sys.unlinkat(AT.AT_FDCWD, path, AT.AT_REMOVEDIR))),
    unlink: (path: Path, request: Request) =>
      settle(request, () => op("unlink", path, () => sys.unlinkat(AT.AT_FDCWD, path, 0))),
    rename: (from: Path, to: Path, request: Request) =>
      settle(request, () => op("rename", from, () => sys.renameat2(AT.AT_FDCWD, from, AT.AT_FDCWD, to, 0), to)),
    rmSync(path: Path, _maxRetries: number, recursive: boolean) {
      return settle(undefined, () =>
        op("rm", path, () => {
          try {
            if (recursive) removeTree(pathText(path));
            else sys.unlinkat(AT.AT_FDCWD, path, 0);
          } catch (error) {
            if (error instanceof SyscallError && error.errno === 2) return;
            throw error;
          }
        })
      );
    },
    symlink: (target: Path, path: Path, _flags: number, request: Request) =>
      settle(request, () => op("symlink", target, () => sys.symlinkat(target, AT.AT_FDCWD, path), path)),
    readlink: (path: Path, encoding: string | undefined, request: Request) =>
      settle(request, () =>
        encodePath(
          op("readlink", path, () => sys.readlinkat(AT.AT_FDCWD, path, PATH_MAX)),
          encoding
        )
      ),
    link: (existing: Path, path: Path, request: Request) =>
      settle(request, () => op("link", existing, () => sys.linkat(AT.AT_FDCWD, existing, AT.AT_FDCWD, path, 0), path)),
    ftruncate: validFd((fd, length: number, request: Request) =>
      settle(request, () => op("ftruncate", undefined, () => sys.ftruncate(fd, length)))
    ),
    fsync: validFd((fd, request: Request) => settle(request, () => op("fsync", undefined, () => sys.fsync(fd)))),
    fdatasync: validFd((fd, request: Request) =>
      settle(request, () => op("fdatasync", undefined, () => sys.fdatasync(fd)))
    ),
    chmod: (path: Path, mode: number, request: Request) =>
      settle(request, () => op("chmod", path, () => sys.fchmodat(AT.AT_FDCWD, path, mode))),
    fchmod: validFd((fd, mode: number, request: Request) =>
      settle(request, () => op("fchmod", undefined, () => sys.fchmod(fd, mode)))
    ),
    chown: (path: Path, uid: number, gid: number, request: Request) =>
      settle(request, () => op("chown", path, () => sys.fchownat(AT.AT_FDCWD, path, uid, gid, 0))),
    lchown: (path: Path, uid: number, gid: number, request: Request) =>
      settle(request, () =>
        op("lchown", path, () => sys.fchownat(AT.AT_FDCWD, path, uid, gid, AT.AT_SYMLINK_NOFOLLOW))
      ),
    fchown: validFd((fd, uid: number, gid: number, request: Request) =>
      settle(request, () => op("fchown", undefined, () => sys.fchown(fd, uid, gid)))
    ),
    utimes: (path: Path, atime: number, mtime: number, request: Request) =>
      settle(request, () => op("utime", path, () => sys.utimensat(AT.AT_FDCWD, path, times(atime, mtime), 0))),
    lutimes: (path: Path, atime: number, mtime: number, request: Request) =>
      settle(request, () =>
        op("lutime", path, () => sys.utimensat(AT.AT_FDCWD, path, times(atime, mtime), AT.AT_SYMLINK_NOFOLLOW))
      ),
    futimes: validFd((fd, atime: number, mtime: number, request: Request) =>
      settle(request, () => op("futime", undefined, () => sys.utimensat(fd, null, times(atime, mtime), 0)))
    ),
    realpath: (path: Path, encoding: string | undefined, request: Request) =>
      settle(request, () =>
        encodePath(
          op("realpath", path, () => realpath(pathText(path))),
          encoding
        )
      ),
    copyFile: (source: Path, dest: Path, mode: number, request: Request) =>
      settle(request, () => copyFile(source, dest, mode)),
    ReadFileJob,
    WriteFileJob,
    CpDirJob,
    readdirRecursive: (path: Path, encoding: unknown, withTypes: unknown, request: Request) =>
      settle(request, () => marshalTree(walkTree(pathText(path)), encoding, withTypes === true)),
    mkstemp(prefix: Path, encoding: unknown, request: Request) {
      const template = `${pathText(prefix)}XXXXXX`;
      return settle(request, () => {
        const [path, fd] = op("mkstemp", template, () => mkstemp(pathText(prefix)));
        // The callback and sync forms get the descriptor, the promise form a FileHandle.
        return [encodePath(path, encoding), request === kUsePromises ? new FileHandle(fd) : fd];
      });
    },
    cpSyncCheckPaths: (src: Path, dest: Path, dereference: unknown, recursive: unknown) =>
      cpSync(() => cp.checkPaths(pathText(src), pathText(dest), dereference === true, recursive === true)),
    cpSyncOverrideFile: (src: Path, dest: Path, mode: unknown, preserveTimestamps: unknown) =>
      cpSync(() =>
        cp.overrideFile(pathText(src), pathText(dest), typeof mode === "number" ? mode : 0, preserveTimestamps === true)
      ),
    cpSyncCopyDir: (
      src: Path,
      dest: Path,
      force: unknown,
      dereference: unknown,
      errorOnExist: unknown,
      verbatimSymlinks: unknown,
      preserveTimestamps: unknown
    ) =>
      cpSync(() =>
        cp.copyDirRecursive(pathText(src), pathText(dest), {
          force: force === true,
          dereference: dereference === true,
          errorOnExist: errorOnExist === true,
          verbatimSymlinks: verbatimSymlinks === true,
          preserveTimestamps: preserveTimestamps === true,
          freshDestination: false
        })
      ),
    internalModuleStat(...args: unknown[]): number {
      const path = args.findLast((arg): arg is string => typeof arg === "string");
      if (path === undefined) return -2;
      try {
        const st = sys.newfstatat(AT.AT_FDCWD, path, 0);
        return (st.st_mode & S.S_IFMT) === S.S_IFDIR ? 1 : 0;
      } catch (error) {
        if (error instanceof SyscallError) return -error.errno;
        throw error;
      }
    },
    legacyMainResolve: notImplemented("fs", "legacyMainResolve", "the ES module loader is another unit"),
    getFormatOfExtensionlessFile: notImplemented(
      "fs",
      "getFormatOfExtensionlessFile",
      "the ES module loader is another unit"
    )
  };
}

/** A directory stream for fs.opendir: entries come in getdents order, as libuv's uv_fs_readdir. */
export function fsDirBinding(rt: Runtime): BindingObject {
  const { sys } = rt.kernel;
  const settle = settler(rt, promisesSymbol(rt));

  const { encodePath } = pathEncoding(rt);

  class DirHandle {
    #fd: number;
    #pending: { raw: Uint8Array; type: number }[] = [];
    constructor(fd: number) {
      this.#fd = fd;
    }
    /** DirHandle::Read: up to bufferSize [name, type, ...] pairs in `encoding`, null at the end. */
    read(encoding: unknown, bufferSize: number, request: Request): unknown {
      return settle(request, () =>
        op("readdir", undefined, () => {
          if (this.#pending.length === 0) this.#pending.push(...readEntries(sys, this.#fd));
          if (this.#pending.length === 0) return null;
          return this.#pending
            .splice(0, Math.max(1, bufferSize))
            .flatMap((entry) => [encodePath(entry.raw, encoding), entry.type]);
        })
      );
    }
    close(request: Request): unknown {
      return settle(request, () => op("closedir", undefined, () => sys.close(this.#fd)));
    }
  }

  const open = (path: Path): DirHandle =>
    new DirHandle(
      op("opendir", path, () => sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0))
    );
  return {
    opendir: (path: Path, _encoding: string, request: Request) => settle(request, () => open(path)),
    opendirSync: (path: Path) => settle(undefined, () => open(path))
  };
}
