import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { errnoOf, quote, strerror } from "./lib/errors.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT } = SYSCALL_FLAGS;

/** Removes the directory `path`; false when it failed (reported unless ignored as non-empty). */
function remove(run: Run, path: string, parent: boolean): boolean {
  if (run.options.has("v")) run.out.text(`rmdir: removing directory, ${quote(path)}\n`);
  try {
    run.sys.unlinkat(AT.AT_FDCWD, path, AT.AT_REMOVEDIR);
    return true;
  } catch (error) {
    const errno = errnoOf(error);
    const nonEmpty = errno === ERRNO.ENOTEMPTY || errno === ERRNO.EEXIST;
    if (!(nonEmpty && run.options.has("ignore")))
      run.error(`failed to remove ${parent ? "directory " : ""}${quote(path)}: ${strerror(error)}`);
    return false;
  }
}

export default utility({
  name: "rmdir",
  usage: "[OPTION]... DIRECTORY...",
  summary: "Remove the DIRECTORY(ies), if they are empty.",
  options: [
    { key: "ignore", long: "ignore-fail-on-non-empty", help: "ignore each failure to remove a non-empty directory" },
    {
      key: "p",
      short: "p",
      long: "parents",
      help: "remove DIRECTORY and its ancestors; e.g., 'rmdir -p a/b' is similar to 'rmdir a/b a'"
    },
    { key: "v", short: "v", long: "verbose", help: "output a diagnostic for every directory processed" }
  ],
  main(run) {
    if (run.operands.length === 0) run.usage("missing operand");
    for (const operand of run.operands) {
      if (!remove(run, operand, false) || !run.options.has("p")) continue;
      let path = operand.replace(/\/+$/, "");
      for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/")) {
        path = path.slice(0, slash).replace(/\/+$/, "");
        if (path === "" || !remove(run, path, true)) break;
      }
    }
    return 0;
  }
});
