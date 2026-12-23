import { utility } from "./lib/util.ts";
import { statPath, sameFile, tryStat } from "./lib/fs.ts";

export default utility({
  name: "pwd",
  usage: "[OPTION]...",
  summary: "Print the full filename of the current working directory.",
  options: [
    { key: "L", short: "L", long: "logical", help: "use PWD from environment, even if it contains symlinks" },
    { key: "P", short: "P", long: "physical", help: "resolve all symlinks (the default)" }
  ],
  main(run) {
    if (run.operands.length > 0) run.error("ignoring non-option arguments", 0);
    const physical = run.sys.getcwd(4096);
    const logical = run.env["PWD"];
    if (
      run.options.last("L", "P") === "L" &&
      logical !== undefined &&
      logical.startsWith("/") &&
      !/(^|\/)\.\.?(\/|$)/.test(logical)
    ) {
      const here = tryStat(run.sys, logical, true);
      if (here !== undefined && sameFile(here, statPath(run.sys, ".", true))) {
        run.out.text(`${logical}\n`);
        return 0;
      }
    }
    run.out.text(`${physical}\n`);
    return 0;
  }
});
