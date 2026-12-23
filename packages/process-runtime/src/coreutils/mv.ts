import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { copy, plan } from "./lib/copy.ts";
import { errnoOf, quote, strerror } from "./lib/errors.ts";
import { canonicalize, isDir, sameFile, statPath, tryStat } from "./lib/fs.ts";
import { remove } from "./lib/remove.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, rename: RENAME } = SYSCALL_FLAGS;

function move(run: Run, source: string, dest: string): void {
  const { sys, options } = run;
  let stat;
  try {
    stat = statPath(sys, source, false);
  } catch (error) {
    return run.error(`cannot stat ${quote(source)}: ${strerror(error)}`);
  }
  const existing = tryStat(sys, dest, false);
  if (existing !== undefined) {
    if (options.last("n", "f") === "n") return;
    if (sameFile(existing, stat)) return run.error(`${quote(source)} and ${quote(dest)} are the same file`);
    if (isDir(stat) && !isDir(existing))
      return run.error(`cannot overwrite non-directory ${quote(dest)} with directory ${quote(source)}`);
    if (!isDir(stat) && isDir(existing))
      return run.error(`cannot overwrite directory ${quote(dest)} with non-directory`);
  }
  if (isDir(stat)) {
    const here = sys.getcwd(4096);
    const from = canonicalize(sys, source, "none", here);
    if (canonicalize(sys, dest, "none", here).startsWith(`${from}/`))
      return run.error(`cannot move ${quote(source)} to a subdirectory of itself, ${quote(dest)}`);
  }
  try {
    sys.renameat2(AT.AT_FDCWD, source, AT.AT_FDCWD, dest, options.last("n", "f") === "n" ? RENAME.RENAME_NOREPLACE : 0);
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === ERRNO.EEXIST && options.last("n", "f") === "n") return;
    if (errno !== ERRNO.EXDEV) return run.error(`cannot move ${quote(source)} to ${quote(dest)}: ${strerror(error)}`);
    const settings = {
      recursive: true,
      dereference: "never",
      preserve: true,
      force: true,
      noClobber: false,
      verbose: false
    } as const;
    if (!copy(run, source, dest, settings)) return;
    if (!remove(run, source, { recursive: true, emptyDirs: false, force: true, verbose: false, interactive: "never" }))
      return;
  }
  if (options.has("v")) run.out.text(`renamed ${quote(source)} -> ${quote(dest)}\n`);
}

export default utility({
  name: "mv",
  usage:
    "[OPTION]... [-T] SOURCE DEST\n  or:  mv [OPTION]... SOURCE... DIRECTORY\n  or:  mv [OPTION]... -t DIRECTORY SOURCE...",
  summary:
    "Rename SOURCE to DEST, or move SOURCE(s) to DIRECTORY. Across file systems it copies, then removes the source.",
  options: [
    { key: "f", short: "f", long: "force", help: "do not prompt before overwriting" },
    { key: "n", short: "n", long: "no-clobber", help: "do not overwrite an existing file" },
    {
      key: "t",
      short: "t",
      long: "target-directory",
      arg: "required",
      value: "DIRECTORY",
      help: "move all SOURCE arguments into DIRECTORY"
    },
    { key: "T", short: "T", long: "no-target-directory", help: "treat DEST as a normal file" },
    { key: "v", short: "v", long: "verbose", help: "explain what is being done" }
  ],
  main(run) {
    for (const [source, dest] of plan(run, run.options.value("t"), run.options.has("T"))) move(run, source, dest);
    return 0;
  }
});
