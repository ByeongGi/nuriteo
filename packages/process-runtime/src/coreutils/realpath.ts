import { canonicalize, relativePath } from "./lib/fs.ts";
import type { Existence } from "./lib/fs.ts";
import { quotef, strerror } from "./lib/errors.ts";
import { utility } from "./lib/util.ts";

export default utility({
  name: "realpath",
  usage: "[OPTION]... FILE...",
  summary: "Print the resolved absolute file name; all but the last component must exist.",
  options: [
    { key: "e", short: "e", long: "canonicalize-existing", help: "all components of the path must exist" },
    { key: "m", short: "m", long: "canonicalize-missing", help: "no path components need exist or be a directory" },
    { key: "s", short: "s", long: "strip", help: "don't expand symlinks" },
    { key: "s", long: "no-symlinks", help: "don't expand symlinks" },
    { key: "q", short: "q", long: "quiet", help: "suppress most error messages" },
    {
      key: "relative-to",
      long: "relative-to",
      arg: "required",
      value: "DIR",
      help: "print the resolved path relative to DIR"
    },
    { key: "z", short: "z", long: "zero", help: "end each output line with NUL, not newline" }
  ],
  main(run) {
    const { options, operands, sys } = run;
    if (operands.length === 0) run.usage("missing operand");
    const existence: Existence =
      options.last("e", "m") === "e" ? "all" : options.last("e", "m") === "m" ? "none" : "all-but-last";
    const links = !options.has("s");
    const here = sys.getcwd(4096);
    const resolve = (path: string): string | undefined => {
      try {
        return canonicalize(sys, path, existence, here, links);
      } catch (error) {
        const message = strerror(error);
        if (options.has("q")) run.status = 1;
        else run.error(`${quotef(path)}: ${message}`);
        return undefined;
      }
    };
    const relativeTo = options.value("relative-to");
    const base = relativeTo === undefined ? undefined : resolve(relativeTo);
    if (relativeTo !== undefined && base === undefined) return 1;
    const end = options.has("z") ? "\0" : "\n";
    for (const operand of operands) {
      const path = resolve(operand);
      if (path !== undefined) run.out.text(`${base === undefined ? path : relativePath(base, path)}${end}`);
    }
    return 0;
  }
});
