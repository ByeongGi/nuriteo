import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Stat } from "../../../protocol/src/sys/index.ts";
import type { Program } from "../runner.ts";
import { bin, utf8 } from "./lib/bytes.ts";
import { parseCount } from "./lib/count.ts";
import { errnoOf, quote, quotef, strerror } from "./lib/errors.ts";
import { chunks, closeInput, openInput, READ_SIZE, writeAll } from "./lib/io.ts";
import { localeQuote } from "./lib/quote.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, mode: MODE } = SYSCALL_FLAGS;

/** Where output starts: `count` units from the end, or from unit `count` (1-based) with `+`. */
type Mode = { readonly unit: "lines" | "bytes"; readonly count: number; readonly fromStart: boolean };

/** A file named on the command line, as followed: `fd` is undefined while it cannot be opened. */
type Followed = { readonly name: string; fd: number | undefined; pos: number; ino: bigint; dev: bigint };

function regular(stat: Stat): boolean {
  return (stat.st_mode & MODE.S_IFMT) === MODE.S_IFREG;
}

/** Copies `fd` from `start` to its end with pread; returns where it ended. */
function copyFrom(run: Run, fd: number, start: number): number {
  let pos = start;
  for (
    let chunk = run.sys.pread64(fd, READ_SIZE, pos);
    chunk.byteLength > 0;
    chunk = run.sys.pread64(fd, READ_SIZE, pos)
  ) {
    run.out.bytes(chunk);
    pos += chunk.byteLength;
  }
  return pos;
}

/** The offset after which the last `count` lines of a regular file begin, read backwards. */
function lastLinesStart(run: Run, fd: number, size: number, count: number, delimiter: number): number {
  if (count === 0) return size;
  let needed = count;
  let end = size;
  let first = true;
  while (end > 0) {
    const start = Math.max(0, end - READ_SIZE);
    const block = run.sys.pread64(fd, end - start, start);
    for (let at = block.byteLength - 1; at >= 0; at -= 1) {
      if (block[at] !== delimiter) continue;
      if (first && start + at === size - 1) continue;
      needed -= 1;
      if (needed === 0) return start + at + 1;
    }
    first = false;
    end = start;
  }
  return 0;
}

/** Initial output of a regular file; returns the offset following starts from. */
function tailRegular(run: Run, fd: number, size: number, mode: Mode, delimiter: number): number {
  if (mode.unit === "bytes")
    return copyFrom(
      run,
      fd,
      mode.fromStart ? Math.min(size, Math.max(mode.count - 1, 0)) : Math.max(0, size - mode.count)
    );
  if (!mode.fromStart) return copyFrom(run, fd, lastLinesStart(run, fd, size, mode.count, delimiter));
  return tailStream(run, fd, mode, String.fromCharCode(delimiter));
}

/** Initial output of anything read front to back (a pipe, a terminal, `+N` lines). */
function tailStream(run: Run, fd: number, mode: Mode, delimiter: string): number {
  let seen = 0;
  if (mode.fromStart) {
    let skip = Math.max(mode.count - 1, 0);
    for (const chunk of chunks(run.sys, fd)) {
      seen += chunk.byteLength;
      if (skip === 0) {
        run.out.bytes(chunk);
        continue;
      }
      let at = 0;
      if (mode.unit === "bytes") {
        at = Math.min(skip, chunk.byteLength);
        skip -= at;
      } else {
        for (; at < chunk.byteLength && skip > 0; at += 1) if (chunk[at] === delimiter.charCodeAt(0)) skip -= 1;
      }
      run.out.bytes(chunk.subarray(at));
    }
    return seen;
  }
  let pending = "";
  let ends: number[] = [];
  for (const chunk of chunks(run.sys, fd)) {
    seen += chunk.byteLength;
    const text = bin(chunk);
    if (mode.unit === "bytes") {
      pending = mode.count === 0 ? "" : (pending + text).slice(-mode.count);
      continue;
    }
    const base = pending.length;
    pending += text;
    for (let at = text.indexOf(delimiter); at !== -1; at = text.indexOf(delimiter, at + 1)) ends.push(base + at + 1);
    if (ends.length > mode.count + 1) {
      const cut = ends[ends.length - mode.count - 2] as number;
      pending = pending.slice(cut);
      ends = ends.slice(ends.length - mode.count - 1).map((end) => end - cut);
    }
  }
  if (mode.unit === "lines") {
    const partial = pending.length > (ends[ends.length - 1] ?? 0) ? 1 : 0;
    const drop = ends.length + partial - mode.count;
    if (drop > 0) pending = pending.slice(ends[drop - 1]);
  }
  run.out.bin(pending);
  return seen;
}

function seconds(run: Run, text: string | undefined): number {
  if (text === undefined) return 1;
  const value = /^\s*\d*\.?\d+(e[+-]?\d+)?$|^\s*\d+\.$/i.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(value)) run.fail(`invalid number of seconds: ${localeQuote(text)}`);
  return value;
}

function sleep(run: Run, interval: number): void {
  const tv_sec = Math.floor(interval);
  try {
    run.sys.nanosleep({ tv_sec, tv_nsec: Math.round((interval - tv_sec) * 1e9) });
  } catch (error) {
    if (errnoOf(error) !== ERRNO.EINTR) throw error;
  }
}

function alive(run: Run, pid: number | undefined): boolean {
  if (pid === undefined) return true;
  try {
    run.sys.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoOf(error) !== ERRNO.ESRCH;
  }
}

/** Follows `files` until none is left to follow (descriptor mode) or `pid` ends. */
function follow(
  run: Run,
  files: Followed[],
  byName: boolean,
  interval: number,
  pid: number | undefined,
  headers: boolean,
  lastShown: { index: number }
): void {
  const show = (index: number) => {
    if (headers && lastShown.index !== index) run.out.text(`\n==> ${(files[index] as Followed).name} <==\n`);
    lastShown.index = index;
  };
  for (;;) {
    const ending = !alive(run, pid);
    files.forEach((file, index) => {
      if (byName) reopen(run, file);
      if (file.fd === undefined) return;
      const stat = run.sys.fstat(file.fd);
      if (stat.st_size < file.pos) {
        run.error(`${quotef(file.name)}: file truncated`);
        file.pos = 0;
      }
      if (stat.st_size === file.pos) return;
      show(index);
      file.pos = copyFrom(run, file.fd, file.pos);
    });
    run.out.flush();
    if (ending || (!byName && files.every((file) => file.fd === undefined))) return;
    sleep(run, interval);
  }
}

/** `-F`: notices a file that appeared, was replaced, or went away, as GNU reports each. */
function reopen(run: Run, file: Followed): void {
  let stat: Stat;
  try {
    stat = run.sys.newfstatat(AT.AT_FDCWD, file.name, 0);
  } catch (error) {
    if (file.fd !== undefined) {
      run.error(`${quote(file.name)} has become inaccessible: ${strerror(error)}`);
      run.sys.close(file.fd);
      file.fd = undefined;
    }
    return;
  }
  if (file.fd !== undefined && stat.st_ino === file.ino && stat.st_dev === file.dev) return;
  const replaced = file.fd !== undefined;
  try {
    const fd = openInput(run.sys, file.name);
    if (file.fd !== undefined) run.sys.close(file.fd);
    Object.assign(file, { fd, pos: 0, ino: stat.st_ino, dev: stat.st_dev });
    run.error(`${quote(file.name)} has ${replaced ? "been replaced" : "appeared"};  following new file`, run.status);
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
  }
}

const tail = utility({
  name: "tail",
  usage: "[OPTION]... [FILE]...",
  summary:
    "Print the last 10 lines of each FILE to standard output; with more than one FILE, precede each with a header.\nWith no FILE, or when FILE is -, read standard input. NUM may have a multiplier suffix: b 512, kB 1000, K 1024, MB 1000*1000, M 1024*1024, and so on; -NUM is -n NUM.\nFollowing polls each regular FILE every -s seconds; pipes are not followed.",
  digits: "n",
  options: [
    {
      key: "c",
      short: "c",
      long: "bytes",
      arg: "required",
      value: "[+]NUM",
      help: "output the last NUM bytes; or use -c +NUM to output starting with byte NUM of each file"
    },
    {
      key: "f",
      short: "f",
      long: "follow",
      arg: "optional",
      value: "{name|descriptor}",
      help: "output appended data as the file grows; -f and --follow mean --follow=descriptor"
    },
    { key: "F", short: "F", help: "same as --follow=name --retry" },
    {
      key: "n",
      short: "n",
      long: "lines",
      arg: "required",
      value: "[+]NUM",
      help: "output the last NUM lines, instead of the last 10; or use -n +NUM to skip NUM-1 lines at the start"
    },
    { key: "pid", long: "pid", arg: "required", value: "PID", help: "with -f, terminate after process ID, PID dies" },
    { key: "q", short: "q", long: "quiet", help: "never output headers giving file names" },
    { key: "q", long: "silent", help: "same as --quiet" },
    { key: "retry", long: "retry", help: "keep trying to open a file if it is inaccessible" },
    {
      key: "s",
      short: "s",
      long: "sleep-interval",
      arg: "required",
      value: "N",
      help: "with -f, sleep for approximately N seconds (default 1.0) between iterations"
    },
    { key: "v", short: "v", long: "verbose", help: "always output headers giving file names" },
    { key: "z", short: "z", long: "zero-terminated", help: "line delimiter is NUL, not newline" }
  ],
  main(run) {
    const { options } = run;
    const unit = options.last("c", "n") === "c" ? "bytes" : "lines";
    let mode: Mode = { unit, count: 10, fromStart: false };
    const given = options.value(unit === "bytes" ? "c" : "n");
    if (given !== undefined) {
      try {
        const { sign, value } = parseCount(given, unit);
        mode = { unit, count: value, fromStart: sign === "+" };
      } catch (error) {
        run.fail((error as Error).message);
      }
    }
    const followMode = options.has("F") ? "name" : options.has("f") ? (options.value("f") ?? "descriptor") : undefined;
    if (followMode !== undefined && followMode !== "name" && followMode !== "descriptor") {
      run.fail(
        `invalid argument ${quote(followMode)} for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.`
      );
    }
    const interval = seconds(run, options.value("s"));
    const pidText = options.value("pid");
    let pid: number | undefined;
    if (pidText !== undefined) {
      if (!/^\d+$/.test(pidText)) run.fail(`invalid PID: ${localeQuote(pidText)}`);
      pid = Number(pidText);
    }
    const retry = options.has("F") || options.has("retry");
    const operands = run.operands.length === 0 ? ["-"] : run.operands;
    const headers = options.last("q", "v") === "v" || (options.last("q", "v") === undefined && operands.length > 1);
    const delimiter = options.has("z") ? 0 : 10;
    const followed: Followed[] = [];
    const lastShown = { index: -1 };
    for (const operand of operands) {
      const file: Followed = { name: operand, fd: undefined, pos: 0, ino: 0n, dev: 0n };
      try {
        file.fd = openInput(run.sys, operand);
      } catch (error) {
        run.error(`cannot open ${quote(operand)} for reading: ${strerror(error)}`);
        if (followMode === "name" && retry && operand !== "-") followed.push(file);
        continue;
      }
      const fd = file.fd;
      if (headers)
        run.out.text(`${lastShown.index === -1 ? "" : "\n"}==> ${operand === "-" ? "standard input" : operand} <==\n`);
      lastShown.index = followed.length;
      let keep = false;
      try {
        const stat = run.sys.fstat(fd);
        if (regular(stat)) {
          file.pos = tailRegular(run, fd, stat.st_size, mode, delimiter);
          Object.assign(file, { ino: stat.st_ino, dev: stat.st_dev });
          keep = followMode !== undefined;
        } else tailStream(run, fd, mode, String.fromCharCode(delimiter));
      } catch (error) {
        run.error(`error reading ${quote(operand)}: ${strerror(error)}`);
      }
      if (keep) followed.push(file);
      else closeInput(run.sys, fd);
    }
    if (followMode !== undefined && followed.length > 0) {
      run.out.flush();
      follow(run, followed, followMode === "name", interval, pid, headers, lastShown);
    }
    return 0;
  }
});

/** GNU's obsolete first argument `+NUM[bcl][f]` or `-NUM[bcl][f]` with at most one file, rewritten as options. */
function obsolete(argv: readonly string[]): readonly string[] {
  const match = /^([+-])(\d+)([bcl]?)(f?)$/.exec(argv[1] ?? "");
  if (match === null || argv.length > 3 || (match[1] === "-" && match[3] === "" && match[4] === "")) return argv;
  const [, sign = "", digits = "", unit = "", follows = ""] = match;
  const value = `${sign === "+" ? "+" : ""}${digits}${unit === "b" ? "b" : ""}`;
  return [
    argv[0] as string,
    unit === "c" || unit === "b" ? "-c" : "-n",
    value,
    ...(follows === "f" ? ["-f"] : []),
    ...argv.slice(2)
  ];
}

const program: Program = (context) => {
  const { argv } = context;
  if (/^-\d+[bcl]?f?$/.test(argv[1] ?? "") && argv.length > 3) {
    writeAll(context.sys, 2, utf8(`tail: option used in invalid context -- ${(argv[1] as string)[1] as string}\n`));
    return 1;
  }
  return tail({ ...context, argv: obsolete(argv) });
};
export default program;
