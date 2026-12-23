/**
 * The kernel's filesystem in the shapes this package reads it: the resolver's four requests,
 * and whole files with an identity that changes whenever their content may have. Blocking
 * syscalls serve a process worker; the async client serves the main thread or the kernel-side
 * helper. Both read a file in one `nuriteo_readfile` when it fits the channel slot.
 */
import { ERRNO, SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { AsyncSys, Stat, Sys } from "../../protocol/src/sys/index.ts";
import type { AsyncFs, EntryKind, LinkKind, ReadFailure, SyncFs } from "./fs.ts";

const { at: AT, open: O, mode: MODE } = SYSCALL_FLAGS;
const ABSENT = new Set<number>([
  ERRNO.ENOENT,
  ERRNO.ENOTDIR,
  ERRNO.ELOOP,
  ERRNO.EACCES,
  ERRNO.ENAMETOOLONG,
  ERRNO.EISDIR
]);
/** What Node 26's package.json reader (src/node_modules.cc GetPackageJSON) takes as "no file here". */
const NO_FILE = new Set<number>([ERRNO.ENOENT, ERRNO.ENOTDIR, ERRNO.EISDIR]);
const ERRNO_NAME = new Map<number, string>(Object.entries(ERRNO).map(([name, errno]) => [errno, name]));
const text = new TextDecoder();

/** A file's bytes and the identity they were read at. */
export type FileRead = { readonly bytes: Uint8Array; readonly identity: string };

/** Device, inode, size and both change times: equal identities mean equal content. */
export function fileIdentity(stat: Stat): string {
  return `${stat.st_dev}:${stat.st_ino}:${stat.st_size}:${stat.st_mtime}.${stat.st_mtime_nsec}:${stat.st_ctime}.${stat.st_ctime_nsec}`;
}

function kind(mode: number): LinkKind {
  const type = mode & MODE.S_IFMT;
  if (type === MODE.S_IFDIR) return "directory";
  if (type === MODE.S_IFLNK) return "symlink";
  return "file";
}

function isRegular(stat: Stat): boolean {
  return (stat.st_mode & MODE.S_IFMT) === MODE.S_IFREG;
}

function absent(error: unknown): null {
  if (error instanceof SyscallError && ABSENT.has(error.errno)) return null;
  throw error;
}

/** A read that failed: null when there is no file, else the failure, as `SyncFs.readText` reports it. */
function unreadable(error: unknown): null | ReadFailure {
  if (!(error instanceof SyscallError)) throw error;
  if (NO_FILE.has(error.errno)) return null;
  return { code: ERRNO_NAME.get(error.errno) ?? `E${error.errno}`, errno: error.errno };
}

/**
 * Largest `pread64` request. The channel copies a call's whole output region back, so a read
 * asks for the size `stat` reported rather than a fixed buffer.
 */
const CHUNK = 1 << 20;

export function syncKernelFs(
  sys: Sys
): SyncFs & { identity(path: string): string | null; read(path: string): FileRead | null } {
  const statOf = (path: string, flags: number): Stat | null => {
    try {
      return sys.newfstatat(AT.AT_FDCWD, path, flags);
    } catch (error) {
      return absent(error);
    }
  };
  /** `onError` decides what a failed stat or first read means: null (absent), or a rethrow. */
  const readWith = (path: string, onError: (error: unknown) => null): FileRead | null => {
    let stat;
    try {
      stat = sys.newfstatat(AT.AT_FDCWD, path, 0);
    } catch (error) {
      return onError(error);
    }
    if (!isRegular(stat)) return null;
    let first;
    try {
      first = sys.nuriteo_readfile(AT.AT_FDCWD, path, 0, stat.st_size);
    } catch (error) {
      return onError(error);
    }
    if (!isRegular(first.statbuf)) return null;
    const size = first.statbuf.st_size;
    if (first.buf.byteLength >= size) return { bytes: first.buf, identity: fileIdentity(first.statbuf) };
    const bytes = new Uint8Array(size);
    bytes.set(first.buf);
    const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
    try {
      for (let at = first.buf.byteLength; at < size;) {
        const part = sys.pread64(fd, Math.min(CHUNK, size - at), at);
        if (part.byteLength === 0) break;
        bytes.set(part, at);
        at += part.byteLength;
      }
      return { bytes, identity: fileIdentity(sys.fstat(fd)) };
    } finally {
      sys.close(fd);
    }
  };
  const read = (path: string): FileRead | null => readWith(path, absent);
  const readStrict = (path: string): FileRead | null =>
    readWith(path, (error) => {
      throw error;
    });
  return {
    stat(path): EntryKind | null {
      const stat = statOf(path, 0);
      return stat === null ? null : kind(stat.st_mode) === "directory" ? "directory" : "file";
    },
    lstat(path) {
      const stat = statOf(path, AT.AT_SYMLINK_NOFOLLOW);
      return stat === null ? null : kind(stat.st_mode);
    },
    readlink(path) {
      try {
        return text.decode(sys.readlinkat(AT.AT_FDCWD, path, 4096));
      } catch (error) {
        return absent(error);
      }
    },
    readText(path) {
      let file;
      try {
        file = readStrict(path);
      } catch (error) {
        return unreadable(error);
      }
      return file === null ? null : text.decode(file.bytes);
    },
    identity(path) {
      const stat = statOf(path, 0);
      return stat !== null && isRegular(stat) ? fileIdentity(stat) : null;
    },
    read
  };
}

export type AsyncFileStore = AsyncFs & {
  identity(path: string): Promise<string | null>;
  read(path: string): Promise<FileRead | null>;
};

export function asyncKernelFs(sys: AsyncSys): AsyncFileStore {
  const statOf = async (path: string, flags: number): Promise<Stat | null> => {
    try {
      return await sys.newfstatat(AT.AT_FDCWD, path, flags);
    } catch (error) {
      return absent(error);
    }
  };
  /** `onError` decides what a failed stat or first read means: null (absent), or a rethrow. */
  const readWith = async (path: string, onError: (error: unknown) => null): Promise<FileRead | null> => {
    let stat;
    try {
      stat = await sys.newfstatat(AT.AT_FDCWD, path, 0);
    } catch (error) {
      return onError(error);
    }
    if (!isRegular(stat)) return null;
    let first;
    try {
      first = await sys.nuriteo_readfile(AT.AT_FDCWD, path, 0, stat.st_size);
    } catch (error) {
      return onError(error);
    }
    if (!isRegular(first.statbuf)) return null;
    const size = first.statbuf.st_size;
    if (first.buf.byteLength >= size) return { bytes: first.buf, identity: fileIdentity(first.statbuf) };
    const bytes = new Uint8Array(size);
    bytes.set(first.buf);
    const fd = await sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
    try {
      for (let at = first.buf.byteLength; at < size;) {
        const part = await sys.pread64(fd, Math.min(CHUNK, size - at), at);
        if (part.byteLength === 0) break;
        bytes.set(part, at);
        at += part.byteLength;
      }
      return { bytes, identity: fileIdentity(await sys.fstat(fd)) };
    } finally {
      await sys.close(fd);
    }
  };
  const read = (path: string): Promise<FileRead | null> => readWith(path, absent);
  const readStrict = (path: string): Promise<FileRead | null> =>
    readWith(path, (error) => {
      throw error;
    });
  return {
    async stat(path) {
      const stat = await statOf(path, 0);
      return stat === null ? null : kind(stat.st_mode) === "directory" ? "directory" : "file";
    },
    async lstat(path) {
      const stat = await statOf(path, AT.AT_SYMLINK_NOFOLLOW);
      return stat === null ? null : kind(stat.st_mode);
    },
    async readlink(path) {
      try {
        return text.decode(await sys.readlinkat(AT.AT_FDCWD, path, 4096));
      } catch (error) {
        return absent(error);
      }
    },
    async readText(path) {
      let file;
      try {
        file = await readStrict(path);
      } catch (error) {
        return unreadable(error);
      }
      return file === null ? null : text.decode(file.bytes);
    },
    async identity(path) {
      const stat = await statOf(path, 0);
      return stat !== null && isRegular(stat) ? fileIdentity(stat) : null;
    },
    read
  };
}
