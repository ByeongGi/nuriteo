import type { Stat } from "../../../protocol/src/sys/index.ts";
import { quote, strerror } from "./lib/errors.ts";
import { humanSize, isDir, joinPath, readDir, statPath } from "./lib/fs.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

type Settings = {
  readonly all: boolean;
  readonly maxDepth: number;
  readonly apparent: boolean;
  readonly human: boolean;
  readonly unit: number;
  /** Files and directories with more than one link already counted, by `dev:ino`. */
  readonly seen: Set<string>;
};

function show(run: Run, settings: Settings, bytes: number, path: string): void {
  run.out.text(`${settings.human ? humanSize(bytes) : String(Math.ceil(bytes / settings.unit))}\t${path}\n`);
}

/** Counts `path` and prints the lines `-a` and the depth allow; returns its size in bytes, or undefined when skipped. */
function visit(run: Run, settings: Settings, path: string, depth: number): number | undefined {
  let stat: Stat;
  try {
    stat = statPath(run.sys, path, false);
  } catch (error) {
    run.error(`cannot access ${quote(path)}: ${strerror(error)}`);
    return undefined;
  }
  if (stat.st_nlink > 1) {
    const key = `${stat.st_dev}:${stat.st_ino}`;
    if (settings.seen.has(key)) return undefined;
    settings.seen.add(key);
  }
  let bytes = settings.apparent ? stat.st_size : stat.st_blocks * 512;
  if (isDir(stat)) {
    let names: string[] = [];
    try {
      names = readDir(run.sys, path);
    } catch (error) {
      run.error(`cannot read directory ${quote(path)}: ${strerror(error)}`);
    }
    for (const name of names) bytes += visit(run, settings, joinPath(path, name), depth + 1) ?? 0;
    if (depth <= settings.maxDepth) show(run, settings, bytes, path);
  } else if (depth === 0 || (settings.all && depth <= settings.maxDepth)) show(run, settings, bytes, path);
  return bytes;
}

export default utility({
  name: "du",
  usage: "[OPTION]... [FILE]...",
  summary:
    "Summarize disk usage of the set of FILEs, recursively for directories, in 1024-byte blocks (allocated space, from st_blocks).",
  options: [
    { key: "a", short: "a", long: "all", help: "write counts for all files, not just directories" },
    { key: "b", short: "b", long: "bytes", help: "print apparent sizes in bytes" },
    { key: "c", short: "c", long: "total", help: "produce a grand total" },
    {
      key: "d",
      short: "d",
      long: "max-depth",
      arg: "required",
      value: "N",
      help: "print the total for a directory only if it is N or fewer levels below the command line argument"
    },
    { key: "h", short: "h", long: "human-readable", help: "print sizes in human readable format (e.g., 1K 234M 2G)" },
    { key: "k", short: "k", help: "like --block-size=1K" },
    { key: "s", short: "s", long: "summarize", help: "display only a total for each argument" }
  ],
  main(run) {
    const { options } = run;
    const depthText = options.value("d");
    if (depthText !== undefined && !/^\d+$/.test(depthText)) run.usage(`invalid maximum depth ${quote(depthText)}`);
    if (options.has("s") && options.has("a")) run.usage("cannot both summarize and show all entries");
    const size = options.last("b", "k", "h");
    const settings: Settings = {
      all: options.has("a"),
      maxDepth: options.has("s") ? 0 : depthText === undefined ? Infinity : Number(depthText),
      apparent: options.has("b"),
      human: size === "h",
      unit: size === "b" ? 1 : 1024,
      seen: new Set()
    };
    let total = 0;
    for (const operand of run.operands.length === 0 ? ["."] : run.operands)
      total += visit(run, settings, operand, 0) ?? 0;
    if (options.has("c")) show(run, settings, total, "total");
    return 0;
  }
});
