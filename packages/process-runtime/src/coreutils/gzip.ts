/**
 * `gzip`, `gunzip` and `zcat`, as GNU gzip 1.12 behaves: the same suffix rules, messages, exit
 * statuses (1 for an error, 2 for a warning), and file handling (the output takes the input's
 * mode and times, the input is removed unless `-k` or `-c`).
 */
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Stat } from "../../../protocol/src/sys/index.ts";
import type { Program } from "../runner.ts";
import type { Opt } from "./lib/args.ts";
import { text, utf8 } from "./lib/bytes.ts";
import { errnoOf, errnoText } from "./lib/errors.ts";
import { isDir, isSymlink, joinPath, readDir } from "./lib/fs.ts";
import { ByteSource, GzipError, GzipWriter, gunzip } from "./lib/gzip-format.ts";
import { READ_SIZE, writeAll } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, open: O, mode: M } = SYSCALL_FLAGS;

const OPTIONS: readonly Opt[] = [
  { key: "c", short: "c", long: "stdout", help: "write on standard output, keep original files unchanged" },
  { key: "c", long: "to-stdout", help: "same as --stdout" },
  { key: "d", short: "d", long: "decompress", help: "decompress" },
  { key: "d", long: "uncompress", help: "same as --decompress" },
  { key: "f", short: "f", long: "force", help: "force overwrite of output file and compress links" },
  { key: "k", short: "k", long: "keep", help: "keep (don't delete) input files" },
  { key: "l", short: "l", long: "list", help: "list compressed file contents" },
  { key: "n", short: "n", long: "no-name", help: "do not save or restore the original name and timestamp" },
  { key: "N", short: "N", long: "name", help: "save or restore the original name and timestamp" },
  { key: "q", short: "q", long: "quiet", help: "suppress all warnings" },
  { key: "r", short: "r", long: "recursive", help: "operate recursively on directories" },
  { key: "S", short: "S", long: "suffix", arg: "required", value: "SUF", help: "use suffix SUF on compressed files" },
  { key: "t", short: "t", long: "test", help: "test compressed file integrity" },
  { key: "v", short: "v", long: "verbose", help: "verbose mode" },
  ...Array.from({ length: 9 }, (_, index): Opt => ({
    key: `level${index + 1}`,
    short: String(index + 1),
    help: index === 0 ? "compress faster" : index === 8 ? "compress better" : `compression level ${index + 1}`
  })),
  { key: "level1", long: "fast", help: "same as -1" },
  { key: "level9", long: "best", help: "same as -9" }
];

/** Suffixes `-d` recognises, and what each becomes. */
const SUFFIXES: readonly (readonly [string, string])[] = [
  [".gz", ""],
  ["-gz", ""],
  [".z", ""],
  ["-z", ""],
  ["_z", ""],
  [".tgz", ".tar"],
  [".taz", ".tar"]
];

type Mode = "compress" | "decompress" | "test" | "list";

type Settings = {
  readonly mode: Mode;
  readonly stdout: boolean;
  readonly force: boolean;
  readonly keep: boolean;
  readonly name: boolean;
  readonly quiet: boolean;
  readonly recursive: boolean;
  readonly suffix: string;
  readonly verbose: boolean;
  readonly level: number;
};

/** The status GNU gzip ends with: errors win over warnings. */
class Outcome {
  status = 0;
  readonly #quiet: boolean;
  /** `-q` silences warnings and, as gzip 1.12 measured, their status too. */
  constructor(quiet: boolean) {
    this.#quiet = quiet;
  }
  error(): void {
    this.status = 1;
  }
  warning(): void {
    if (this.status === 0 && !this.#quiet) this.status = 2;
  }
}

function base(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash + 1);
}

/** `name: message` without the status change `Run.error` makes; gzip keeps its own. */
function say(run: Run, message: string): void {
  run.out.flush();
  try {
    writeAll(run.sys, 2, utf8(`gzip: ${message}\n`));
  } catch {
    // Nowhere to report.
  }
}

/** A decompression error, which GNU gzip puts on a line of its own. */
function sayData(run: Run, message: string): void {
  run.out.flush();
  try {
    writeAll(run.sys, 2, utf8(`\ngzip: ${message}\n`));
  } catch {
    // Nowhere to report.
  }
}

function reader(run: Run, fd: number): () => Uint8Array | undefined {
  return () => {
    const chunk = run.sys.read(fd, READ_SIZE);
    return chunk.byteLength === 0 ? undefined : chunk;
  };
}

/** A sink that writes `fd` in large writes. */
function fdSink(run: Run, fd: number): { readonly write: (data: Uint8Array) => void; readonly flush: () => void } {
  const buffer = new Uint8Array(READ_SIZE);
  let used = 0;
  const flush = (): void => {
    if (used > 0) writeAll(run.sys, fd, buffer.subarray(0, used));
    used = 0;
  };
  return {
    write(data) {
      if (data.length >= buffer.length) {
        flush();
        writeAll(run.sys, fd, data);
        return;
      }
      if (used + data.length > buffer.length) flush();
      buffer.set(data, used);
      used += data.length;
    },
    flush
  };
}

function ratio(saved: number, total: number): string {
  const value = total === 0 ? 0 : (saved * 100) / total;
  return `${value.toFixed(1).padStart(5)}%`;
}

const gzipMain =
  (forced: { readonly mode?: Mode; readonly stdout?: boolean }) =>
  async (run: Run): Promise<number> => {
    const { options } = run;
    const levelKey = options.last(...Array.from({ length: 9 }, (_, index) => `level${index + 1}`));
    const mode: Mode = options.has("l")
      ? "list"
      : options.has("t")
        ? "test"
        : options.has("d")
          ? "decompress"
          : (forced.mode ?? "compress");
    const settings: Settings = {
      mode,
      stdout: options.has("c") || forced.stdout === true,
      force: options.has("f"),
      keep: options.has("k"),
      name: mode === "compress" ? options.last("n", "N") !== "n" : options.last("n", "N") === "N",
      quiet: options.has("q"),
      recursive: options.has("r"),
      suffix: options.value("S") ?? ".gz",
      verbose: options.has("v") && !options.has("q"),
      level: levelKey === undefined ? 6 : Number(levelKey.slice(5))
    };
    if (settings.suffix === "") {
      say(run, "invalid suffix ''");
      return 1;
    }
    const outcome = new Outcome(settings.quiet);
    const operands = run.operands.length === 0 ? ["-"] : run.operands;
    if (settings.mode === "list") return list(run, settings, operands, outcome);
    for (const operand of operands) {
      if (operand === "-") stdin(run, settings, outcome);
      else file(run, settings, operand, outcome, false);
    }
    return outcome.status;
  };

function stdin(run: Run, settings: Settings, outcome: Outcome): void {
  if (settings.mode === "compress" && !settings.force && run.isatty(1)) {
    say(run, "compressed data not written to a terminal. Use -f to force compression.");
    writeAll(run.sys, 2, utf8("For help, type: gzip -h\n"));
    outcome.error();
    return;
  }
  if (settings.mode !== "compress" && !settings.force && run.isatty(0)) {
    say(run, "compressed data not read from a terminal. Use -f to force decompression.");
    writeAll(run.sys, 2, utf8("For help, type: gzip -h\n"));
    outcome.error();
    return;
  }
  if (settings.mode === "compress") {
    const writer = new GzipWriter({ level: settings.level }, (data) => run.out.bytes(data));
    for (let chunk = run.sys.read(0, READ_SIZE); chunk.byteLength > 0; chunk = run.sys.read(0, READ_SIZE))
      writer.push(chunk);
    writer.end();
    run.out.flush();
    return;
  }
  const source = new ByteSource(reader(run, 0));
  decompressTo(
    run,
    settings,
    source,
    "stdin",
    settings.mode === "test" ? () => undefined : (data) => run.out.bytes(data),
    outcome,
    true
  );
  run.out.flush();
}

/** Decompresses `source`; false when it failed (the error is reported). */
function decompressTo(
  run: Run,
  settings: Settings,
  source: ByteSource,
  label: string,
  sink: (data: Uint8Array) => void,
  outcome: Outcome,
  passThrough: boolean
): { header: { name: string | undefined; mtime: number } } | undefined {
  try {
    const result = gunzip(source, sink);
    if (result.trailing !== undefined) {
      if (!settings.quiet) sayData(run, `${label}: ${result.trailing}`);
      outcome.warning();
    }
    if (settings.mode === "test" && settings.verbose) writeAll(run.sys, 2, utf8(`${label}:\t OK\n`));
    return { header: result.header };
  } catch (error) {
    if (!(error instanceof GzipError)) throw error;
    // `zcat -f` passes data that is not compressed through, as `cat` would.
    if (error.message === "not in gzip format" && settings.force && settings.stdout && passThrough) {
      return undefined;
    }
    sayData(run, `${label}: ${error.message}`);
    outcome.error();
    return undefined;
  }
}

function lstat(run: Run, path: string): Stat | { errno: number } {
  try {
    return run.sys.newfstatat(AT.AT_FDCWD, path, AT.AT_SYMLINK_NOFOLLOW);
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === undefined) throw error;
    return { errno };
  }
}

function decompressedName(path: string, suffix: string): string | undefined {
  const candidates: readonly (readonly [string, string])[] = [[suffix, ""], ...SUFFIXES];
  const lower = path.toLowerCase();
  for (const [from, to] of candidates) {
    if (lower.endsWith(from.toLowerCase()) && path.length > from.length && path[path.length - from.length - 1] !== "/")
      return path.slice(0, path.length - from.length) + to;
  }
  return undefined;
}

function file(run: Run, settings: Settings, given: string, outcome: Outcome, inRecursion: boolean): void {
  const { sys } = run;
  let path = given;
  let stat = lstat(run, path);
  if ("errno" in stat && stat.errno === ERRNO.ENOENT && settings.mode !== "compress") {
    // `gunzip x` and `zcat x` find x.gz.
    for (const suffix of [settings.suffix, ...SUFFIXES.map(([from]) => from)]) {
      const found = lstat(run, path + suffix);
      if (!("errno" in found)) {
        path += suffix;
        stat = found;
        break;
      }
    }
  }
  if ("errno" in stat) {
    say(run, `${given}: ${errnoText(stat.errno)}`);
    outcome.error();
    return;
  }
  if (isSymlink(stat) && !settings.force && !settings.stdout) {
    say(run, `${path}: ${errnoText(ERRNO.ELOOP)}`);
    outcome.error();
    return;
  }
  if (isSymlink(stat)) {
    try {
      stat = sys.newfstatat(AT.AT_FDCWD, path, 0);
    } catch (error) {
      const errno = errnoOf(error);
      if (errno === undefined) throw error;
      say(run, `${path}: ${errnoText(errno)}`);
      outcome.error();
      return;
    }
  }
  if (isDir(stat)) {
    if (!settings.recursive) {
      if (!settings.quiet) say(run, `${path} is a directory -- ignored`);
      outcome.warning();
      return;
    }
    for (const name of readDir(sys, path).sort()) file(run, settings, joinPath(path, name), outcome, true);
    return;
  }
  if ((stat.st_mode & M.S_IFMT) !== M.S_IFREG) {
    if (!settings.quiet) say(run, `${path} is not a directory or a regular file - ignored`);
    outcome.warning();
    return;
  }

  let output: string | undefined;
  if (settings.mode === "compress") {
    if (decompressedName(path, settings.suffix) !== undefined && path.endsWith(settings.suffix)) {
      if (!inRecursion && !settings.quiet) say(run, `${path} already has ${settings.suffix} suffix -- unchanged`);
      return;
    }
    output = path + settings.suffix;
  } else if (!settings.stdout && settings.mode === "decompress") {
    output = decompressedName(path, settings.suffix);
    if (output === undefined) {
      if (!inRecursion) {
        if (!settings.quiet) say(run, `${path}: unknown suffix -- ignored`);
        outcome.warning();
      }
      return;
    }
  }

  let input: number;
  try {
    input = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === undefined) throw error;
    say(run, `${path}: ${errnoText(errno)}`);
    outcome.error();
    return;
  }
  try {
    if (settings.stdout || settings.mode === "test") {
      toStdout(run, settings, input, path, stat, outcome);
      return;
    }
    if (settings.mode === "compress") compressFile(run, settings, input, path, output as string, stat, outcome);
    else decompressFile(run, settings, input, path, output as string, stat, outcome);
  } finally {
    sys.close(input);
  }
}

function toStdout(run: Run, settings: Settings, input: number, path: string, stat: Stat, outcome: Outcome): void {
  if (settings.mode === "compress") {
    const writer = new GzipWriter(
      { level: settings.level, name: settings.name ? base(path) : undefined, mtime: settings.name ? stat.st_mtime : 0 },
      (data) => run.out.bytes(data)
    );
    for (let chunk = run.sys.read(input, READ_SIZE); chunk.byteLength > 0; chunk = run.sys.read(input, READ_SIZE))
      writer.push(chunk);
    writer.end();
    run.out.flush();
    return;
  }
  const source = new ByteSource(reader(run, input));
  const done = decompressTo(
    run,
    settings,
    source,
    path,
    settings.mode === "test" ? () => undefined : (data) => run.out.bytes(data),
    outcome,
    true
  );
  if (done === undefined && settings.force && settings.stdout && outcome.status === 0) {
    // Not gzip data under `-f -c`: copy the file as it is.
    run.sys.lseek(input, 0, 0);
    for (let chunk = run.sys.read(input, READ_SIZE); chunk.byteLength > 0; chunk = run.sys.read(input, READ_SIZE))
      run.out.bytes(chunk);
  }
  run.out.flush();
}

/** Creates `output` for writing, asking or refusing as GNU gzip does when it exists. */
function create(run: Run, settings: Settings, output: string, outcome: Outcome): number | undefined {
  const { sys } = run;
  for (;;) {
    try {
      return sys.openat(AT.AT_FDCWD, output, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_CLOEXEC, 0o600);
    } catch (error) {
      const errno = errnoOf(error);
      if (errno === undefined) throw error;
      if (errno !== ERRNO.EEXIST) {
        say(run, `${output}: ${errnoText(errno)}`);
        outcome.error();
        return undefined;
      }
    }
    if (!settings.force) {
      let yes = false;
      if (run.isatty(0)) {
        writeAll(sys, 2, utf8(`gzip: ${output} already exists; do you wish to overwrite (y or n)? `));
        const answer = text(sys.read(0, 256));
        yes = /^[yY]/.test(answer);
      } else say(run, `${output} already exists;\tnot overwritten`);
      if (!yes) {
        if (!run.isatty(0)) outcome.warning();
        else writeAll(sys, 2, utf8("\tnot overwritten\n"));
        return undefined;
      }
    }
    try {
      sys.unlinkat(AT.AT_FDCWD, output, 0);
    } catch (error) {
      const errno = errnoOf(error);
      if (errno === undefined) throw error;
      say(run, `${output}: ${errnoText(errno)}`);
      outcome.error();
      return undefined;
    }
  }
}

/** The output takes the input's mode and times, then the input goes unless kept. */
function finishFile(
  run: Run,
  settings: Settings,
  fd: number,
  input: string,
  output: string,
  stat: Stat,
  mtime: { sec: number; nsec: number }
): void {
  const { sys } = run;
  sys.fchmod(fd, stat.st_mode & 0o7777);
  sys.close(fd);
  sys.utimensat(
    AT.AT_FDCWD,
    output,
    [
      { tv_sec: stat.st_atime, tv_nsec: stat.st_atime_nsec },
      { tv_sec: mtime.sec, tv_nsec: mtime.nsec }
    ],
    0
  );
  if (!settings.keep) sys.unlinkat(AT.AT_FDCWD, input, 0);
}

function compressFile(
  run: Run,
  settings: Settings,
  input: number,
  path: string,
  output: string,
  stat: Stat,
  outcome: Outcome
): void {
  const fd = create(run, settings, output, outcome);
  if (fd === undefined) return;
  const sink = fdSink(run, fd);
  let compressed = 0;
  const writer = new GzipWriter(
    { level: settings.level, name: settings.name ? base(path) : undefined, mtime: settings.name ? stat.st_mtime : 0 },
    (data) => {
      compressed += data.length;
      sink.write(data);
    }
  );
  for (let chunk = run.sys.read(input, READ_SIZE); chunk.byteLength > 0; chunk = run.sys.read(input, READ_SIZE))
    writer.push(chunk);
  writer.end();
  sink.flush();
  finishFile(run, settings, fd, path, output, stat, { sec: stat.st_mtime, nsec: stat.st_mtime_nsec });
  if (settings.verbose) {
    const header = 10 + (settings.name ? base(path).length + 1 : 0) + 8;
    writeAll(
      run.sys,
      2,
      utf8(`${path}:\t${ratio(stat.st_size - (compressed - header), stat.st_size)} -- replaced with ${output}\n`)
    );
  }
}

function decompressFile(
  run: Run,
  settings: Settings,
  input: number,
  path: string,
  output: string,
  stat: Stat,
  outcome: Outcome
): void {
  const { sys } = run;
  // The header comes first: with -N it names the output.
  const source = new ByteSource(reader(run, input));
  const magic = source.read(2);
  source.unread(magic);
  if (magic.length < 2 || magic[0] !== 0x1f || magic[1] !== 0x8b) {
    sayData(run, `${path}: not in gzip format`);
    outcome.error();
    return;
  }
  let target = output;
  if (settings.name) {
    const peek = source.read(512);
    source.unread(peek);
    if (((peek[3] as number) & 8) !== 0) {
      let end = 10;
      if (((peek[3] as number) & 4) !== 0) end += 2 + ((peek[10] as number) | ((peek[11] as number) << 8));
      const stop = peek.indexOf(0, end);
      if (stop > end) target = dirOf(path) + base(String.fromCharCode(...peek.subarray(end, stop)));
    }
  }
  const fd = create(run, settings, target, outcome);
  if (fd === undefined) return;
  const sink = fdSink(run, fd);
  let size = 0;
  const done = decompressTo(
    run,
    settings,
    source,
    path,
    (data) => {
      size += data.length;
      sink.write(data);
    },
    outcome,
    false
  );
  if (done === undefined) {
    sys.close(fd);
    sys.unlinkat(AT.AT_FDCWD, target, 0);
    return;
  }
  sink.flush();
  const mtime =
    settings.name && done.header.mtime !== 0
      ? { sec: done.header.mtime, nsec: 0 }
      : { sec: stat.st_mtime, nsec: stat.st_mtime_nsec };
  finishFile(run, settings, fd, path, target, stat, mtime);
  if (settings.verbose)
    writeAll(sys, 2, utf8(`${path}:\t${ratio(size - stat.st_size, size)} -- replaced with ${target}\n`));
}

function list(run: Run, settings: Settings, operands: readonly string[], outcome: Outcome): number {
  run.out.text("         compressed        uncompressed  ratio uncompressed_name\n");
  let totalIn = 0;
  let totalOut = 0;
  let listed = 0;
  for (const operand of operands) {
    let fd: number;
    try {
      fd = operand === "-" ? 0 : run.sys.openat(AT.AT_FDCWD, operand, O.O_RDONLY | O.O_CLOEXEC, 0);
    } catch (error) {
      const errno = errnoOf(error);
      if (errno === undefined) throw error;
      say(run, `${operand}: ${errnoText(errno)}`);
      outcome.error();
      continue;
    }
    try {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (let chunk = run.sys.read(fd, READ_SIZE); chunk.byteLength > 0; chunk = run.sys.read(fd, READ_SIZE)) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      const data = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) {
        data.set(chunk, at);
        at += chunk.byteLength;
      }
      if (total < 18 || data[0] !== 0x1f || data[1] !== 0x8b) {
        sayData(run, `${operand === "-" ? "stdin" : operand}: not in gzip format`);
        outcome.error();
        continue;
      }
      const flags = data[3] as number;
      let header = 10;
      if (flags & 4) header += 2 + ((data[10] as number) | ((data[11] as number) << 8));
      if (flags & 8) header = data.indexOf(0, header) + 1;
      if (flags & 16) header = data.indexOf(0, header) + 1;
      if (flags & 2) header += 2;
      const uncompressed = new DataView(data.buffer).getUint32(total - 4, true);
      const name = operand === "-" ? "" : (decompressedName(operand, settings.suffix) ?? operand);
      run.out.text(
        `${String(total).padStart(19)} ${String(uncompressed).padStart(19)} ${ratio(uncompressed - (total - header - 8), uncompressed)} ${name}\n`
      );
      totalIn += total;
      totalOut += uncompressed;
      listed += 1;
    } finally {
      if (fd !== 0) run.sys.close(fd);
    }
  }
  if (listed > 1)
    run.out.text(
      `${String(totalIn).padStart(19)} ${String(totalOut).padStart(19)} ${ratio(totalOut - totalIn, totalOut)} (totals)\n`
    );
  return outcome.status;
}

function program(name: string, forced: { readonly mode?: Mode; readonly stdout?: boolean }): Program {
  return utility({
    name,
    usage: "[OPTION]... [FILE]...",
    summary:
      "Compress or uncompress FILEs (by default, compress FILES in-place). With no FILE, or when FILE is -, read standard input.",
    options: OPTIONS,
    usageHint: "Try `gzip --help' for more information.\n",
    main: gzipMain(forced)
  });
}

export default program("gzip", {});
export const gunzipProgram = program("gunzip", { mode: "decompress" });
export const zcatProgram = program("zcat", { mode: "decompress", stdout: true });
