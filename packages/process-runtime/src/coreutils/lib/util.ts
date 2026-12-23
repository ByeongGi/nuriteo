import type { Sys } from "../../../../protocol/src/sys/index.ts";
import type { Program, ProgramContext } from "../../runner.ts";
import { helpText, parseArgs, UsageError } from "./args.ts";
import type { Opt, Options, ParseSettings } from "./args.ts";
import { strerror, UtilExit } from "./errors.ts";
import { isatty, Output, writeAll } from "./io.ts";
import { utf8 } from "./bytes.ts";

/**
 * One utility: its synopsis and option table (the single source for parsing and `--help`), and
 * its body. `parse: false` hands the body every argument untouched, for utilities whose operands
 * look like options (`echo`, `test`, `printf`, `find`, `expr`).
 */
export type Util = {
  readonly name: string;
  readonly usage: string;
  readonly summary: string;
  readonly options: readonly Opt[];
  /** The status of a usage error: 1 for most, 2 for `ls`, `grep`, `diff`, `cmp`. */
  readonly usageStatus?: number;
  /** Stop parsing options at the first operand (`env`, `xargs`, `nohup`). */
  readonly stopAtOperand?: boolean;
  /** `-NUM` is this option's value (`head -5`). */
  readonly digits?: string;
  /** An option whose value splits into arguments parsed in its place (`env -S`). */
  readonly split?: ParseSettings["split"];
  readonly parse?: false;
  /** What follows a usage error's message, when not `Try 'NAME --help' for more information.` (grep adds its synopsis, diff and cmp prefix their name). */
  readonly usageHint?: string;
  readonly main: (run: Run) => number | Promise<number>;
};

const HELP = "\0help";
const VERSION = "\0version";
const STANDARD: readonly Opt[] = [
  { key: HELP, long: "help", help: "display this help and exit" },
  { key: VERSION, long: "version", help: "output version information and exit" }
];

/** A running utility: what it was given, where it writes, and how it reports. */
export class Run {
  readonly util: Util;
  readonly context: ProgramContext;
  readonly sys: Sys;
  readonly options: Options;
  readonly operands: readonly string[];
  readonly out: Output;
  /** Set by `error`: the status to end with when the body returns normally. */
  status = 0;

  constructor(util: Util, context: ProgramContext, options: Options, operands: readonly string[]) {
    this.util = util;
    this.context = context;
    this.sys = context.sys;
    this.options = options;
    this.operands = operands;
    this.out = new Output(context.sys, 1);
  }

  /** What diagnostics call the program: `argv[0]` as given, as GNU's `program_invocation_name` is. */
  get name(): string {
    return this.context.argv[0] || this.util.name;
  }

  get env(): Readonly<Record<string, string>> {
    return this.context.env;
  }

  /** `name: message` on stderr, after what stdout holds, as coreutils' `error()` flushes first. Sets status 1. */
  error(message: string, status = 1): void {
    this.out.flush();
    try {
      writeAll(this.sys, 2, utf8(`${this.name}: ${message}\n`));
    } catch {
      // A utility without a usable stderr carries on, as one whose fprintf failed would.
    }
    this.status = status;
  }

  /** `name: message` on stderr without changing the status (grep's `warning: ...`). */
  warn(message: string): void {
    const status = this.status;
    this.error(message);
    this.status = status;
  }

  /** `error`, then the end of the utility with `status`. */
  fail(message: string, status = 1): never {
    this.error(message, status);
    throw new UtilExit(status);
  }

  /** `name: path: Permission denied` and friends. */
  fileError(path: string, error: unknown, status = 1): void {
    this.error(`${path}: ${strerror(error)}`, status);
  }

  /** A usage error, worded as getopt words it (none for a bare synopsis), then the `--help` hint unless `hint` is false. */
  usage(message?: string, hint = true): never {
    this.out.flush();
    const status = this.util.usageStatus ?? 1;
    const { name } = this;
    const { usageHint } = this.util;
    const tail = hint
      ? (usageHint ??
        `Try '${name} --help' for more information.
`)
      : "";
    try {
      writeAll(
        this.sys,
        2,
        utf8(
          `${
            message === undefined
              ? ""
              : `${name}: ${message}
`
          }${tail}`
        )
      );
    } catch {
      // As above.
    }
    throw new UtilExit(status);
  }

  isatty(fd: number): boolean {
    return isatty(this.sys, fd);
  }
}

/** The run for `context`, or the exit status when parsing ended it (`--help`, `--version`, a usage error). */
function prepare(util: Util, context: ProgramContext): Run | number {
  const args = context.argv.slice(1);
  const none = parseArgs([], [], { permute: true }).options;
  if (util.parse === false) return new Run(util, context, none, args);
  let run: Run;
  try {
    const settings = {
      permute: util.stopAtOperand !== true && context.env["POSIXLY_CORRECT"] === undefined,
      ...(util.digits === undefined ? {} : { digits: util.digits }),
      ...(util.split === undefined ? {} : { split: util.split })
    };
    const { options, operands } = parseArgs([...util.options, ...STANDARD], args, settings);
    run = new Run(util, context, options, operands);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    try {
      return new Run(util, context, none, []).usage(error.message, error.hint);
    } catch (exit) {
      if (exit instanceof UtilExit) return exit.status;
      throw exit;
    }
  }
  if (run.options.has(HELP)) run.out.text(helpText(util.name, util.usage, util.summary, util.options));
  else if (run.options.has(VERSION)) run.out.text(`${util.name} (nuriteo coreutils) 0.1\n`);
  else return run;
  run.out.flush();
  return 0;
}

/** The program for `util`: parses, runs, flushes, and turns `UtilExit` into the exit status. */
export function utility(util: Util): Program {
  return async (context) => {
    const run = prepare(util, context);
    if (typeof run === "number") return run;
    try {
      const status = await util.main(run);
      run.out.flush();
      return status === 0 ? run.status : status;
    } catch (error) {
      if (!(error instanceof UtilExit)) throw error;
      run.out.flush();
      return error.status;
    }
  };
}
