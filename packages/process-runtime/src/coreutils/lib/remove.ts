/** Removing files and trees, as rm does and as mv does after copying across file systems. */
import { ERRNO, SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";
import type { Stat } from "../../../../protocol/src/sys/index.ts";
import { errnoOf, quote, strerror } from "./errors.ts";
import { isDir, joinPath, readDir, statPath, typeName } from "./fs.ts";
import type { Run } from "./util.ts";
import { writeAll } from "./io.ts";
import { utf8 } from "./bytes.ts";

const { at: AT, access: ACCESS } = SYSCALL_FLAGS;

export type RemoveSettings = {
  readonly recursive: boolean;
  /** `-d`: remove empty directories without `-r`. */
  readonly emptyDirs: boolean;
  readonly force: boolean;
  readonly verbose: boolean;
  /** Asks before each removal (`-i`), or only for write-protected files when stdin is a terminal. */
  readonly interactive: "always" | "write-protected" | "never";
};

/** Reads one answer line from stdin; yes when it starts with `y` or `Y`. */
function ask(run: Run, question: string): boolean {
  run.out.flush();
  writeAll(run.sys, 2, utf8(`${run.name}: ${question} `));
  let answer = "";
  for (let chunk = run.sys.read(0, 1); chunk.byteLength > 0; chunk = run.sys.read(0, 1)) {
    const char = String.fromCharCode(chunk[0] as number);
    if (char === "\n") break;
    answer += char;
  }
  return /^[yY]/.test(answer);
}

function writeProtected(run: Run, path: string, stat: Stat): boolean {
  if ((stat.st_mode & SYSCALL_FLAGS.mode.S_IFMT) === SYSCALL_FLAGS.mode.S_IFLNK) return false;
  try {
    run.sys.faccessat(AT.AT_FDCWD, path, ACCESS.W_OK);
    return false;
  } catch (error) {
    return errnoOf(error) === ERRNO.EACCES;
  }
}

/** Whether to go ahead with removing `path`: false when the user said no. */
function confirm(run: Run, path: string, stat: Stat, settings: RemoveSettings, descend: boolean): boolean {
  if (settings.interactive === "never") return true;
  const kind = typeName(stat);
  if (descend) return settings.interactive !== "always" || ask(run, `descend into directory ${quote(path)}?`);
  const locked = writeProtected(run, path, stat);
  if (settings.interactive === "always")
    return ask(run, `remove ${locked ? "write-protected " : ""}${kind} ${quote(path)}?`);
  return !locked || ask(run, `remove write-protected ${kind} ${quote(path)}?`);
}

/** Removes `path` (a tree under `recursive`); true when it is gone. Errors are reported as rm reports them. */
export function remove(run: Run, path: string, settings: RemoveSettings): boolean {
  let stat: Stat;
  try {
    stat = statPath(run.sys, path, false);
  } catch (error) {
    if (!(settings.force && errnoOf(error) === ERRNO.ENOENT))
      run.error(`cannot remove ${quote(path)}: ${strerror(error)}`);
    return false;
  }
  if (isDir(stat)) {
    if (!settings.recursive && !settings.emptyDirs) {
      run.error(`cannot remove ${quote(path)}: Is a directory`);
      return false;
    }
    if (settings.recursive) {
      if (!confirm(run, path, stat, settings, true)) return false;
      let names: string[];
      try {
        names = readDir(run.sys, path);
      } catch (error) {
        run.error(`cannot remove ${quote(path)}: ${strerror(error)}`);
        return false;
      }
      let emptied = true;
      for (const name of names) emptied = remove(run, joinPath(path, name), settings) && emptied;
      if (!emptied) return false;
    }
  }
  if (!confirm(run, path, stat, settings, false)) return false;
  try {
    run.sys.unlinkat(AT.AT_FDCWD, path, isDir(stat) ? AT.AT_REMOVEDIR : 0);
  } catch (error) {
    run.error(`cannot remove ${quote(path)}: ${strerror(error)}`);
    return false;
  }
  if (settings.verbose) run.out.text(`removed ${isDir(stat) ? "directory " : ""}${quote(path)}\n`);
  return true;
}
