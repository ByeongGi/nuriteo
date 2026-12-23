import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { fnmatch } from "../shell/pattern.ts";
import { bin, utf8Bin } from "./lib/bytes.ts";
import { DT, joinPath, readDir } from "./lib/dir.ts";
import type { DirEntry } from "./lib/dir.ts";
import { errnoOf, strerror, UtilExit } from "./lib/errors.ts";
import { chunks, closeInput, openInput, readAll } from "./lib/io.ts";
import { Matcher, parseRegexes, RegexError } from "./lib/regex.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, mode: MODE } = SYSCALL_FLAGS;

type Span = { readonly start: number; readonly end: number };

/** What selects a line and where its matches are; the regex engine or plain `indexOf` for `-F`. */
type Finder = {
  readonly test: (line: string) => boolean;
  readonly find: (line: string, from: number) => Span | undefined;
};

type Frame = "none" | "word" | "line";

/** What grep prints for each file. */
type Mode = "lines" | "only" | "count" | "with" | "without" | "quiet";

type Config = {
  readonly finder: Finder;
  readonly invert: boolean;
  readonly mode: Mode;
  readonly number: boolean;
  readonly byteOffset: boolean;
  readonly withFilename: boolean;
  readonly nullAfterName: boolean;
  readonly eol: string;
  readonly before: number;
  readonly after: number;
  readonly max: number;
  readonly color: boolean;
  readonly binary: "binary" | "text" | "without-match";
  readonly directories: "read" | "skip" | "recurse";
  readonly follow: boolean;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly excludeDir: readonly string[];
  readonly silent: boolean;
  readonly label: string;
};

const SGR = { match: "01;31", file: "35", line: "32", sep: "36" } as const;

function paint(config: Config, code: string, text: string): string {
  return config.color ? `\x1b[${code}m\x1b[K${text}\x1b[m\x1b[K` : text;
}

const WORD = /[0-9A-Za-z_]/;

function lowerAscii(text: string): string {
  return text.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) | 32));
}

function fixedFinder(patterns: readonly string[], icase: boolean, frame: Frame): Finder {
  const needles = icase ? patterns.map(lowerAscii) : patterns;
  const isWord = (line: string, at: number) => at >= 0 && at < line.length && WORD.test(line[at] as string);
  const find = (line: string, from: number): Span | undefined => {
    const hay = icase ? lowerAscii(line) : line;
    let best: Span | undefined;
    for (const needle of needles) {
      if (frame === "line") {
        if (from === 0 && hay === needle) return { start: 0, end: hay.length };
        continue;
      }
      let at = hay.indexOf(needle, from);
      while (frame === "word" && at !== -1 && (isWord(hay, at - 1) || isWord(hay, at + needle.length)))
        at = at + 1 > hay.length ? -1 : hay.indexOf(needle, at + 1);
      if (at === -1) continue;
      if (best === undefined || at < best.start || (at === best.start && at + needle.length > best.end))
        best = { start: at, end: at + needle.length };
    }
    return best;
  };
  return { test: (line) => find(line, 0) !== undefined, find };
}

function regexFinder(run: Run, patterns: readonly string[], extended: boolean, icase: boolean, frame: Frame): Finder {
  let matcher: Matcher;
  try {
    const regex = parseRegexes(patterns, { extended, icase, literalBrace: true });
    for (const warning of regex.warnings) run.warn(`warning: ${warning}`);
    matcher = new Matcher(regex, frame);
  } catch (error) {
    if (error instanceof RegexError) run.fail(error.message, 2);
    throw error;
  }
  return { test: (line) => matcher.test(line), find: (line, from) => matcher.exec(line, from) };
}

const NEVER: Finder = { test: () => false, find: () => undefined };

/** Per-file line state: the before-context ring, the after-context countdown, the last line printed. */
type Context = {
  readonly before: { line: string; number: number; offset: number }[];
  afterLeft: number;
  lastPrinted: number;
};

/** Prints and counts one file's selected lines; the number selected. */
class Searcher {
  readonly run: Run;
  readonly config: Config;
  /** Whether anything was printed yet, for the `--` group separator. */
  printedAny = false;

  constructor(run: Run, config: Config) {
    this.run = run;
    this.config = config;
  }

  prefix(name: string, sep: string, number: number, offset: number): string {
    const { config } = this;
    let text = "";
    if (config.withFilename)
      text += paint(config, SGR.file, name) + (config.nullAfterName ? "\0" : paint(config, SGR.sep, sep));
    if (config.number) text += paint(config, SGR.line, String(number)) + paint(config, SGR.sep, sep);
    if (config.byteOffset) text += paint(config, SGR.line, String(offset)) + paint(config, SGR.sep, sep);
    return text;
  }

  highlighted(line: string): string {
    const { config } = this;
    let text = "";
    let from = 0;
    for (let at = 0; at <= line.length;) {
      const found = config.finder.find(line, at);
      if (found === undefined) break;
      if (found.end === found.start) {
        at = found.end + 1;
        continue;
      }
      text += line.slice(from, found.start) + paint(config, SGR.match, line.slice(found.start, found.end));
      from = at = found.end;
    }
    return text + line.slice(from);
  }

  emit(context: Context, name: string, line: string, number: number, offset: number, selected: boolean): void {
    const { config, run } = this;
    const gap = context.lastPrinted === -1 || number > context.lastPrinted + 1;
    if (config.before + config.after > 0 && this.printedAny && gap) run.out.bin(`${paint(config, SGR.sep, "--")}\n`);
    this.printedAny = true;
    context.lastPrinted = number;
    const highlight = config.color && selected !== config.invert;
    run.out.bin(
      this.prefix(name, selected ? ":" : "-", number, offset) + (highlight ? this.highlighted(line) : line) + config.eol
    );
  }

  only(name: string, line: string, number: number, offset: number): void {
    const { config, run } = this;
    for (let at = 0; at <= line.length;) {
      const found = config.finder.find(line, at);
      if (found === undefined) return;
      if (found.end === found.start) {
        at = found.end + 1;
        continue;
      }
      run.out.bin(
        this.prefix(name, ":", number, offset + found.start) +
          paint(config, SGR.match, line.slice(found.start, found.end)) +
          config.eol
      );
      at = found.end;
    }
  }

  /** Searches `fd`; the number of selected lines, or -1 for a binary file skipped by `-I`. */
  search(fd: number, name: string): number {
    const { config, run } = this;
    const { mode, eol } = config;
    const printing = mode === "lines" || mode === "only";
    const context: Context = { before: [], afterLeft: 0, lastPrinted: -1 };
    let selectedCount = 0;
    let number = 0;
    let offset = 0;
    let binary = config.binary === "text" ? false : undefined;
    let pending = "";
    let done = false;
    const line = (text: string): void => {
      number += 1;
      const lineOffset = offset;
      offset += text.length + 1;
      if (selectedCount >= config.max) {
        if (printing && context.afterLeft > 0 && binary !== true) {
          context.afterLeft -= 1;
          this.emit(context, name, text, number, lineOffset, false);
          return;
        }
        done = true;
        return;
      }
      const selected = config.finder.test(text) !== config.invert;
      if (!selected) {
        if (!printing || binary === true) return;
        if (context.afterLeft > 0) {
          context.afterLeft -= 1;
          this.emit(context, name, text, number, lineOffset, false);
        } else if (config.before > 0) {
          context.before.push({ line: text, number, offset: lineOffset });
          if (context.before.length > config.before) context.before.shift();
        }
        return;
      }
      selectedCount += 1;
      if (mode === "quiet") throw new UtilExit(0);
      if (mode === "with" || mode === "without") {
        done = true;
        return;
      }
      if (!printing) return;
      if (binary === true) {
        run.out.flush();
        run.warn(`${name}: binary file matches`);
        done = true;
        return;
      }
      for (const held of context.before) this.emit(context, name, held.line, held.number, held.offset, false);
      context.before.length = 0;
      if (mode === "only") {
        if (!config.invert) this.only(name, text, number, lineOffset);
        context.lastPrinted = number;
      } else this.emit(context, name, text, number, lineOffset, true);
      context.afterLeft = config.after;
    };
    try {
      for (const chunk of chunks(run.sys, fd)) {
        let data = pending + bin(chunk);
        if (binary === undefined && data.includes("\0") && eol !== "\0") {
          binary = true;
          if (config.binary === "without-match") return -1;
        }
        let start = 0;
        for (let at = data.indexOf(eol); at !== -1 && !done; at = data.indexOf(eol, start)) {
          line(data.slice(start, at));
          start = at + 1;
        }
        pending = data.slice(start);
        data = "";
        if (done) break;
      }
      if (!done && pending !== "") line(pending);
    } catch (error) {
      if (errnoOf(error) === undefined) throw error;
      if (!config.silent) run.error(`${name}: ${strerror(error)}`, 2);
      else run.status = 2;
    }
    return selectedCount;
  }
}

function contextLength(run: Run, value: string | undefined): number {
  if (value === undefined) return 0;
  if (!/^\d+$/.test(value)) run.fail(`${value}: invalid context length argument`, 2);
  return Number(value);
}

export default utility({
  name: "grep",
  usage: "[OPTION]... PATTERNS [FILE]...",
  summary:
    "Search for PATTERNS in each FILE. Lines and patterns are bytes in the C locale: '.' and brackets match single bytes, -i folds ASCII letters only.",
  usageStatus: 2,
  usageHint: "Usage: grep [OPTION]... PATTERNS [FILE]...\nTry 'grep --help' for more information.\n",
  digits: "C",
  options: [
    { key: "E", short: "E", long: "extended-regexp", help: "PATTERNS are extended regular expressions" },
    { key: "F", short: "F", long: "fixed-strings", help: "PATTERNS are strings" },
    { key: "G", short: "G", long: "basic-regexp", help: "PATTERNS are basic regular expressions" },
    { key: "e", short: "e", long: "regexp", arg: "required", value: "PATTERNS", help: "use PATTERNS for matching" },
    { key: "f", short: "f", long: "file", arg: "required", value: "FILE", help: "take PATTERNS from FILE" },
    { key: "i", short: "i", long: "ignore-case", help: "ignore case distinctions in patterns and data" },
    { key: "i", short: "y", help: "same as -i (obsolete)" },
    { key: "no-i", long: "no-ignore-case", help: "do not ignore case distinctions (default)" },
    { key: "w", short: "w", long: "word-regexp", help: "match only whole words" },
    { key: "x", short: "x", long: "line-regexp", help: "match only whole lines" },
    { key: "z", short: "z", long: "null-data", help: "a data line ends in 0 byte, not newline" },
    { key: "s", short: "s", long: "no-messages", help: "suppress error messages" },
    { key: "v", short: "v", long: "invert-match", help: "select non-matching lines" },
    { key: "m", short: "m", long: "max-count", arg: "required", value: "NUM", help: "stop after NUM selected lines" },
    { key: "b", short: "b", long: "byte-offset", help: "print the byte offset with output lines" },
    { key: "n", short: "n", long: "line-number", help: "print line number with output lines" },
    { key: "H", short: "H", long: "with-filename", help: "print file name with output lines" },
    { key: "h", short: "h", long: "no-filename", help: "suppress the file name prefix on output" },
    {
      key: "label",
      long: "label",
      arg: "required",
      value: "LABEL",
      help: "use LABEL as the standard input file name prefix"
    },
    { key: "o", short: "o", long: "only-matching", help: "show only nonempty parts of lines that match" },
    { key: "q", short: "q", long: "quiet", help: "suppress all normal output" },
    { key: "q", long: "silent", help: "same as --quiet" },
    {
      key: "binary-files",
      long: "binary-files",
      arg: "required",
      value: "TYPE",
      help: "assume that binary files are TYPE; TYPE is 'binary', 'text', or 'without-match'"
    },
    { key: "a", short: "a", long: "text", help: "equivalent to --binary-files=text" },
    { key: "I", short: "I", help: "equivalent to --binary-files=without-match" },
    {
      key: "d",
      short: "d",
      long: "directories",
      arg: "required",
      value: "ACTION",
      help: "how to handle directories; ACTION is 'read', 'recurse', or 'skip'"
    },
    { key: "r", short: "r", long: "recursive", help: "like --directories=recurse" },
    { key: "R", short: "R", long: "dereference-recursive", help: "likewise, but follow all symlinks" },
    {
      key: "include",
      long: "include",
      arg: "required",
      value: "GLOB",
      help: "search only files that match GLOB (a file pattern)"
    },
    { key: "exclude", long: "exclude", arg: "required", value: "GLOB", help: "skip files that match GLOB" },
    {
      key: "exclude-dir",
      long: "exclude-dir",
      arg: "required",
      value: "GLOB",
      help: "skip directories that match GLOB"
    },
    { key: "L", short: "L", long: "files-without-match", help: "print only names of FILEs with no selected lines" },
    { key: "l", short: "l", long: "files-with-matches", help: "print only names of FILEs with selected lines" },
    { key: "c", short: "c", long: "count", help: "print only a count of selected lines per FILE" },
    { key: "Z", short: "Z", long: "null", help: "print 0 byte after FILE name" },
    {
      key: "B",
      short: "B",
      long: "before-context",
      arg: "required",
      value: "NUM",
      help: "print NUM lines of leading context"
    },
    {
      key: "A",
      short: "A",
      long: "after-context",
      arg: "required",
      value: "NUM",
      help: "print NUM lines of trailing context"
    },
    {
      key: "C",
      short: "C",
      long: "context",
      arg: "required",
      value: "NUM",
      help: "print NUM lines of output context; -NUM is the same"
    },
    {
      key: "color",
      long: "color",
      arg: "optional",
      value: "WHEN",
      help: "use markers to highlight the matching strings; WHEN is 'always', 'never', or 'auto'"
    },
    { key: "color", long: "colour", arg: "optional", value: "WHEN", help: "same as --color" },
    { key: "U", short: "U", long: "binary", help: "(ignored)" },
    { key: "line-buffered", long: "line-buffered", help: "flush output on every line" }
  ],
  main(run) {
    const { options } = run;
    const syntaxes = new Set(
      options.given.filter(([key]) => key === "E" || key === "F" || key === "G").map(([key]) => key)
    );
    if (syntaxes.size > 1) run.fail("conflicting matchers specified", 2);
    const syntax = [...syntaxes][0] ?? "G";
    const operands = [...run.operands];
    let patterns: string[] = [];
    const sources = options.given.filter(([key]) => key === "e" || key === "f");
    if (sources.length === 0) {
      const first = operands.shift();
      if (first === undefined) return run.usage();
      patterns = utf8Bin(first).split("\n");
    }
    for (const [key, value = ""] of sources) {
      if (key === "e") {
        patterns.push(...utf8Bin(value).split("\n"));
        continue;
      }
      let text: string;
      try {
        const fd = openInput(run.sys, value);
        text = bin(readAll(run.sys, fd));
        closeInput(run.sys, fd);
      } catch (error) {
        return run.fail(`${value}: ${strerror(error)}`, 2);
      }
      if (text !== "") patterns.push(...(text.endsWith("\n") ? text.slice(0, -1) : text).split("\n"));
    }
    const icase = options.last("i", "no-i") === "i";
    const frame: Frame = options.has("x") ? "line" : options.has("w") ? "word" : "none";
    const finder =
      patterns.length === 0
        ? NEVER
        : syntax === "F"
          ? fixedFinder(patterns, icase, frame)
          : regexFinder(run, patterns, syntax === "E", icase, frame);

    const directoriesValue = options.value("d") ?? "read";
    if (!["read", "skip", "recurse"].includes(directoriesValue))
      run.fail(`invalid argument '${directoriesValue}' for '--directories'`, 2);
    const recursive = options.has("r") || options.has("R") || directoriesValue === "recurse";
    const binaryValue = options.last("a", "I", "binary-files");
    const binaryType =
      binaryValue === "a"
        ? "text"
        : binaryValue === "I"
          ? "without-match"
          : (options.value("binary-files") ?? "binary");
    if (binaryType !== "binary" && binaryType !== "text" && binaryType !== "without-match")
      return run.fail("unknown binary-files type", 2);
    const colorWhen = options.value("color") ?? (options.has("color") ? "auto" : "never");
    const color =
      colorWhen === "always" ||
      colorWhen === "yes" ||
      colorWhen === "force" ||
      ((colorWhen === "auto" || colorWhen === "tty" || colorWhen === "if-tty") &&
        run.isatty(1) &&
        run.env["TERM"] !== "dumb");
    const maxValue = options.value("m");
    if (maxValue !== undefined && !/^-?\d+$/.test(maxValue)) run.fail("invalid max count", 2);
    const max = maxValue === undefined || Number(maxValue) < 0 ? Infinity : Number(maxValue);
    const both = contextLength(run, options.value("C"));
    const modeKey = options.last("c", "l", "L");
    const mode: Mode = options.has("q")
      ? "quiet"
      : modeKey === "l"
        ? "with"
        : modeKey === "L"
          ? "without"
          : modeKey === "c"
            ? "count"
            : options.has("o")
              ? "only"
              : "lines";

    const files = operands.length === 0 ? [recursive ? "." : "-"] : operands;
    const implicitDot = operands.length === 0 && recursive;
    const isDirectory = (path: string) => {
      try {
        return (run.sys.newfstatat(AT.AT_FDCWD, path, 0).st_mode & MODE.S_IFMT) === MODE.S_IFDIR;
      } catch {
        return false;
      }
    };
    const withFilename =
      options.last("H", "h") === "H" ||
      (!options.has("h") && (files.length > 1 || (recursive && (implicitDot || isDirectory(files[0] as string)))));
    const config: Config = {
      finder,
      invert: options.has("v"),
      mode,
      number: options.has("n"),
      byteOffset: options.has("b"),
      withFilename,
      nullAfterName: options.has("Z"),
      eol: options.has("z") ? "\0" : "\n",
      before: options.has("B") ? contextLength(run, options.value("B")) : both,
      after: options.has("A") ? contextLength(run, options.value("A")) : both,
      max,
      color,
      binary: binaryType,
      directories: recursive ? "recurse" : (directoriesValue as "read" | "skip"),
      follow: options.has("R"),
      include: options.values("include"),
      exclude: options.values("exclude"),
      excludeDir: options.values("exclude-dir"),
      silent: options.has("s"),
      label: options.value("label") ?? "(standard input)"
    };
    if (config.max === 0) return 1;
    const searcher = new Searcher(run, config);
    let anySelected = false;
    let anyListed = false;
    if (options.has("line-buffered")) run.out.line = true;

    const report = (name: string, error: unknown) => {
      if (config.silent) run.status = 2;
      else run.error(`${name}: ${strerror(error)}`, 2);
    };
    const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
    const wanted = (name: string) =>
      (config.include.length === 0 || config.include.some((glob) => fnmatch(glob, name))) &&
      !config.exclude.some((glob) => fnmatch(glob, name));

    const searchFile = (path: string, display: string) => {
      let fd: number;
      try {
        fd = openInput(run.sys, path);
      } catch (error) {
        report(display, error);
        return;
      }
      try {
        if (fd !== 0 && (run.sys.fstat(fd).st_mode & MODE.S_IFMT) === MODE.S_IFDIR) {
          if (config.directories === "read") run.error(`${display}: Is a directory`, 2);
          return;
        }
        const count = searcher.search(fd, display);
        if (count > 0) anySelected = true;
        const name = (text: string) =>
          run.out.bin(`${paint(config, SGR.file, text)}${config.nullAfterName ? "\0" : "\n"}`);
        if (config.mode === "count") {
          run.out.bin(
            `${config.withFilename ? paint(config, SGR.file, display) + (config.nullAfterName ? "\0" : paint(config, SGR.sep, ":")) : ""}${Math.max(count, 0)}\n`
          );
        } else if (config.mode === "with" && count > 0) name(display);
        else if (config.mode === "without" && count <= 0) {
          name(display);
          anyListed = true;
        }
      } finally {
        closeInput(run.sys, fd);
      }
    };

    const walk = (path: string, display: string) => {
      let entries: DirEntry[];
      try {
        entries = readDir(run.sys, path);
      } catch (error) {
        report(display, error);
        return;
      }
      for (const entry of entries) {
        const childPath = joinPath(path, entry.name);
        const childDisplay = display === "" ? entry.name : joinPath(display, entry.name);
        let type = entry.type;
        if (type === DT.UNKNOWN || (type === DT.LNK && config.follow)) {
          try {
            const mode =
              run.sys.newfstatat(AT.AT_FDCWD, childPath, config.follow ? 0 : AT.AT_SYMLINK_NOFOLLOW).st_mode &
              MODE.S_IFMT;
            type =
              mode === MODE.S_IFDIR
                ? DT.DIR
                : mode === MODE.S_IFREG
                  ? DT.REG
                  : mode === MODE.S_IFLNK
                    ? DT.LNK
                    : DT.UNKNOWN;
          } catch (error) {
            report(childDisplay, error);
            continue;
          }
        }
        if (type === DT.DIR) {
          if (!config.excludeDir.some((glob) => fnmatch(glob, entry.name))) walk(childPath, childDisplay);
        } else if (type === DT.REG && wanted(entry.name)) searchFile(childPath, childDisplay);
      }
    };

    for (const file of files) {
      if (file === "-") {
        searchFile("-", config.label);
        continue;
      }
      if (config.directories !== "read" && isDirectory(file)) {
        if (config.directories === "skip") continue;
        if (!config.excludeDir.some((glob) => fnmatch(glob, baseName(file.replace(/\/+$/, "")))) || implicitDot)
          walk(file, implicitDot ? "" : file);
        continue;
      }
      if ((config.include.length > 0 || config.exclude.length > 0) && !wanted(baseName(file))) continue;
      searchFile(file, file);
    }
    run.out.flush();
    if (run.status === 2) return 2;
    if (config.mode === "without") return anyListed ? 0 : 1;
    return anySelected ? 0 : 1;
  }
});
