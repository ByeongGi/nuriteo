import { canonicalize, readLink } from "./lib/fs.ts";
import type { Existence } from "./lib/fs.ts";
import { quotef, strerror } from "./lib/errors.ts";
import { utility } from "./lib/util.ts";

export default utility({
  name: "readlink",
  usage: "[OPTION]... FILE...",
  summary: "Print the value of a symbolic link or canonical file name.",
  options: [
    {
      key: "f",
      short: "f",
      long: "canonicalize",
      help: "canonicalize by following every symlink; all but the last component must exist"
    },
    { key: "e", short: "e", long: "canonicalize-existing", help: "canonicalize; all components must exist" },
    { key: "m", short: "m", long: "canonicalize-missing", help: "canonicalize; no components need exist" },
    { key: "n", short: "n", long: "no-newline", help: "do not output the trailing delimiter" },
    { key: "q", short: "q", long: "quiet", help: "suppress most error messages (the default)" },
    { key: "q", short: "s", long: "silent", help: "suppress most error messages (the default)" },
    { key: "v", short: "v", long: "verbose", help: "report error messages" },
    { key: "z", short: "z", long: "zero", help: "end each output line with NUL, not newline" }
  ],
  main(run) {
    const { options, operands, sys } = run;
    if (operands.length === 0) run.usage("missing operand");
    const mode = options.last("f", "e", "m");
    const existence: Existence | undefined =
      mode === "f" ? "all-but-last" : mode === "e" ? "all" : mode === "m" ? "none" : undefined;
    let newline = !options.has("n");
    if (!newline && operands.length > 1) {
      run.error("ignoring --no-newline with multiple arguments", 0);
      newline = true;
    }
    const verbose = options.last("q", "v") === "v";
    const end = newline ? (options.has("z") ? "\0" : "\n") : "";
    const here = existence === undefined ? "" : sys.getcwd(4096);
    for (const operand of operands) {
      try {
        const value = existence === undefined ? readLink(sys, operand) : canonicalize(sys, operand, existence, here);
        run.out.text(`${value}${end}`);
      } catch (error) {
        const message = strerror(error);
        if (verbose) run.error(`${quotef(operand)}: ${message}`);
        else run.status = 1;
      }
    }
    return 0;
  }
});
