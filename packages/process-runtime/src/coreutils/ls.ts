import type { Stat } from "../../../protocol/src/sys/index.ts";
import { attempt, errnoText, quote, strerror } from "./lib/errors.ts";
import {
  fileType,
  humanSize,
  isDir,
  joinPath,
  lsTime,
  modeString,
  Names,
  now,
  readDir,
  readLink,
  statPath,
  tryStat
} from "./lib/fs.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

type Quoting = "literal" | "shell" | "shell-always" | "shell-escape" | "shell-escape-always" | "c" | "escape";
const QUOTINGS: readonly Quoting[] = [
  "literal",
  "shell",
  "shell-always",
  "shell-escape",
  "shell-escape-always",
  "c",
  "escape"
];
type Format = "long" | "one" | "columns" | "across";

/** What `ls` shows for one name: its status (lstat, or stat when followed) and, for a symlink in `-l`, its target. */
type Entry = {
  readonly name: string;
  readonly path: string;
  readonly stat: Stat;
  readonly target?: { readonly name: string; readonly stat: Stat | undefined };
};

/** One printed name and its width on screen. */
type Cell = { readonly render: () => string; readonly width: number };

type Colors = {
  readonly codes: ReadonlyMap<string, string>;
  readonly exts: readonly (readonly [string, string])[];
  readonly linkAsTarget: boolean;
};

type Settings = {
  readonly hidden: "skip" | "almost" | "all";
  readonly format: Format;
  readonly sort: "name" | "time" | "size";
  readonly reverse: boolean;
  readonly recursive: boolean;
  readonly directories: boolean;
  readonly numeric: boolean;
  readonly human: boolean;
  readonly classify: boolean;
  readonly blocks: boolean;
  readonly inodes: boolean;
  readonly quoting: Quoting;
  readonly colors: Colors | undefined;
  /** Stat a symlink's target: `-l` with `-F` or colors that tell orphans apart. */
  readonly resolveTargets: boolean;
  readonly width: number;
  readonly now: number;
  readonly names: Names;
};

/** GNU's built-in color table, used when LS_COLORS is unset and TERM is one dircolors knows. */
const DEFAULT_COLORS: readonly (readonly [string, string])[] = [
  ["rs", "0"],
  ["di", "01;34"],
  ["ln", "01;36"],
  ["pi", "33"],
  ["so", "01;35"],
  ["bd", "01;33"],
  ["cd", "01;33"],
  ["ex", "01;32"],
  ["do", "01;35"],
  ["su", "37;41"],
  ["sg", "30;43"],
  ["st", "37;44"],
  ["ow", "34;42"],
  ["tw", "30;42"]
];
const COLOR_TERMS =
  /^(Eterm|ansi|.*color.*|con\d+x\d+|cons25|console|cygwin|.*direct.*|dtterm|gnome|hurd|jfbterm|konsole|kterm|linux|linux-c|mlterm|putty|rxvt.*|screen.*|st|terminator|tmux.*|vt100|xterm.*)$/;

function parseColors(env: Readonly<Record<string, string>>): Colors | undefined {
  const codes = new Map(DEFAULT_COLORS);
  const exts: [string, string][] = [];
  let linkAsTarget = false;
  const spec = env["LS_COLORS"];
  if (spec === undefined || spec === "") {
    if (env["COLORTERM"] === undefined && !COLOR_TERMS.test(env["TERM"] ?? "")) return undefined;
    return { codes, exts, linkAsTarget };
  }
  for (const item of spec.split(":")) {
    const eq = item.indexOf("=");
    if (eq === -1) continue;
    const key = item.slice(0, eq);
    const value = item.slice(eq + 1);
    if (key.startsWith("*")) exts.push([key.slice(1), value]);
    else if (key === "ln" && value === "target") linkAsTarget = true;
    else codes.set(key, value);
  }
  return { codes, exts, linkAsTarget };
}

/** The color key for a file of `stat` named `name`; undefined for a target that does not exist. */
function colorKey(colors: Colors, stat: Stat | undefined, name: string): string | undefined {
  if (stat === undefined) return "mi";
  const mode = stat.st_mode;
  switch (fileType(mode)) {
    case "dir":
      if (mode & 0o1000 && mode & 0o002) return "tw";
      if (mode & 0o002) return "ow";
      return mode & 0o1000 ? "st" : "di";
    case "symlink":
      return "ln";
    case "fifo":
      return "pi";
    case "socket":
      return "so";
    case "block":
      return "bd";
    case "char":
      return "cd";
    case "file":
      break;
  }
  if (mode & 0o4000) return "su";
  if (mode & 0o2000) return "sg";
  if (mode & 0o111) return "ex";
  if (stat.st_nlink > 1 && colors.codes.get("mh")) return "mh";
  const ext =
    colors.exts.find(([suffix]) => name.endsWith(suffix)) ??
    colors.exts.find(([suffix]) => name.toLowerCase().endsWith(suffix.toLowerCase()));
  return ext === undefined ? "fi" : `*${ext[0]}`;
}

function colorCode(colors: Colors, key: string | undefined): string {
  if (key === undefined) return "";
  if (key.startsWith("*")) return colors.exts.find(([suffix]) => `*${suffix}` === key)?.[1] ?? "";
  return colors.codes.get(key) ?? "";
}

/** The code for an entry's own name: a symlink takes its target's color with `ln=target`, `or` when dangling. */
function entryColor(colors: Colors, entry: Entry): string {
  if (fileType(entry.stat.st_mode) === "symlink" && entry.target !== undefined) {
    if (entry.target.stat === undefined && colorCode(colors, "or") !== "") return colorCode(colors, "or");
    if (colors.linkAsTarget && entry.target.stat !== undefined)
      return colorCode(colors, colorKey(colors, entry.target.stat, entry.target.name));
  }
  return colorCode(colors, colorKey(colors, entry.stat, entry.name));
}

const SHELL_SPECIAL = /[\t\n !"#$&'()*;<=>?[\\\]^`{|}]|^[~#]|[^\x20-\x7e]/;
const encoder = new TextEncoder();
const octal = (byte: number) => `\\${byte.toString(8).padStart(3, "0")}`;

/** GNU's shell quoting: quoted only when needed (or `always`); `escape` writes other bytes as `$'\ooo'`, else controls as `?`. */
function shellQuote(name: string, always: boolean, escape: boolean): string {
  if (name === "") return "''";
  const text = escape ? name : name.replace(/[\x00-\x1f\x7f]/g, "?");
  if (!always && !(escape ? SHELL_SPECIAL : /[\t\n !"#$&'()*;<=>?[\\\]^`{|}]|^[~#]/).test(text)) return text;
  if (escape && /[^\x20-\x7e]/.test(text)) {
    const parts = text.match(/[^\x20-\x7e]+|[\x20-\x7e]+/g) ?? [];
    return parts
      .map((part) =>
        /^[\x20-\x7e]/.test(part)
          ? `'${part.replaceAll("'", "'\\''")}'`
          : `$'${[...encoder.encode(part)].map(octal).join("")}'`
      )
      .join("");
  }
  if (text.includes("'") && !/[$`"\\!]/.test(text)) return `"${text}"`;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

const C_ESCAPES: Readonly<Record<string, string>> = {
  "\x07": "\\a",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v",
  "\\": "\\\\"
};

/** C-style escapes over the name's UTF-8 bytes: `c` quotes and escapes `"`, `escape` escapes spaces instead. */
function cQuote(name: string, quoted: boolean): string {
  let out = "";
  for (const byte of encoder.encode(name)) {
    const char = String.fromCharCode(byte);
    if (C_ESCAPES[char] !== undefined) out += C_ESCAPES[char];
    else if (quoted && char === '"') out += '\\"';
    else if (!quoted && char === " ") out += "\\ ";
    else if (byte < 0x20 || byte >= 0x7f) out += octal(byte);
    else out += char;
  }
  return quoted ? `"${out}"` : out;
}

function display(settings: Settings, name: string): string {
  switch (settings.quoting) {
    case "literal":
      return name;
    case "c":
    case "escape":
      return cQuote(name, settings.quoting === "c");
    default:
      return shellQuote(name, settings.quoting.endsWith("always"), settings.quoting.startsWith("shell-escape"));
  }
}

function indicator(stat: Stat | undefined): string {
  if (stat === undefined) return "";
  switch (fileType(stat.st_mode)) {
    case "dir":
      return "/";
    case "symlink":
      return "@";
    case "fifo":
      return "|";
    case "socket":
      return "=";
    case "file":
      return stat.st_mode & 0o111 ? "*" : "";
    default:
      return "";
  }
}

/** Writes names, colored as GNU does: one reset before the first colored name of the run, then `\e[CODEm NAME \e[0m`. */
class Painter {
  #reset = false;

  paint(colors: Colors | undefined, code: string, text: string): string {
    if (colors === undefined || code === "") return text;
    const lead = this.#reset ? "" : `\x1b[${colorCode(colors, "rs") || "0"}m`;
    this.#reset = true;
    return `${lead}\x1b[${code}m${text}${colors.codes.has("ec") ? (colors.codes.get("ec") as string) : `\x1b[${colorCode(colors, "rs") || "0"}m`}`;
  }
}

function compare(settings: Settings): (a: Entry, b: Entry) => number {
  const byName = (a: Entry, b: Entry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const key =
    settings.sort === "time"
      ? (a: Entry, b: Entry) =>
          b.stat.st_mtime - a.stat.st_mtime || b.stat.st_mtime_nsec - a.stat.st_mtime_nsec || byName(a, b)
      : settings.sort === "size"
        ? (a: Entry, b: Entry) => b.stat.st_size - a.stat.st_size || byName(a, b)
        : byName;
  return settings.reverse ? (a, b) => key(b, a) : key;
}

const blockCount = (settings: Settings, blocks: number) =>
  settings.human ? humanSize(blocks * 512) : String(Math.ceil(blocks / 2));

class Lister {
  readonly run: Run;
  readonly settings: Settings;
  readonly painter = new Painter();
  /** Something has been printed: later directory listings start with a blank line. */
  printed = false;

  constructor(run: Run, settings: Settings) {
    this.run = run;
    this.settings = settings;
  }

  entry(name: string, path: string, stat: Stat): Entry {
    if (!this.settings.resolveTargets || fileType(stat.st_mode) !== "symlink") return { name, path, stat };
    const target = attempt(() => readLink(this.run.sys, path));
    if (typeof target !== "string") return { name, path, stat };
    return { name, path, stat, target: { name: target, stat: tryStat(this.run.sys, path, true) } };
  }

  /** The name as shown, with color and `-F`'s mark; `padQuotes` aligns unquoted names with quoted ones. Painted when rendered, so the color reset lands in output order. */
  name(entry: Entry, padQuotes: boolean): Cell {
    const { settings } = this;
    const shown = display(settings, entry.name);
    const lead = padQuotes && !shown.startsWith("'") && !shown.startsWith('"') && !shown.startsWith("$") ? " " : "";
    const mark =
      settings.classify && !(settings.format === "long" && entry.target !== undefined) ? indicator(entry.stat) : "";
    const colors = settings.colors;
    const render = () =>
      `${lead}${colors === undefined ? shown : this.painter.paint(colors, entryColor(colors, entry), shown)}${mark}`;
    return { render, width: lead.length + [...shown].length + mark.length };
  }

  /** Prints `entries`; column widths in `-l` also cover `measured` (GNU sizes the operand table before it sets directories aside). */
  print(entries: readonly Entry[], total: boolean, measured: readonly Entry[] = entries): void {
    const { settings, run } = this;
    const padQuotes =
      settings.quoting.startsWith("shell") &&
      settings.format !== "one" &&
      entries.some((entry) => display(settings, entry.name) !== entry.name);
    if (total && (settings.format === "long" || settings.blocks)) {
      run.out.text(
        `total ${blockCount(
          settings,
          entries.reduce((sum, entry) => sum + entry.stat.st_blocks, 0)
        )}\n`
      );
    }
    const inodeWidth = Math.max(0, ...entries.map((entry) => String(entry.stat.st_ino).length));
    const blockWidth = Math.max(0, ...entries.map((entry) => blockCount(settings, entry.stat.st_blocks).length));
    const prefix = (entry: Entry) =>
      `${settings.inodes ? `${String(entry.stat.st_ino).padStart(inodeWidth)} ` : ""}${settings.blocks ? `${blockCount(settings, entry.stat.st_blocks).padStart(blockWidth)} ` : ""}`;
    if (settings.format === "long") return this.long(entries, measured, prefix, padQuotes);
    const cells = entries.map((entry): Cell => {
      const name = this.name(entry, padQuotes);
      const lead = prefix(entry);
      return { render: () => lead + name.render(), width: lead.length + name.width };
    });
    if (settings.format === "one") {
      for (const cell of cells) run.out.text(`${cell.render()}\n`);
      return;
    }
    this.grid(cells);
  }

  long(
    entries: readonly Entry[],
    measured: readonly Entry[],
    prefix: (entry: Entry) => string,
    padQuotes: boolean
  ): void {
    const { settings, run } = this;
    const owner = (entry: Entry) =>
      settings.numeric
        ? String(entry.stat.st_uid)
        : (settings.names.user(entry.stat.st_uid) ?? String(entry.stat.st_uid));
    const group = (entry: Entry) =>
      settings.numeric
        ? String(entry.stat.st_gid)
        : (settings.names.group(entry.stat.st_gid) ?? String(entry.stat.st_gid));
    const size = (entry: Entry) => {
      const kind = fileType(entry.stat.st_mode);
      if (kind === "char" || kind === "block") {
        const dev = entry.stat.st_rdev;
        return `${Number(((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn))}, ${String(Number((dev & 0xffn) | ((dev >> 12n) & ~0xffn))).padStart(3)}`;
      }
      return settings.human ? humanSize(entry.stat.st_size) : String(entry.stat.st_size);
    };
    const row = (entry: Entry) => ({
      entry,
      links: String(entry.stat.st_nlink),
      owner: owner(entry),
      group: group(entry),
      size: size(entry)
    });
    const rows = entries.map(row);
    const all = measured === entries ? rows : measured.map(row);
    const width = (pick: (row: (typeof rows)[number]) => string) => Math.max(0, ...all.map((row) => pick(row).length));
    const [links, owners, groups, sizes] = [
      width((row) => row.links),
      width((row) => row.owner),
      width((row) => row.group),
      width((row) => row.size)
    ];
    const align = (text: string, size: number, numeric: boolean) => (numeric ? text.padStart(size) : text.padEnd(size));
    for (const row of rows) {
      const { entry } = row;
      let line = `${prefix(entry)}${modeString(entry.stat.st_mode)} ${row.links.padStart(links)} ${align(row.owner, owners, settings.numeric || /^\d+$/.test(row.owner))} ${align(row.group, groups, settings.numeric || /^\d+$/.test(row.group))} ${row.size.padStart(sizes)} ${lsTime(entry.stat.st_mtime, settings.now)} ${this.name(entry, padQuotes).render()}`;
      if (fileType(entry.stat.st_mode) === "symlink") {
        const target = entry.target ?? { name: readLinkOr(run, entry.path), stat: undefined };
        let shown = display(settings, target.name);
        if (entry.target !== undefined && settings.colors !== undefined) {
          const key = colorKey(settings.colors, target.stat, target.name);
          shown = this.painter.paint(settings.colors, colorCode(settings.colors, key), shown);
        }
        line += ` -> ${shown}${settings.classify && entry.target !== undefined ? indicator(entry.target.stat) : ""}`;
      }
      run.out.text(`${line}\n`);
    }
  }

  /** GNU's column layout: the most columns whose widths fit, filled down (`-C`) or across (`-x`), padded with tabs unless colored or unlimited. */
  grid(cells: readonly Cell[]): void {
    const { settings, run } = this;
    const count = cells.length;
    if (count === 0) return;
    const across = settings.format === "across";
    const limit = settings.width === 0 ? count : Math.max(1, Math.min(count, Math.floor(settings.width / 3)));
    let chosen = { columns: 1, widths: [Math.max(...cells.map((cell) => cell.width))] };
    for (let columns = limit; columns >= 1; columns -= 1) {
      const rows = Math.ceil(count / columns);
      const widths = Array.from({ length: columns }, () => 0);
      cells.forEach((cell, index) => {
        const column = across ? index % columns : Math.floor(index / rows);
        widths[column] = Math.max(widths[column] as number, cell.width + (column === columns - 1 ? 0 : 2));
      });
      const used = widths.reduce((sum, value) => sum + value, 0);
      if (settings.width === 0 || used < settings.width) {
        chosen = { columns, widths };
        break;
      }
    }
    const { columns, widths } = chosen;
    const rows = Math.ceil(count / columns);
    const tabs = settings.colors === undefined && settings.width !== 0;
    const indent = (from: number, to: number) => {
      let text = "";
      for (let at = from; at < to;) {
        if (tabs && Math.floor(to / 8) > Math.floor((at + 1) / 8)) {
          text += "\t";
          at += 8 - (at % 8);
        } else {
          text += " ";
          at += 1;
        }
      }
      return text;
    };
    let out = "";
    if (across) {
      let position = 0;
      cells.forEach((cell, index) => {
        const column = index % columns;
        if (index > 0) {
          if (column === 0) {
            out += "\n";
            position = 0;
          } else {
            const previous = cells[index - 1] as (typeof cells)[number];
            out += indent(position + previous.width, position + (widths[column - 1] as number));
            position += widths[column - 1] as number;
          }
        }
        out += cell.render();
      });
      run.out.text(`${out}\n`);
      return;
    }
    for (let row = 0; row < rows; row += 1) {
      let position = 0;
      for (let column = 0, index = row; index < count; column += 1, index += rows) {
        const cell = cells[index] as (typeof cells)[number];
        out += cell.render();
        if (index + rows >= count) break;
        out += indent(position + cell.width, position + (widths[column] as number));
        position += widths[column] as number;
      }
      out += "\n";
    }
    run.out.text(out);
  }

  /** Lists directory `path` (shown as `label`), then its subdirectories under `-R`. */
  directory(path: string, label: string, header: boolean, operand: boolean): void {
    const { settings, run } = this;
    if (this.printed) run.out.text("\n");
    if (header) run.out.text(`${display(settings, label)}:\n`);
    this.printed = true;
    let names: string[];
    try {
      names = readDir(run.sys, path);
    } catch (error) {
      fault(run, `cannot open directory ${quote(label)}: ${strerror(error)}`, operand ? 2 : 1);
      return;
    }
    if (settings.hidden === "all") names.push(".", "..");
    const entries: Entry[] = [];
    for (const name of names) {
      if (settings.hidden === "skip" && name.startsWith(".")) continue;
      const child = joinPath(path, name);
      try {
        entries.push(this.entry(name, child, statPath(run.sys, child, false)));
      } catch (error) {
        fault(run, `cannot access ${quote(joinPath(label, name))}: ${strerror(error)}`, 1);
      }
    }
    entries.sort(compare(settings));
    this.print(entries, true);
    if (!settings.recursive) return;
    for (const entry of entries) {
      if (entry.name === "." || entry.name === ".." || !isDir(entry.stat)) continue;
      this.directory(entry.path, joinPath(label, entry.name), true, false);
    }
  }
}

/** Reports an error; ls ends with the worst status seen (2 for an operand it could not access). */
function fault(run: Run, message: string, status: 1 | 2): void {
  const before = run.status;
  run.error(message, status);
  run.status = Math.max(before, status);
}

function readLinkOr(run: Run, path: string): string {
  const target = attempt(() => readLink(run.sys, path));
  return typeof target === "string" ? target : "";
}

const COLOR_WORDS: Readonly<Record<string, "always" | "never" | "auto">> = {
  always: "always",
  yes: "always",
  force: "always",
  never: "never",
  no: "never",
  none: "never",
  auto: "auto",
  tty: "auto",
  "if-tty": "auto"
};

function terminalWidth(run: Run): number {
  const fromEnv = Number(run.env["COLUMNS"] ?? "");
  let width = Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : 80;
  const size = attempt(() => run.sys.ioctl(1, "TIOCGWINSZ"));
  if (size instanceof Uint8Array && size.byteLength >= 4) {
    const columns = new DataView(size.buffer, size.byteOffset, size.byteLength).getUint16(2, true);
    if (columns > 0) width = columns;
  }
  return width;
}

function settingsOf(run: Run): Settings {
  const { options } = run;
  const tty = run.isatty(1);
  const color = options.value("color");
  let when: "always" | "never" | "auto" = "never";
  if (options.has("color")) {
    const word = color === undefined ? "always" : COLOR_WORDS[color];
    if (word === undefined) {
      return run.fail(
        `invalid argument ${quote(color ?? "")} for '--color'\nValid arguments are:\n  - 'always', 'yes', 'force'\n  - 'never', 'no', 'none'\n  - 'auto', 'tty', 'if-tty'\nTry 'ls --help' for more information.`
      );
    }
    when = word;
  }
  const colors = when === "always" || (when === "auto" && tty) ? parseColors(run.env) : undefined;
  const formatKey = options.last("l", "n", "1", "C", "x");
  const format: Format =
    formatKey === "l" || formatKey === "n"
      ? "long"
      : formatKey === "1"
        ? "one"
        : formatKey === "C"
          ? "columns"
          : formatKey === "x"
            ? "across"
            : tty
              ? "columns"
              : "one";
  const style = options.value("quoting-style");
  if (style !== undefined && !(QUOTINGS as readonly string[]).includes(style)) {
    return run.fail(
      `invalid argument ${quote(style)} for '--quoting-style'\nValid arguments are:\n${QUOTINGS.map((word) => `  - '${word}'\n`).join("")}Try 'ls --help' for more information.`
    );
  }
  const widthText = options.value("w");
  let width = format === "columns" || format === "across" ? terminalWidth(run) : 80;
  if (widthText !== undefined) {
    if (!/^\d+$/.test(widthText)) run.fail(`invalid line width: ${quote(widthText)}`, 2);
    width = Number(widthText);
  }
  const classify = options.has("F");
  const long = format === "long";
  const checkLinks =
    colors !== undefined &&
    (colorCode(colors, "or") !== "" ||
      (colors.linkAsTarget && colorCode(colors, "ex") !== "") ||
      (long && colorCode(colors, "mi") !== ""));
  return {
    hidden: options.last("a", "A") === "a" ? "all" : options.has("A") ? "almost" : "skip",
    format,
    sort: options.last("t", "S") === "t" ? "time" : options.last("t", "S") === "S" ? "size" : "name",
    reverse: options.has("r"),
    recursive: options.has("R"),
    directories: options.has("d"),
    numeric: options.has("n"),
    human: options.has("h"),
    classify,
    blocks: options.has("s"),
    inodes: options.has("i"),
    quoting: (style as Quoting | undefined) ?? (tty ? "shell-escape" : "literal"),
    colors,
    resolveTargets: (long && classify) || checkLinks,
    width,
    now: now(run.sys),
    names: new Names(run.sys)
  };
}

export default utility({
  name: "ls",
  usage: "[OPTION]... [FILE]...",
  summary:
    "List information about the FILEs (the current directory by default). Entries are sorted by name in C-locale byte order. Times are shown in UTC.",
  usageStatus: 2,
  options: [
    { key: "a", short: "a", long: "all", help: "do not ignore entries starting with ." },
    { key: "A", short: "A", long: "almost-all", help: "do not list implied . and .." },
    { key: "C", short: "C", help: "list entries by columns" },
    {
      key: "color",
      long: "color",
      arg: "optional",
      value: "WHEN",
      help: "color the output WHEN: 'always' (default if omitted), 'auto', or 'never'"
    },
    { key: "d", short: "d", long: "directory", help: "list directories themselves, not their contents" },
    { key: "F", short: "F", long: "classify", help: "append indicator (one of */=@|) to entries" },
    { key: "h", short: "h", long: "human-readable", help: "with -l and -s, print sizes like 1K 234M 2G etc." },
    { key: "i", short: "i", long: "inode", help: "print the index number of each file" },
    { key: "l", short: "l", help: "use a long listing format" },
    { key: "n", short: "n", long: "numeric-uid-gid", help: "like -l, but list numeric user and group IDs" },
    {
      key: "quoting-style",
      long: "quoting-style",
      arg: "required",
      value: "WORD",
      help: "use quoting style WORD for entry names: literal, shell, shell-always, shell-escape, shell-escape-always, c, escape"
    },
    { key: "r", short: "r", long: "reverse", help: "reverse order while sorting" },
    { key: "R", short: "R", long: "recursive", help: "list subdirectories recursively" },
    { key: "s", short: "s", long: "size", help: "print the allocated size of each file, in blocks" },
    { key: "S", short: "S", help: "sort by file size, largest first" },
    { key: "t", short: "t", help: "sort by time, newest first" },
    {
      key: "w",
      short: "w",
      long: "width",
      arg: "required",
      value: "COLS",
      help: "set output width to COLS. 0 means no limit"
    },
    { key: "x", short: "x", help: "list entries by lines instead of by columns" },
    { key: "1", short: "1", help: "list one file per line" }
  ],
  main(run) {
    const settings = settingsOf(run);
    const lister = new Lister(run, settings);
    const operands = run.operands.length === 0 ? ["."] : run.operands;
    const followDirs = !settings.directories && !settings.classify && settings.format !== "long";
    const files: Entry[] = [];
    const dirs: Entry[] = [];
    for (const operand of operands) {
      const own = attempt(() => statPath(run.sys, operand, false));
      if ("errno" in own) {
        fault(run, `cannot access ${quote(operand)}: ${errnoText(own.errno)}`, 2);
        continue;
      }
      let stat = own;
      if (fileType(own.st_mode) === "symlink" && (followDirs || operand.endsWith("/")) && !settings.directories) {
        const followed = tryStat(run.sys, operand, true);
        if (followed !== undefined && (isDir(followed) || operand.endsWith("/"))) stat = followed;
      }
      const entry = lister.entry(operand, operand, stat);
      if (!settings.directories && isDir(stat)) dirs.push(entry);
      else files.push(entry);
    }
    const order = compare(settings);
    files.sort(order);
    dirs.sort(order);
    if (files.length > 0) {
      lister.print(files, false, [...files, ...dirs]);
      lister.printed = true;
    }
    const header = operands.length > 1 || settings.recursive;
    for (const dir of dirs) lister.directory(dir.path, dir.name, header, true);
    return 0;
  }
});
