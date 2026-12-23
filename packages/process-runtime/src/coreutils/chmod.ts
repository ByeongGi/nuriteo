import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Program } from "../runner.ts";
import { quote, quotef, strerror } from "./lib/errors.ts";
import { currentUmask, isDir, isSymlink, joinPath, permString, readDir, statPath, tryStat } from "./lib/fs.ts";
import { applyMode, parseMode, usesUmask } from "./lib/mode.ts";
import type { ModeChange } from "./lib/mode.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT } = SYSCALL_FLAGS;

const octal = (mode: number) => mode.toString(8).padStart(4, "0");

type Settings = { readonly change: ModeChange; readonly umask: number; readonly quiet: boolean };

function change(run: Run, path: string, settings: Settings, operand: boolean): void {
  const { sys, options } = run;
  const report = (message: string) => (settings.quiet ? (run.status = 1) : run.error(message));
  let stat;
  try {
    stat = statPath(sys, path, operand);
  } catch (error) {
    const dangling = operand && tryStat(sys, path, false) !== undefined;
    report(
      dangling
        ? `cannot operate on dangling symlink ${quote(path)}`
        : `cannot access ${quote(path)}: ${strerror(error)}`
    );
    return;
  }
  if (isSymlink(stat)) return;
  const before = stat.st_mode & 0o7777;
  const after = applyMode(settings.change, before, isDir(stat), settings.umask);
  try {
    if (after !== before) sys.fchmodat(AT.AT_FDCWD, path, after);
  } catch (error) {
    report(`changing permissions of ${quote(path)}: ${strerror(error)}`);
    return;
  }
  if (options.has("v") || (options.has("c") && after !== before)) {
    run.out.text(
      after === before
        ? `mode of ${quote(path)} retained as ${octal(after)} (${permString(after)})\n`
        : `mode of ${quote(path)} changed from ${octal(before)} (${permString(before)}) to ${octal(after)} (${permString(after)})\n`
    );
  }
  if (usesUmask(settings.change)) {
    const naive = applyMode(settings.change, before, isDir(stat), 0);
    if ((after & ~naive) !== 0)
      report(`${quotef(path)}: new permissions are ${permString(after)}, not ${permString(naive)}`);
  }
  if (options.has("R") && isDir(stat)) {
    let names: string[];
    try {
      names = readDir(sys, path);
    } catch (error) {
      report(`cannot read directory ${quote(path)}: ${strerror(error)}`);
      return;
    }
    for (const name of names) change(run, joinPath(path, name), settings, false);
  }
}

/** A dash-mode such as `-w` or `-rx`, which chmod takes as MODE rather than as options. */
const DASH_MODE = /^-(?!-)[rwxXstugoa=+,0-7-]+$/;

/** chmod's body, given the MODE that came as a dash-mode argument, if one did. */
function chmod(dashMode: string | undefined): Program {
  return utility({
    name: "chmod",
    usage: "[OPTION]... MODE[,MODE]... FILE...\n  or:  chmod [OPTION]... OCTAL-MODE FILE...",
    summary: "Change the mode of each FILE to MODE.",
    options: [
      { key: "c", short: "c", long: "changes", help: "like verbose but report only when a change is made" },
      { key: "f", short: "f", long: "silent", help: "suppress most error messages" },
      { key: "f", long: "quiet", help: "suppress most error messages" },
      { key: "v", short: "v", long: "verbose", help: "output a diagnostic for every file processed" },
      {
        key: "R",
        short: "R",
        long: "recursive",
        help: "change files and directories recursively; symbolic links met inside are skipped"
      }
    ],
    main(run) {
      const operands = dashMode === undefined ? run.operands : [dashMode, ...run.operands];
      if (operands.length === 0) run.usage("missing operand");
      const [text, ...files] = operands as [string, ...string[]];
      if (files.length === 0) run.usage(`missing operand after ${quote(text)}`);
      const parsed = parseMode(text);
      if (parsed === undefined) return run.usage(`invalid mode: ${quote(text)}`);
      const settings: Settings = { change: parsed, umask: currentUmask(run.sys), quiet: run.options.has("f") };
      for (const file of files) change(run, file, settings, true);
      return 0;
    }
  });
}

const program: Program = (context) => {
  const end = context.argv.indexOf("--");
  const at = context.argv.findIndex((arg, index) => index > 0 && (end === -1 || index < end) && DASH_MODE.test(arg));
  if (at === -1) return chmod(undefined)(context);
  return chmod(context.argv[at])({ ...context, argv: context.argv.filter((_, index) => index !== at) });
};

export default program;
