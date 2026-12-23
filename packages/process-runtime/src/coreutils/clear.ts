import { utf8 } from "./lib/bytes.ts";
import { quote } from "./lib/errors.ts";
import { writeAll } from "./lib/io.ts";
import { terminal } from "./lib/terminfo.ts";
import { utility } from "./lib/util.ts";

export default utility({
  name: "clear",
  usage: "[-T TERM] [-x]",
  summary:
    "Clear the screen and its scrollback, as ncurses clear does, for the terminal type TERM (default $TERM). Built-in types: xterm-256color, xterm and dumb.",
  options: [
    { key: "T", short: "T", arg: "required", value: "TERM", help: "use this instead of $TERM" },
    { key: "x", short: "x", help: "do not try to clear scrollback" }
  ],
  main(run) {
    const [extra] = run.operands;
    if (extra !== undefined) run.usage(`extra operand ${quote(extra)}`);
    const name = run.options.value("T") ?? run.env["TERM"];
    const entry = name === undefined || name === "" ? undefined : terminal(name);
    if (entry === undefined) {
      writeAll(
        run.sys,
        2,
        utf8(
          name === undefined || name === ""
            ? "TERM environment variable not set.\n"
            : `'${name}': unknown terminal type.\n`
        )
      );
      return 1;
    }
    const clear = entry.strings["clear"];
    if (clear === undefined) return 1;
    run.out.bin(clear + (run.options.has("x") ? "" : (entry.strings["E3"] ?? "")));
    return 0;
  }
});
