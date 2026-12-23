import { Winsize } from "../../../protocol/src/sys/index.ts";
import { errnoOf, quote } from "./lib/errors.ts";
import { CAPABILITIES, TERMINALS } from "./lib/terminfo-data.ts";
import { longName, terminal, tparm } from "./lib/terminfo.ts";
import type { TermEntry } from "./lib/terminfo.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

/** ncurses tput's statuses. */
const ABSENT = 1;
const USAGE = 2;
const UNKNOWN_TERMINAL = 3;
const UNKNOWN_CAPABILITY = 4;

const NUMERIC = new Set(TERMINALS.flatMap((entry) => Object.keys(entry.numbers)));

/** The window size of the first terminal among fds 1, 2 and 0. */
function windowSize(run: Run): { readonly cols: number; readonly lines: number } | undefined {
  for (const fd of [1, 2, 0]) {
    try {
      const size = Winsize.decode(run.sys.ioctl(fd, "TIOCGWINSZ"));
      if (size.ws_col > 0 && size.ws_row > 0) return { cols: size.ws_col, lines: size.ws_row };
    } catch (error) {
      if (errnoOf(error) === undefined) throw error;
    }
  }
  return undefined;
}

/** `cols` and `lines`: COLUMNS and LINES, then the terminal's size, then the entry; with -T only the entry. */
function screen(run: Run, cap: "cols" | "lines", entry: TermEntry): number {
  if (!run.options.has("T")) {
    const variable = run.env[cap === "cols" ? "COLUMNS" : "LINES"];
    if (variable !== undefined && /^\d+$/.test(variable) && Number(variable) > 0) return Number(variable);
    const size = windowSize(run);
    if (size !== undefined) return size[cap];
  }
  return entry.numbers[cap] ?? -1;
}

export default utility({
  name: "tput",
  usage: "[-T TERM] [-x] CAPNAME [PARAMETER]...",
  summary:
    "Print the terminfo capability CAPNAME for the terminal type TERM (default $TERM), expanding PARAMETERs into it. Built-in types: xterm-256color, xterm and dumb. Booleans answer through the status: 0 present, 1 absent; 3 means an unknown terminal, 4 an unknown capability. 'clear' and 'longname' are supported; init and reset are not.",
  usageStatus: USAGE,
  options: [
    {
      key: "T",
      short: "T",
      arg: "required",
      value: "TERM",
      help: "use this instead of $TERM; also ignore LINES and COLUMNS"
    },
    { key: "x", short: "x", help: "do not try to clear scrollback" }
  ],
  main(run) {
    const [first, ...args] = run.operands;
    const cap = first ?? run.usage("missing capability name");
    const name = run.options.value("T") ?? run.env["TERM"];
    if (name === undefined || name === "") return run.fail("No value for $TERM and no -T specified", USAGE);
    const entry = terminal(name) ?? run.fail(`unknown terminal "${name}"`, UNKNOWN_TERMINAL);
    if (cap === "longname") {
      run.out.text(longName(entry));
      return 0;
    }
    if (cap === "clear") {
      const clear = entry.strings["clear"];
      if (clear === undefined) return ABSENT;
      run.out.bin(clear + (run.options.has("x") ? "" : (entry.strings["E3"] ?? "")));
      return 0;
    }
    if (cap === "cols" || cap === "lines") {
      run.out.text(`${screen(run, cap, entry)}\n`);
      return 0;
    }
    if (entry.booleans.includes(cap)) return 0;
    const number = entry.numbers[cap];
    if (number !== undefined || NUMERIC.has(cap)) {
      run.out.text(`${number ?? -1}\n`);
      return 0;
    }
    const string = entry.strings[cap];
    if (string !== undefined) {
      run.out.bin(
        tparm(
          string,
          args.map((arg) => (/^-?\d+$/.test(arg) ? Number(arg) : arg))
        )
      );
      return 0;
    }
    if (CAPABILITIES.has(cap)) return ABSENT;
    run.error(`unknown terminfo capability ${quote(cap)}`);
    return UNKNOWN_CAPABILITY;
  }
});
