/** Copying files and trees, as cp does and as mv does when rename crosses file systems. */
import { ERRNO, SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";
import type { Stat, Sys } from "../../../../protocol/src/sys/index.ts";
import { errnoOf, quote, strerror } from "./errors.ts";
import {
  canonicalize,
  currentUmask,
  fileType,
  isDir,
  joinPath,
  readDir,
  readLink,
  sameFile,
  statPath,
  tryStat
} from "./fs.ts";
import { READ_SIZE, writeAll } from "./io.ts";
import type { Run } from "./util.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

export type CopySettings = {
  readonly recursive: boolean;
  /** Which symlinks to follow: all (`-L`), none (`-P`, `-d`, and `-R`'s default), or those named as operands. */
  readonly dereference: "always" | "never" | "operands";
  /** `-p`, `-a`: mode, ownership and times. */
  readonly preserve: boolean;
  /** `-f`: remove a destination that cannot be opened, and try again. */
  readonly force: boolean;
  /** `-n`: leave existing destinations alone. */
  readonly noClobber: boolean;
  readonly verbose: boolean;
};

const times = (stat: Stat) =>
  [
    { tv_sec: stat.st_atime, tv_nsec: stat.st_atime_nsec },
    { tv_sec: stat.st_mtime, tv_nsec: stat.st_mtime_nsec }
  ] as const;

function preserve(sys: Sys, path: string, stat: Stat, link: boolean): void {
  const flags = link ? AT.AT_SYMLINK_NOFOLLOW : 0;
  try {
    sys.fchownat(AT.AT_FDCWD, path, stat.st_uid, stat.st_gid, flags);
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
  }
  if (!link) sys.fchmodat(AT.AT_FDCWD, path, stat.st_mode & 0o7777);
  sys.utimensat(AT.AT_FDCWD, path, times(stat), flags);
}

function copyData(run: Run, source: string, dest: string, stat: Stat, settings: CopySettings): boolean {
  const { sys } = run;
  let input: number;
  try {
    input = sys.openat(AT.AT_FDCWD, source, O.O_RDONLY | O.O_CLOEXEC, 0);
  } catch (error) {
    run.error(`cannot open ${quote(source)} for reading: ${strerror(error)}`);
    return false;
  }
  try {
    const open = () =>
      sys.openat(AT.AT_FDCWD, dest, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, stat.st_mode & 0o777);
    let output: number;
    try {
      output = open();
    } catch (error) {
      const retry = settings.force && errnoOf(error) === ERRNO.EACCES && tryStat(sys, dest, false) !== undefined;
      if (!retry) {
        run.error(`cannot create regular file ${quote(dest)}: ${strerror(error)}`);
        return false;
      }
      try {
        sys.unlinkat(AT.AT_FDCWD, dest, 0);
        output = open();
      } catch (again) {
        run.error(`cannot remove ${quote(dest)}: ${strerror(again)}`);
        return false;
      }
    }
    try {
      for (let chunk = sys.read(input, READ_SIZE); chunk.byteLength > 0; chunk = sys.read(input, READ_SIZE))
        writeAll(sys, output, chunk);
    } catch (error) {
      run.error(`error copying ${quote(source)} to ${quote(dest)}: ${strerror(error)}`);
      return false;
    } finally {
      sys.close(output);
    }
  } finally {
    sys.close(input);
  }
  return true;
}

function copyLink(run: Run, source: string, dest: string): boolean {
  const { sys } = run;
  const target = readLink(sys, source);
  try {
    sys.symlinkat(target, AT.AT_FDCWD, dest);
  } catch (error) {
    const existing = errnoOf(error) === ERRNO.EEXIST ? tryStat(sys, dest, false) : undefined;
    if (existing === undefined || isDir(existing)) {
      run.error(`cannot create symbolic link ${quote(dest)}: ${strerror(error)}`);
      return false;
    }
    try {
      sys.unlinkat(AT.AT_FDCWD, dest, 0);
      sys.symlinkat(target, AT.AT_FDCWD, dest);
    } catch (again) {
      run.error(`cannot create symbolic link ${quote(dest)}: ${strerror(again)}`);
      return false;
    }
  }
  return true;
}

/**
 * Copies `source` to `dest` (a tree under `recursive`); true when it all arrived. `operand` is true
 * for a name the user typed, which `operands` dereferencing follows. Errors are reported as cp words them.
 */
export function copy(run: Run, source: string, dest: string, settings: CopySettings, operand = true): boolean {
  const { sys } = run;
  const follow = settings.dereference === "always" || (settings.dereference === "operands" && operand);
  let stat: Stat;
  try {
    stat = statPath(sys, source, follow);
  } catch (error) {
    run.error(`cannot stat ${quote(source)}: ${strerror(error)}`);
    return false;
  }
  const directory = isDir(stat);
  if (directory && !settings.recursive) {
    run.error(`-r not specified; omitting directory ${quote(source)}`);
    return false;
  }
  const existing = tryStat(sys, dest, true) ?? tryStat(sys, dest, false);
  if (existing !== undefined) {
    if (settings.noClobber) return true;
    if (sameFile(existing, stat) && (fileType(stat.st_mode) !== "symlink" || follow)) {
      run.error(`${quote(source)} and ${quote(dest)} are the same file`);
      return false;
    }
    if (directory && !isDir(existing)) {
      run.error(`cannot overwrite non-directory ${quote(dest)} with directory ${quote(source)}`);
      return false;
    }
    if (!directory && isDir(existing)) {
      run.error(`cannot overwrite directory ${quote(dest)} with non-directory`);
      return false;
    }
  }
  if (directory) {
    const here = sys.getcwd(4096);
    const from = canonicalize(sys, source, "none", here);
    const to = canonicalize(sys, dest, "none", here);
    if (to === from || to.startsWith(`${from}/`)) {
      run.error(`cannot copy a directory, ${quote(source)}, into itself, ${quote(dest)}`);
      return false;
    }
  }
  if (settings.verbose) run.out.text(`${quote(source)} -> ${quote(dest)}\n`);
  if (fileType(stat.st_mode) === "symlink") {
    if (!copyLink(run, source, dest)) return false;
    if (settings.preserve) preserve(sys, dest, stat, true);
    return true;
  }
  if (!directory) {
    if (dest.endsWith("/") && existing === undefined) {
      run.error(`cannot create regular file ${quote(dest)}: Not a directory`);
      return false;
    }
    if (!copyData(run, source, dest, stat, settings)) return false;
    if (settings.preserve) preserve(sys, dest, stat, false);
    return true;
  }
  const created = existing === undefined;
  if (created) {
    try {
      sys.mkdirat(AT.AT_FDCWD, dest, 0o700);
    } catch (error) {
      run.error(`cannot create directory ${quote(dest)}: ${strerror(error)}`);
      return false;
    }
  }
  let names: string[];
  try {
    names = readDir(sys, source);
  } catch (error) {
    run.error(`cannot access ${quote(source)}: ${strerror(error)}`);
    return false;
  }
  let ok = true;
  for (const name of names) ok = copy(run, joinPath(source, name), joinPath(dest, name), settings, false) && ok;
  if (settings.preserve) preserve(sys, dest, stat, false);
  else if (created) sys.fchmodat(AT.AT_FDCWD, dest, stat.st_mode & 0o7777 & ~currentUmask(sys));
  return ok;
}

/**
 * The (source, destination) pairs of a cp- or mv-style command line: `-t DIR`, `-T` (exactly two
 * operands), or the last operand as a directory when it is one or when there are more than two.
 * Usage errors end the utility.
 */
export function plan(run: Run, into: string | undefined, noTargetDirectory: boolean): (readonly [string, string])[] {
  const { operands, sys } = run;
  const intoDir = (dir: string, sources: readonly string[]) => {
    const stat = tryStat(sys, dir, true);
    if (stat === undefined || !isDir(stat)) {
      const errno = stat === undefined ? ERRNO.ENOENT : ERRNO.ENOTDIR;
      return run.fail(
        `${into === undefined ? "target" : "target directory"} ${quote(dir)}: ${errno === ERRNO.ENOENT ? "No such file or directory" : "Not a directory"}`
      );
    }
    return sources.map(
      (source) => [source, joinPath(dir, source.replace(/\/+$/, "").split("/").pop() || source)] as const
    );
  };
  if (into !== undefined) {
    if (operands.length === 0) run.usage("missing file operand");
    return intoDir(into, operands);
  }
  if (operands.length === 0) run.usage("missing file operand");
  if (operands.length === 1) run.usage(`missing destination file operand after ${quote(operands[0] as string)}`);
  const last = operands[operands.length - 1] as string;
  if (noTargetDirectory) {
    if (operands.length > 2) run.usage(`extra operand ${quote(operands[2] as string)}`);
    return [[operands[0] as string, last]];
  }
  const lastStat = tryStat(sys, last, true);
  if (operands.length === 2 && !(lastStat !== undefined && isDir(lastStat))) return [[operands[0] as string, last]];
  return intoDir(last, operands.slice(0, -1));
}
