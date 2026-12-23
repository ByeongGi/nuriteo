// fs.cp's native half (node_file.cc): cpSyncCheckPaths, cpSyncOverrideFile, cpSyncCopyDir and
// CpDirJob, whose C++ walks the tree with std::filesystem. The std::filesystem calls are spelled
// out here as the syscalls libstdc++ makes for them, with its error reporting.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../../protocol/src/sys/index.ts";

import { UV_ERRORS } from "../generated/node-data.ts";

const { at: AT, mode: S } = SYSCALL_FLAGS;
const ENOENT = 2;
const EEXIST = 17;
const ENOTDIR = 20;
const EINVAL = 22;
const PATH_MAX = 4096;
const text = new TextDecoder();

/** What one std::filesystem or libuv step of a copy reports: node_file.cc's CpError. */
export type CpFailure =
  /** A std::error_code: ErrnoException(errno, syscall, strerror, path). */
  | { readonly kind: "errno"; readonly errno: number; readonly syscall: string; readonly path: string }
  /** A libuv result: UVException(-errno, syscall, path, dest). */
  | {
      readonly kind: "uv";
      readonly errno: number;
      readonly syscall: string;
      readonly path: string;
      readonly dest?: string;
    }
  /** A THROW_ERR_* error: an Error with `code`. */
  | { readonly kind: "code"; readonly code: string; readonly message: string }
  /** A socket, FIFO or unknown entry CpDirJob hands back to lib/ by kind and path. */
  | { readonly kind: "special"; readonly file: "socket" | "fifo" | "unknown"; readonly path: string };

export class CpError extends Error {
  readonly failure: CpFailure;
  constructor(failure: CpFailure) {
    super(failure.kind === "code" ? failure.message : `cp failed: ${failure.kind}`);
    this.failure = failure;
  }
}

const UV_BY_ERRNO = new Map(UV_ERRORS.map(([name, code, message]) => [-code, { name, message }] as const));

/** glibc's strerror text where it differs from libuv's message (std::error_code::message on Linux). */
const STRERROR: ReadonlyMap<number, string> = new Map([
  [1, "Operation not permitted"],
  [2, "No such file or directory"],
  [5, "Input/output error"],
  [9, "Bad file descriptor"],
  [11, "Resource temporarily unavailable"],
  [12, "Cannot allocate memory"],
  [13, "Permission denied"],
  [16, "Device or resource busy"],
  [17, "File exists"],
  [18, "Invalid cross-device link"],
  [20, "Not a directory"],
  [21, "Is a directory"],
  [22, "Invalid argument"],
  [23, "Too many open files in system"],
  [24, "Too many open files"],
  [26, "Text file busy"],
  [27, "File too large"],
  [28, "No space left on device"],
  [30, "Read-only file system"],
  [31, "Too many links"],
  [36, "File name too long"],
  [38, "Function not implemented"],
  [39, "Directory not empty"],
  [40, "Too many levels of symbolic links"],
  [95, "Operation not supported"],
  [122, "Disk quota exceeded"]
]);

/** node::ErrnoException: "<CODE>, <strerror> '<path>'" with errno (positive), code, path, syscall. */
export function errnoException(errno: number, syscall: string, path: string): Error {
  const known = UV_BY_ERRNO.get(errno);
  const name = known?.name ?? `Unknown system error ${errno}`;
  const message =
    STRERROR.get(errno) ??
    (known === undefined ? `Unknown error ${errno}` : known.message.charAt(0).toUpperCase() + known.message.slice(1));
  const error = new Error(`${name}, ${message} '${path}'`);
  Object.assign(error, { errno, code: name, path, syscall });
  return error;
}

/** A THROW_ERR_* error from C++: a plain Error whose only own property is `code`. */
export function codeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export type CpOptions = {
  readonly force: boolean;
  readonly dereference: boolean;
  readonly errorOnExist: boolean;
  readonly verbatimSymlinks: boolean;
  readonly preserveTimestamps: boolean;
  /** fs.cp() into a destination that did not exist: nothing present is followed or overwritten. */
  readonly freshDestination: boolean;
};

export type CpDeps = {
  readonly sys: Sys;
  /** Directory entries, sorted, without "." and "..". */
  readonly list: (path: string) => readonly string[];
  /** mkdir -p; throws EEXIST for a non-directory in the way. */
  readonly mkdirp: (path: string, mode: number) => unknown;
  /** uv_fs_copyfile without the clone flags: data and mode; throws SyscallError. */
  readonly copy: (source: string, dest: string, exclusive: boolean) => void;
  /** Resolves every link of an existing path. */
  readonly realpath: (path: string) => string;
};

type FileType =
  | "regular"
  | "directory"
  | "symlink"
  | "block"
  | "character"
  | "fifo"
  | "socket"
  | "unknown"
  | "not_found";

const typeOfMode = (mode: number): FileType => {
  switch (mode & S.S_IFMT) {
    case S.S_IFREG:
      return "regular";
    case S.S_IFDIR:
      return "directory";
    case S.S_IFLNK:
      return "symlink";
    case S.S_IFBLK:
      return "block";
    case S.S_IFCHR:
      return "character";
    case S.S_IFIFO:
      return "fifo";
    case S.S_IFSOCK:
      return "socket";
    default:
      return "unknown";
  }
};

/** std::filesystem::path::parent_path for POSIX paths. */
export function parentPath(path: string): string {
  const slash = path.lastIndexOf("/");
  if (slash < 0) return "";
  const head = path.slice(0, slash).replace(/\/+$/, "");
  return head === "" ? "/" : head;
}

/** std::filesystem::path's `/`: an absolute right side replaces the left. */
const joinPath = (base: string, name: string): string =>
  name.startsWith("/") ? name : base === "" ? name : base.endsWith("/") ? `${base}${name}` : `${base}/${name}`;

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** path::lexically_normal: "." and ".." resolved, repeated separators collapsed. */
function lexicallyNormal(path: string): string {
  const absolute = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else if (part !== ".." || !absolute) parts.push(part);
  }
  return `${absolute ? "/" : ""}${parts.join("/")}` || ".";
}

export function cpOperations(deps: CpDeps) {
  const { sys } = deps;
  const cwd = (): string => sys.getcwd(PATH_MAX);
  const absolute = (path: string): string => (path.startsWith("/") ? path : joinPath(cwd(), path));

  const stdFail = (error: unknown, path: string): never => {
    if (error instanceof SyscallError) throw new CpError({ kind: "errno", errno: error.errno, syscall: "cp", path });
    throw error;
  };
  /** Runs one std::filesystem step; a failure becomes CpError::Std(error, path). */
  const std = <T>(path: string, run: () => T): T => {
    try {
      return run();
    } catch (error) {
      return stdFail(error, path);
    }
  };

  const statOf = (path: string, follow: boolean) =>
    sys.newfstatat(AT.AT_FDCWD, path, follow ? 0 : AT.AT_SYMLINK_NOFOLLOW);

  /** std::filesystem::status / symlink_status: the type, and the errno when stat failed. */
  const status = (path: string, follow: boolean): { type: FileType; errno: number } => {
    try {
      return { type: typeOfMode(statOf(path, follow).st_mode), errno: 0 };
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      const missing = error.errno === ENOENT || error.errno === ENOTDIR;
      return { type: missing ? "not_found" : "unknown", errno: error.errno };
    }
  };

  /** std::filesystem::exists: false for a missing path, an error otherwise. */
  const exists = (path: string): boolean => {
    const { type, errno } = status(path, true);
    if (type === "not_found") return false;
    if (errno !== 0) throw new SyscallError(0, errno);
    return true;
  };
  const isType = (path: string, follow: boolean, type: FileType): boolean => status(path, follow).type === type;

  /** std::filesystem::equivalent: same device and inode; false when either cannot be stat'ed. */
  const equivalent = (a: string, b: string): { same: boolean; failed: boolean } => {
    try {
      const sa = statOf(a, true);
      const sb = statOf(b, true);
      return { same: sa.st_dev === sb.st_dev && sa.st_ino === sb.st_ino, failed: false };
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      return { same: false, failed: true };
    }
  };

  const readLink = (path: string): string => text.decode(sys.readlinkat(AT.AT_FDCWD, path, PATH_MAX));
  /** std::filesystem::permissions(path, perms): follows links. */
  const setPermissions = (path: string, mode: number): void => sys.fchmodat(AT.AT_FDCWD, path, mode & 0o7777);
  const permissionsOf = (path: string): number => statOf(path, true).st_mode & 0o7777;

  /** weakly_canonical: the existing prefix resolved, the rest normalized onto it. */
  const weaklyCanonical = (path: string): string => {
    try {
      return deps.realpath(path);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      const parent = parentPath(path);
      if (parent === path || parent === "") return lexicallyNormal(path);
      return lexicallyNormal(joinPath(weaklyCanonical(parent), baseName(path)));
    }
  };

  /** isInsideDir: `src`'s components are a prefix of `dest`'s, compared without normalizing. */
  const isInsideDir = (src: string, dest: string): boolean => {
    const parts = (path: string) =>
      absolute(path)
        .split("/")
        .filter((part) => part !== "");
    const a = parts(src);
    const b = parts(dest);
    return a.length <= b.length && a.every((part, index) => part === b[index]);
  };

  /** CopyUtimes: the source's (followed) access and modification times onto dest. */
  const copyUtimes = (src: string, dest: string): void => {
    let st;
    try {
      st = statOf(src, true);
    } catch (error) {
      if (error instanceof SyscallError)
        throw new CpError({ kind: "uv", errno: error.errno, syscall: "stat", path: src });
      throw error;
    }
    try {
      // Through doubles, as CopyUtimes and uv__fs_to_timespec take them.
      const timespec = (seconds: number) => {
        const whole = Math.trunc(seconds);
        return { tv_sec: whole, tv_nsec: Math.trunc((seconds - whole) * 1e9) };
      };
      sys.utimensat(
        AT.AT_FDCWD,
        dest,
        [timespec(st.st_atime + st.st_atime_nsec / 1e9), timespec(st.st_mtime + st.st_mtime_nsec / 1e9)],
        0
      );
    } catch (error) {
      if (error instanceof SyscallError)
        throw new CpError({ kind: "uv", errno: error.errno, syscall: "utime", path: dest });
      throw error;
    }
  };

  const uvStep = (syscall: string, path: string, run: () => void): void => {
    try {
      run();
    } catch (error) {
      if (error instanceof SyscallError) throw new CpError({ kind: "uv", errno: error.errno, syscall, path });
      throw error;
    }
  };

  const eexist = (path: string): CpError =>
    new CpError({
      kind: "code",
      code: "ERR_FS_CP_EEXIST",
      message: `[ERR_FS_CP_EEXIST]: Target already exists: cp returned EEXIST (${path} already exists)`
    });

  /** std::filesystem::copy_file with skip_existing, overwrite_existing or neither: whether it copied. */
  const copyFileStd = (src: string, dest: string, options: CpOptions): boolean => {
    // libstdc++'s do_copy_file: skip_existing, then none (EEXIST), then overwrite_existing.
    const to = status(dest, true);
    if (to.type !== "not_found") {
      if (to.errno !== 0) throw new SyscallError(0, to.errno);
      if (equivalent(src, dest).same) throw new SyscallError(0, EEXIST);
      if (!options.force && !options.errorOnExist) return false;
      if (!options.force) throw new SyscallError(0, EEXIST);
      if (to.type !== "regular") throw new SyscallError(0, EINVAL);
    }
    if (status(src, true).type !== "regular") throw new SyscallError(0, EINVAL);
    deps.copy(src, dest, false);
    return true;
  };

  /** node_file.cc CopyDirRecursive: the walk behind fs.cpSync() and CpDirJob. */
  function copyDirRecursive(srcRoot: string, destRoot: string, options: CpOptions): void {
    let destExisted = false;
    if (options.freshDestination) {
      uvStep("mkdir", destRoot, () => sys.mkdirat(AT.AT_FDCWD, destRoot, 0o777));
    } else {
      std(destRoot, () => {
        destExisted = exists(destRoot);
        deps.mkdirp(destRoot, 0o777);
      });
    }

    const copyContents = (src: string, dest: string): void => {
      const names = std(src, () => deps.list(src));
      for (const name of names) {
        const entry = joinPath(src, name);
        const destFile = joinPath(dest, name);
        const isSymlink = isType(entry, false, "symlink");
        if (isSymlink && options.dereference) {
          uvStep("stat", entry, () => void statOf(entry, true));
        }

        if (isSymlink && !options.dereference) {
          if (options.verbatimSymlinks) {
            std(dest, () => sys.symlinkat(readLink(entry), AT.AT_FDCWD, destFile));
            continue;
          }
          const target = std(dest, () => readLink(entry));
          if (std(dest, () => exists(destFile))) {
            if (isType(destFile, false, "symlink")) {
              const current = std(dest, () => readLink(destFile));
              if (isType(target, true, "directory") && isInsideDir(target, current)) {
                throw new CpError({
                  kind: "code",
                  code: "ERR_FS_CP_EINVAL",
                  message: `Cannot copy ${target} to a subdirectory of self ${current}`
                });
              }
              if (isType(destFile, true, "directory") && isInsideDir(current, target)) {
                throw new CpError({
                  kind: "code",
                  code: "ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY",
                  message: `cannot overwrite ${current} with ${target}`
                });
              }
              std(dest, () => sys.unlinkat(AT.AT_FDCWD, destFile, 0));
            } else if (isType(destFile, true, "regular")) {
              throw new CpError({ kind: "errno", errno: EEXIST, syscall: "cp", path: destFile });
            }
          }
          const joined = joinPath(absolute(src), target);
          const resolved = target.startsWith("/")
            ? target
            : options.freshDestination
              ? lexicallyNormal(joined)
              : std(dest, () => weaklyCanonical(joined));
          std(dest, () => sys.symlinkat(resolved, AT.AT_FDCWD, destFile));
          continue;
        }

        if (isType(entry, true, "directory")) {
          let created = true;
          if (options.freshDestination) {
            uvStep("mkdir", destFile, () => sys.mkdirat(AT.AT_FDCWD, destFile, 0o777));
          } else if (isSymlink) {
            created = !std(destFile, () => exists(destFile));
            if (created) std(destFile, () => sys.mkdirat(AT.AT_FDCWD, destFile, 0o777));
          } else {
            // create_directory: false, without an error, for a directory already there.
            created = std(destFile, () => {
              try {
                sys.mkdirat(AT.AT_FDCWD, destFile, 0o777);
                return true;
              } catch (error) {
                if (error instanceof SyscallError && error.errno === EEXIST && isType(destFile, true, "directory"))
                  return false;
                throw error;
              }
            });
          }
          copyContents(entry, destFile);
          if (created) std(destFile, () => setPermissions(destFile, permissionsOf(entry)));
          if (options.preserveTimestamps) copyUtimes(entry, destFile);
          continue;
        }

        if (isType(entry, true, "regular")) {
          if (isSymlink && !options.freshDestination) {
            // A dereferenced link: an occupied destination is replaced under force, kept otherwise.
            if (std(destFile, () => exists(destFile))) {
              if (!options.force) {
                if (options.errorOnExist) throw eexist(destFile);
                continue;
              }
              std(destFile, () => sys.unlinkat(AT.AT_FDCWD, destFile, 0));
            }
          }
          let copied = true;
          if (options.freshDestination) {
            uvStep("copyfile", destFile, () => deps.copy(entry, destFile, true));
          } else {
            try {
              copied = copyFileStd(entry, destFile, options);
            } catch (error) {
              if (error instanceof SyscallError && error.errno === EEXIST) throw eexist(destFile);
              stdFail(error, dest);
            }
          }
          if (copied && options.preserveTimestamps) copyUtimes(entry, destFile);
          if (copied) std(destFile, () => setPermissions(destFile, permissionsOf(entry)));
          continue;
        }

        if (options.freshDestination) {
          const type = status(entry, true).type;
          throw new CpError({
            kind: "special",
            file: type === "socket" ? "socket" : type === "fifo" ? "fifo" : "unknown",
            path: destFile
          });
        }
        // fs.cpSync() skips sockets, FIFOs and devices.
      }
    };

    copyContents(srcRoot, destRoot);
    if (!destExisted) std(destRoot, () => setPermissions(destRoot, permissionsOf(srcRoot)));
    if (options.preserveTimestamps) copyUtimes(srcRoot, destRoot);
  }

  /** CpSyncCheckPaths: the checks fs.cpSync() makes before it copies anything. */
  function checkPaths(src: string, dest: string, dereference: boolean, recursive: boolean): void {
    const srcStatus = status(src, dereference);
    if (srcStatus.errno !== 0)
      throw new CpError({ kind: "uv", errno: srcStatus.errno, syscall: dereference ? "stat" : "lstat", path: src });
    const destStatus = status(dest, dereference);
    const srcIsDir = srcStatus.type === "directory";
    const destPresent = destStatus.errno === 0;
    if (destPresent) {
      if (equivalent(src, dest).same) {
        throw new CpError({
          kind: "code",
          code: "ERR_FS_CP_EINVAL",
          message: `src and dest cannot be the same ${dest}`
        });
      }
      const destIsDir = destStatus.type === "directory";
      if (srcIsDir && !destIsDir) {
        throw new CpError({
          kind: "code",
          code: "ERR_FS_CP_DIR_TO_NON_DIR",
          message: `Cannot overwrite non-directory ${dest} with directory ${src}`
        });
      }
      if (!srcIsDir && destIsDir) {
        throw new CpError({
          kind: "code",
          code: "ERR_FS_CP_NON_DIR_TO_DIR",
          message: `Cannot overwrite directory ${dest} with non-directory ${src}`
        });
      }
    }
    const srcWithSlash = src.endsWith("/") ? src : `${src}/`;
    const subdirectory = new CpError({
      kind: "code",
      code: "ERR_FS_CP_EINVAL",
      message: `Cannot copy ${srcWithSlash} to a subdirectory of self ${dest}`
    });
    if (srcIsDir && dest.startsWith(srcWithSlash)) throw subdirectory;

    // As node_file.cc: compares src with dest's parent while climbing dest's ancestors.
    let destParent = parentPath(dest);
    while (parentPath(src) !== destParent && parentPath(destParent) !== "" && parentPath(destParent) !== destParent) {
      const { same, failed } = equivalent(src, parentPath(dest));
      if (same) throw subdirectory;
      if (failed) break;
      destParent = parentPath(destParent);
    }

    if (srcIsDir && !recursive) {
      throw new CpError({
        kind: "code",
        code: "ERR_FS_EISDIR",
        message: `Recursive option not enabled, cannot copy a directory: ${srcWithSlash}`
      });
    }
    if (srcStatus.type === "socket")
      throw new CpError({ kind: "code", code: "ERR_FS_CP_SOCKET", message: `Cannot copy a socket file: ${dest}` });
    if (srcStatus.type === "fifo")
      throw new CpError({ kind: "code", code: "ERR_FS_CP_FIFO_PIPE", message: `Cannot copy a FIFO pipe: ${dest}` });
    if (srcStatus.type === "unknown")
      throw new CpError({
        kind: "code",
        code: "ERR_FS_CP_UNKNOWN",
        message: `Cannot copy an unknown file type: ${dest}`
      });

    const parent = parentPath(dest);
    try {
      if (!destPresent || !exists(parent)) deps.mkdirp(parent, 0o777);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
  }

  /** CpSyncOverrideFile: dest is unlinked and src copied in its place. */
  function overrideFile(src: string, dest: string, mode: number, preserveTimestamps: boolean): void {
    try {
      sys.unlinkat(AT.AT_FDCWD, dest, 0);
    } catch (error) {
      if (error instanceof SyscallError)
        throw new CpError({ kind: "errno", errno: error.errno, syscall: "unlink", path: dest });
      throw error;
    }
    try {
      deps.copy(src, dest, mode !== 0 && (mode & 1) !== 0);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      if (mode === 0) throw new CpError({ kind: "errno", errno: error.errno, syscall: "cp", path: dest });
      throw new CpError({ kind: "uv", errno: error.errno, syscall: "cp", path: src, dest });
    }
    if (preserveTimestamps) copyUtimes(src, dest);
  }

  return { copyDirRecursive, checkPaths, overrideFile };
}
