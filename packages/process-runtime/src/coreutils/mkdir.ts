import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { errnoOf, quote, strerror } from "./lib/errors.ts";
import { currentUmask, isDir, tryStat } from "./lib/fs.ts";
import { applyMode, parseMode } from "./lib/mode.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT } = SYSCALL_FLAGS;

/** Creates `path` with `mode` exactly, or `0777` less the umask when undefined. Throws the syscall error. */
function create(run: Run, path: string, mode: number | undefined): void {
  run.sys.mkdirat(AT.AT_FDCWD, path, mode === undefined ? 0o777 : mode & 0o777);
  if (mode !== undefined) run.sys.fchmodat(AT.AT_FDCWD, path, mode);
  if (run.options.has("v")) run.out.text(`mkdir: created directory ${quote(path)}\n`);
}

/** `mkdir -p`: each missing ancestor with the default mode (plus u+wx), then `path` itself. */
function createParents(run: Run, path: string, mode: number | undefined): void {
  const parts = path.split("/");
  const prefixes: string[] = [];
  for (let at = 0; at < parts.length; at += 1) {
    if (parts[at] === "") continue;
    prefixes.push(parts.slice(0, at + 1).join("/") || "/");
  }
  const ancestors = (0o777 & ~currentUmask(run.sys)) | 0o300;
  for (const [index, prefix] of prefixes.entries()) {
    const last = index === prefixes.length - 1;
    try {
      create(run, prefix, last ? mode : ancestors);
    } catch (error) {
      if (errnoOf(error) !== ERRNO.EEXIST)
        return run.error(`cannot create directory ${quote(prefix)}: ${strerror(error)}`);
      const stat = tryStat(run.sys, prefix, true);
      if (stat === undefined || !isDir(stat))
        return run.error(`cannot create directory ${quote(prefix)}: ${last ? "File exists" : "Not a directory"}`);
    }
  }
}

export default utility({
  name: "mkdir",
  usage: "[OPTION]... DIRECTORY...",
  summary: "Create the DIRECTORY(ies), if they do not already exist.",
  options: [
    {
      key: "m",
      short: "m",
      long: "mode",
      arg: "required",
      value: "MODE",
      help: "set file mode (as in chmod), not a=rwx - umask"
    },
    { key: "p", short: "p", long: "parents", help: "no error if existing, make parent directories as needed" },
    { key: "v", short: "v", long: "verbose", help: "print a message for each created directory" }
  ],
  main(run) {
    const { options, operands } = run;
    if (operands.length === 0) run.usage("missing operand");
    const text = options.value("m");
    let mode: number | undefined;
    if (text !== undefined) {
      const change = parseMode(text);
      if (change === undefined) return run.fail(`invalid mode ${quote(text)}`);
      mode = applyMode(change, 0o777, true, currentUmask(run.sys));
    }
    for (const operand of operands) {
      if (options.has("p")) {
        createParents(run, operand, mode);
        continue;
      }
      try {
        create(run, operand, mode);
      } catch (error) {
        run.error(`cannot create directory ${quote(operand)}: ${strerror(error)}`);
      }
    }
    return 0;
  }
});
