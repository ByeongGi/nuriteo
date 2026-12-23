import { copy, plan } from "./lib/copy.ts";
import type { CopySettings } from "./lib/copy.ts";
import { utility } from "./lib/util.ts";

export default utility({
  name: "cp",
  usage:
    "[OPTION]... [-T] SOURCE DEST\n  or:  cp [OPTION]... SOURCE... DIRECTORY\n  or:  cp [OPTION]... -t DIRECTORY SOURCE...",
  summary: "Copy SOURCE to DEST, or multiple SOURCE(s) to DIRECTORY. Data is copied byte for byte in 64 KiB chunks.",
  options: [
    { key: "a", short: "a", long: "archive", help: "same as -dR -p" },
    { key: "d", short: "d", help: "same as -P" },
    {
      key: "f",
      short: "f",
      long: "force",
      help: "if an existing destination file cannot be opened, remove it and try again"
    },
    { key: "L", short: "L", long: "dereference", help: "always follow symbolic links in SOURCE" },
    { key: "n", short: "n", long: "no-clobber", help: "do not overwrite an existing file" },
    { key: "P", short: "P", long: "no-dereference", help: "never follow symbolic links in SOURCE" },
    { key: "p", short: "p", help: "preserve mode, ownership and timestamps" },
    { key: "R", short: "R", long: "recursive", help: "copy directories recursively" },
    { key: "R", short: "r", help: "same as -R" },
    {
      key: "t",
      short: "t",
      long: "target-directory",
      arg: "required",
      value: "DIRECTORY",
      help: "copy all SOURCE arguments into DIRECTORY"
    },
    { key: "T", short: "T", long: "no-target-directory", help: "treat DEST as a normal file" },
    { key: "v", short: "v", long: "verbose", help: "explain what is being done" }
  ],
  main(run) {
    const { options } = run;
    const recursive = options.has("R") || options.has("a");
    const link = options.last("L", "P", "d", "a");
    const settings: CopySettings = {
      recursive,
      dereference: link === "L" ? "always" : link !== undefined || recursive ? "never" : "operands",
      preserve: options.has("p") || options.has("a"),
      force: options.has("f"),
      noClobber: options.last("n", "f") === "n",
      verbose: options.has("v")
    };
    for (const [source, dest] of plan(run, options.value("t"), options.has("T"))) copy(run, source, dest, settings);
    return 0;
  }
});
