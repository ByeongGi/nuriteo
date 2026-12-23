import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { lastComponent } from "./basename.ts";
import { attempt, errnoOf, errnoText, quote, quotef, strerror } from "./lib/errors.ts";
import { canonicalize, isDir, isSymlink, joinPath, relativePath, sameFile, statPath, tryStat } from "./lib/fs.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT } = SYSCALL_FLAGS;

/** The directory part of `path` for `-r`: `.` when it has none. */
function parentOf(path: string): string {
  const slash = path.replace(/\/+$/, "").lastIndexOf("/");
  return slash === -1 ? "." : slash === 0 ? "/" : path.slice(0, slash);
}

function link(run: Run, source: string, dest: string): void {
  const { options, sys } = run;
  const symbolic = options.has("s");
  if (!symbolic) {
    const stat = attempt(() => statPath(sys, source, false));
    if ("errno" in stat) return run.error(`failed to access ${quote(source)}: ${errnoText(stat.errno)}`);
    if (isDir(stat)) return run.error(`${quotef(source)}: hard link not allowed for directory`);
  }
  if (options.has("f")) {
    const existing = tryStat(sys, dest, false);
    if (existing !== undefined) {
      if (isDir(existing)) return run.error(`${quotef(dest)}: cannot overwrite directory`);
      const same = tryStat(sys, source, false);
      if (same !== undefined && sameFile(same, existing))
        return run.error(`${quote(source)} and ${quote(dest)} are the same file`);
      try {
        sys.unlinkat(AT.AT_FDCWD, dest, 0);
      } catch (error) {
        return run.error(`cannot remove ${quote(dest)}: ${strerror(error)}`);
      }
    }
  }
  let value = source;
  if (symbolic && options.has("r")) {
    const here = sys.getcwd(4096);
    value = relativePath(canonicalize(sys, parentOf(dest), "none", here), canonicalize(sys, source, "none", here));
  }
  try {
    if (symbolic) sys.symlinkat(value, AT.AT_FDCWD, dest);
    else sys.linkat(AT.AT_FDCWD, source, AT.AT_FDCWD, dest, 0);
  } catch (error) {
    const message = strerror(error);
    if (symbolic) return run.error(`failed to create symbolic link ${quote(dest)}: ${message}`);
    if (errnoOf(error) === ERRNO.EEXIST) return run.error(`failed to create hard link ${quote(dest)}: ${message}`);
    return run.error(`failed to create hard link ${quote(dest)} => ${quote(source)}: ${message}`);
  }
  if (options.has("v")) run.out.text(`${quote(dest)} ${symbolic ? "->" : "=>"} ${quote(value)}\n`);
}

export default utility({
  name: "ln",
  usage:
    "[OPTION]... [-T] TARGET LINK_NAME\n  or:  ln [OPTION]... TARGET\n  or:  ln [OPTION]... TARGET... DIRECTORY\n  or:  ln [OPTION]... -t DIRECTORY TARGET...",
  summary:
    "Create a link to TARGET with the name LINK_NAME, or links to each TARGET in DIRECTORY. Hard links by default.",
  options: [
    { key: "f", short: "f", long: "force", help: "remove existing destination files" },
    {
      key: "n",
      short: "n",
      long: "no-dereference",
      help: "treat LINK_NAME as a normal file if it is a symbolic link to a directory"
    },
    { key: "r", short: "r", long: "relative", help: "with -s, create links relative to link location" },
    { key: "s", short: "s", long: "symbolic", help: "make symbolic links instead of hard links" },
    {
      key: "t",
      short: "t",
      long: "target-directory",
      arg: "required",
      value: "DIRECTORY",
      help: "specify the DIRECTORY in which to create the links"
    },
    { key: "T", short: "T", long: "no-target-directory", help: "treat LINK_NAME as a normal file always" },
    { key: "v", short: "v", long: "verbose", help: "print name of each linked file" }
  ],
  main(run) {
    const { options, operands, sys } = run;
    const into = options.value("t");
    if (operands.length === 0) run.usage("missing file operand");
    const isDirectory = (path: string) => {
      const own = tryStat(sys, path, false);
      if (own === undefined || (options.has("n") && isSymlink(own))) return false;
      return isDir(tryStat(sys, path, true) ?? own);
    };
    let directory: string | undefined = into;
    let sources = operands;
    if (into === undefined && !options.has("T")) {
      const last = operands[operands.length - 1] as string;
      if (operands.length === 1) directory = ".";
      else if (operands.length > 2 || isDirectory(last)) {
        directory = last;
        sources = operands.slice(0, -1);
      }
    }
    if (directory !== undefined) {
      const stat = attempt(() => statPath(sys, directory, true));
      if ("errno" in stat) return run.fail(`target ${quote(directory)}: ${errnoText(stat.errno)}`);
      if (!isDir(stat)) run.fail(`target ${quote(directory)}: Not a directory`);
      for (const source of sources)
        link(
          run,
          source,
          directory === "." && into === undefined ? lastComponent(source) : joinPath(directory, lastComponent(source))
        );
      return 0;
    }
    if (operands.length > 2) run.usage(`extra operand ${quote(operands[2] as string)}`);
    if (operands.length < 2) run.usage(`missing destination file operand after ${quote(operands[0] as string)}`);
    link(run, operands[0] as string, operands[1] as string);
    return 0;
  }
});
