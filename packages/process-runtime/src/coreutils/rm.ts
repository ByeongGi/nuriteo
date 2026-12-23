import type { Program } from "../runner.ts";
import { quote } from "./lib/errors.ts";
import { canonicalize, isSymlink, tryStat } from "./lib/fs.ts";
import { writeAll } from "./lib/io.ts";
import { remove } from "./lib/remove.ts";
import type { RemoveSettings } from "./lib/remove.ts";
import { utility } from "./lib/util.ts";
import type { Opt } from "./lib/args.ts";
import { utf8 } from "./lib/bytes.ts";

const OPTIONS: readonly Opt[] = [
  { key: "d", short: "d", long: "dir", help: "remove empty directories" },
  { key: "f", short: "f", long: "force", help: "ignore nonexistent files and arguments, never prompt" },
  { key: "i", short: "i", help: "prompt before every removal" },
  { key: "r", short: "r", long: "recursive", help: "remove directories and their contents recursively" },
  { key: "r", short: "R", help: "same as -r" },
  { key: "v", short: "v", long: "verbose", help: "explain what is being done" }
];

const rm = utility({
  name: "rm",
  usage: "[OPTION]... [FILE]...",
  summary:
    "Remove (unlink) the FILE(s). Refuses to remove '/', '.' and '..' recursively. Without -f, asks before removing a write-protected file when standard input is a terminal.",
  options: OPTIONS,
  main(run) {
    const { options, operands, sys } = run;
    if (operands.length === 0) {
      if (options.has("f")) return 0;
      run.usage("missing operand");
    }
    const prompt = options.last("f", "i");
    const settings: RemoveSettings = {
      recursive: options.has("r"),
      emptyDirs: options.has("d"),
      force: options.has("f"),
      verbose: options.has("v"),
      interactive: prompt === "i" ? "always" : prompt === "f" || !run.isatty(0) ? "never" : "write-protected"
    };
    const here = sys.getcwd(4096);
    for (const operand of operands) {
      if (settings.recursive) {
        const last = operand.replace(/\/+$/, "").split("/").pop();
        if (last === "." || last === "..") {
          run.error(`refusing to remove '.' or '..' directory: skipping ${quote(operand)}`);
          continue;
        }
        const resolved =
          tryStat(sys, operand, false) === undefined ? undefined : canonicalize(sys, operand, "none", here);
        if (resolved === "/") {
          run.error(`it is dangerous to operate recursively on ${quote(operand)}`);
          run.error("use --no-preserve-root to override this failsafe");
          continue;
        }
      }
      const own = operand.endsWith("/") ? tryStat(sys, operand.replace(/\/+$/, ""), false) : undefined;
      if (own !== undefined && isSymlink(own)) {
        run.error(`cannot remove ${quote(operand)}: Not a directory`);
        continue;
      }
      remove(run, operand, settings);
    }
    return 0;
  }
});

/** GNU's hint when a bad option is really a file name starting with `-`. */
const program: Program = (context) => {
  const end = context.argv.indexOf("--");
  for (const [index, arg] of context.argv.entries()) {
    if (index === 0 || (end !== -1 && index >= end) || !arg.startsWith("-") || arg === "-" || arg.startsWith("--"))
      continue;
    const bad = [...arg.slice(1)].find((char) => !OPTIONS.some((opt) => opt.short === char));
    if (bad === undefined || tryStat(context.sys, arg, false) === undefined) continue;
    writeAll(
      context.sys,
      2,
      utf8(
        `rm: invalid option -- '${bad}'\nTry 'rm ./${arg}' to remove the file ${quote(arg)}.\nTry 'rm --help' for more information.\n`
      )
    );
    return 1;
  }
  return rm(context);
};

export default program;
