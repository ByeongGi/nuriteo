/**
 * File-system helpers shared by ls, stat, du, cp, find and friends: stat wrappers, directory
 * listing, the `-rwxr-xr-x` notation, GNU's `-h` sizes and time formats, owner names, and path
 * canonicalization. Paths are JS strings (the kernel decodes names as UTF-8).
 */
import { ERRNO, SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";
import type { Stat, Sys } from "../../../../protocol/src/sys/index.ts";
import { attempt } from "./errors.ts";
import { readAll } from "./io.ts";
import { text } from "./bytes.ts";
import { SyscallError } from "../../../../protocol/src/kernel-channel/index.ts";

const { at: AT, open: O, mode: M } = SYSCALL_FLAGS;

export type { Stat };

export type FileType = "file" | "dir" | "symlink" | "char" | "block" | "fifo" | "socket";

const TYPES: Readonly<Record<number, FileType>> = {
  [M.S_IFREG]: "file",
  [M.S_IFDIR]: "dir",
  [M.S_IFLNK]: "symlink",
  [M.S_IFCHR]: "char",
  [M.S_IFBLK]: "block",
  [M.S_IFIFO]: "fifo",
  [M.S_IFSOCK]: "socket"
};

export function fileType(mode: number): FileType {
  return TYPES[mode & M.S_IFMT] ?? "file";
}

export function isDir(stat: Stat): boolean {
  return (stat.st_mode & M.S_IFMT) === M.S_IFDIR;
}

export function isSymlink(stat: Stat): boolean {
  return (stat.st_mode & M.S_IFMT) === M.S_IFLNK;
}

/** `stat` (follow) or `lstat`; throws the syscall error. */
export function statPath(sys: Sys, path: string, follow: boolean): Stat {
  return sys.newfstatat(AT.AT_FDCWD, path, follow ? 0 : AT.AT_SYMLINK_NOFOLLOW);
}

/** `statPath`, or undefined when the path cannot be stat'ed for any errno. */
export function tryStat(sys: Sys, path: string, follow: boolean): Stat | undefined {
  const result = attempt(() => statPath(sys, path, follow));
  return "errno" in result ? undefined : result;
}

export function sameFile(a: Stat, b: Stat): boolean {
  return a.st_dev === b.st_dev && a.st_ino === b.st_ino;
}

/** The names in `path` in the order the kernel returns them, without `.` and `..`. */
export function readDir(sys: Sys, path: string): string[] {
  const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  try {
    const names: string[] = [];
    for (let batch = sys.getdents64(fd, 32_768); batch.length > 0; batch = sys.getdents64(fd, 32_768)) {
      for (const entry of batch) if (entry.d_name !== "." && entry.d_name !== "..") names.push(entry.d_name);
    }
    return names;
  } finally {
    sys.close(fd);
  }
}

export function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

export function readLink(sys: Sys, path: string): string {
  return text(sys.readlinkat(AT.AT_FDCWD, path, 4096));
}

const TYPE_CHAR: Readonly<Record<FileType, string>> = {
  file: "-",
  dir: "d",
  symlink: "l",
  char: "c",
  block: "b",
  fifo: "p",
  socket: "s"
};

/** `rwxr-xr-x` with setuid, setgid and sticky folded in, as `ls -l` shows the permission bits. */
export function permString(mode: number): string {
  const triple = (shift: number, special: boolean, on: string, off: string) => {
    const bits = (mode >> shift) & 7;
    const x = bits & 1 ? (special ? on : "x") : special ? off : "-";
    return `${bits & 4 ? "r" : "-"}${bits & 2 ? "w" : "-"}${x}`;
  };
  return (
    triple(6, (mode & M.S_ISUID) !== 0, "s", "S") +
    triple(3, (mode & M.S_ISGID) !== 0, "s", "S") +
    triple(0, (mode & M.S_ISVTX) !== 0, "t", "T")
  );
}

/** `-rwxr-xr-x`: the type letter, then `permString`. */
export function modeString(mode: number): string {
  return TYPE_CHAR[fileType(mode)] + permString(mode);
}

/** `stat %F`'s words for the type. */
export function typeName(stat: Stat): string {
  switch (fileType(stat.st_mode)) {
    case "file":
      return stat.st_size === 0 ? "regular empty file" : "regular file";
    case "dir":
      return "directory";
    case "symlink":
      return "symbolic link";
    case "char":
      return "character special file";
    case "block":
      return "block special file";
    case "fifo":
      return "fifo";
    case "socket":
      return "socket";
  }
}

const UNITS = "KMGTPEZY";

/**
 * GNU's `-h`: powers of 1024, rounded up; one decimal below 10 (`4.0K`, `9.8K`), none from 10 on
 * (`20K`), and plain digits below 1024.
 */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return String(Math.ceil(bytes));
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (value < 10) {
    const tenths = Math.ceil(value * 10 - 1e-9) / 10;
    if (tenths < 10) return `${tenths.toFixed(1)}${UNITS[unit]}`;
    value = tenths;
  }
  let whole = Math.ceil(value - 1e-9);
  if (whole >= 1024 && unit < UNITS.length - 1) {
    whole = 1;
    unit += 1;
    return `${whole.toFixed(1)}${UNITS[unit]}`;
  }
  return `${whole}${UNITS[unit]}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Half a Gregorian year, GNU ls's line between a recent time and an old one. */
const SIX_MONTHS = 31_556_952 / 2;

const two = (value: number) => String(value).padStart(2, "0");

/** `ls -l`'s time: `Jan  2 03:04` within six months before now, `Jan  2  2024` otherwise. Times are UTC. */
export function lsTime(seconds: number, now: number): string {
  const date = new Date(seconds * 1000);
  const day = `${MONTHS[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2)}`;
  const recent = seconds > now - SIX_MONTHS && seconds <= now;
  return recent ? `${day} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}` : `${day}  ${date.getUTCFullYear()}`;
}

/** `stat %y`: `2024-01-02 03:04:05.000000000 +0000`. Times are UTC. */
export function statTime(seconds: number, nanoseconds: number): string {
  const date = new Date(seconds * 1000);
  const year = date.getUTCFullYear();
  const ymd = `${year < 0 ? "-" : ""}${String(Math.abs(year)).padStart(4, "0")}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
  return `${ymd} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}.${String(nanoseconds).padStart(9, "0")} +0000`;
}

/** Seconds since the epoch, now. */
export function now(sys: Sys): number {
  return sys.clock_gettime(SYSCALL_FLAGS.clock.CLOCK_REALTIME).tv_sec;
}

/** User and group names from `/etc/passwd` and `/etc/group`, read once; an unknown id has no name. */
export class Names {
  readonly #sys: Sys;
  #users: Map<number, string> | undefined;
  #groups: Map<number, string> | undefined;

  constructor(sys: Sys) {
    this.#sys = sys;
  }

  user(uid: number): string | undefined {
    this.#users ??= this.#table("/etc/passwd");
    return this.#users.get(uid);
  }

  group(gid: number): string | undefined {
    this.#groups ??= this.#table("/etc/group");
    return this.#groups.get(gid);
  }

  #table(file: string): Map<number, string> {
    const table = new Map<number, string>();
    const opened = attempt(() => this.#sys.openat(AT.AT_FDCWD, file, O.O_RDONLY | O.O_CLOEXEC, 0));
    if (typeof opened !== "number") return table;
    try {
      for (const line of text(readAll(this.#sys, opened)).split("\n")) {
        const [name, , id] = line.split(":");
        if (name !== undefined && name !== "" && id !== undefined && /^\d+$/.test(id) && !table.has(Number(id)))
          table.set(Number(id), name);
      }
    } finally {
      this.#sys.close(opened);
    }
    return table;
  }
}

/** Which components must exist: all (`realpath -e`), all but the last (default), or none (`-m`). */
export type Existence = "all" | "all-but-last" | "none";

const MAX_LINKS = 40;

/**
 * The absolute path `path` names, with `.`, `..` and symlinks
 * resolved, relative to `cwd`. Without `resolveLinks`, symlinks stay as named but still must lead somewhere
 * that satisfies `existence`. Throws a SyscallError with the errno of the first component that
 * fails `existence` (ENOENT, ENOTDIR, ELOOP, EACCES).
 */
export function canonicalize(sys: Sys, path: string, existence: Existence, cwd: string, resolveLinks = true): string {
  const pending = path.split("/").filter((part) => part !== "");
  const done: string[] = [];
  if (!path.startsWith("/")) done.push(...cwd.split("/").filter((part) => part !== ""));
  let links = 0;
  let missing = false;
  const fail = (errno: number): never => {
    throw new SyscallError(0, errno);
  };
  const trailingSlash = path.endsWith("/");
  while (pending.length > 0) {
    const part = pending.shift() as string;
    if (part === ".") continue;
    if (part === "..") {
      done.pop();
      continue;
    }
    const current = `/${[...done, part].join("/")}`;
    const last = pending.length === 0;
    if (missing) {
      if (existence !== "none") fail(ERRNO.ENOENT);
      done.push(part);
      continue;
    }
    const stat = attempt(() => statPath(sys, current, !resolveLinks));
    if ("errno" in stat) {
      const allowed = existence === "none" || (existence === "all-but-last" && last && stat.errno === ERRNO.ENOENT);
      if (!allowed) fail(stat.errno);
      missing = true;
      done.push(part);
      continue;
    }
    if (resolveLinks && isSymlink(stat)) {
      links += 1;
      if (links > MAX_LINKS) {
        if (existence === "none") {
          missing = true;
          done.push(part);
          continue;
        }
        fail(ERRNO.ELOOP);
      }
      const target = readLink(sys, current);
      if (target.startsWith("/")) done.length = 0;
      pending.unshift(...target.split("/").filter((piece) => piece !== ""));
      continue;
    }
    if (!isDir(stat) && (!last || trailingSlash)) {
      if (existence === "none") {
        missing = true;
        done.push(part);
        continue;
      }
      fail(ERRNO.ENOTDIR);
    }
    done.push(part);
  }
  return `/${done.join("/")}`;
}

/** `path`'s `.`, `..` and repeated slashes resolved textually, without looking at the file system. */
export function normalize(path: string, cwd: string): string {
  const done: string[] = path.startsWith("/") ? [] : cwd.split("/").filter((part) => part !== "");
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") done.pop();
    else done.push(part);
  }
  return `/${done.join("/")}`;
}

/** The relative path from directory `from` to `to`, both absolute and canonical. */
export function relativePath(from: string, to: string): string {
  const a = from.split("/").filter((part) => part !== "");
  const b = to.split("/").filter((part) => part !== "");
  let common = 0;
  while (common < a.length && common < b.length && a[common] === b[common]) common += 1;
  const parts = [...Array.from({ length: a.length - common }, () => ".."), ...b.slice(common)];
  return parts.length === 0 ? "." : parts.join("/");
}

/** The working directory, as `getcwd` reports it. */
export function cwd(sys: Sys): string {
  return sys.getcwd(4096);
}

/** The process umask, read without changing it. */
export function currentUmask(sys: Sys): number {
  const mask = sys.umask(0);
  sys.umask(mask);
  return mask;
}
