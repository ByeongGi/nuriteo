import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Stat } from "../../../protocol/src/sys/index.ts";
import { compileGlob } from "../shell/pattern.ts";
import { bin, binText, utf8, utf8Bin } from "./lib/bytes.ts";
import { joinPath, readDir } from "./lib/dir.ts";
import type { DirEntry } from "./lib/dir.ts";
import { errnoText, errnoOf, strerror } from "./lib/errors.ts";
import { helpText } from "./lib/args.ts";
import { lines, readAll } from "./lib/io.ts";
import { runCommand } from "./lib/spawn.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, mode: MODE, access: ACCESS } = SYSCALL_FLAGS;

/** One file as find visits it. `stat` follows symlinks as -H/-L/-P say; `lstat` never does. */
type Visit = {
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly start: string;
  readonly stat: Stat;
  readonly lstat: Stat;
  /** The file a symlink names, or undefined for a broken link and anything that is not a link. */
  readonly target: Stat | undefined;
};

type Predicate = (file: Visit) => boolean;

type Node =
  | { readonly kind: "and" | "or" | "comma"; readonly left: Node; readonly right: Node }
  | { readonly kind: "not"; readonly operand: Node }
  | { readonly kind: "primary"; readonly test: Predicate };

/** What the expression may set besides its tests: global options and per-run actions. */
type Settings = {
  maxdepth: number;
  mindepth: number;
  depthFirst: boolean;
  /** Set when the expression holds an action, so no default -print is added. */
  hasAction: boolean;
  readonly execs: Exec[];
};

/** A -exec/-execdir/-ok: its command template, and for `{} +` the paths gathered so far. */
type Exec = {
  readonly argv: readonly string[];
  readonly plus: boolean;
  readonly inDir: boolean;
  batch: string[];
  batchDir: string;
  size: number;
};

class FindError extends Error {}

const BATCH_LIMIT = 128 * 1024;

function typeLetter(mode: number): string {
  switch (mode & MODE.S_IFMT) {
    case MODE.S_IFDIR:
      return "d";
    case MODE.S_IFLNK:
      return "l";
    case MODE.S_IFIFO:
      return "p";
    case MODE.S_IFSOCK:
      return "s";
    case MODE.S_IFBLK:
      return "b";
    case MODE.S_IFCHR:
      return "c";
    default:
      return "f";
  }
}

function symbolicMode(mode: number): string {
  const type = typeLetter(mode);
  const bits = "rwxrwxrwx".split("").map((char, index) => ((mode & (0o400 >> index)) !== 0 ? char : "-"));
  const special = (index: number, bit: number, set: string, unset: string) => {
    if ((mode & bit) !== 0) bits[index] = bits[index] === "x" ? set : unset;
  };
  special(2, 0o4000, "s", "S");
  special(5, 0o2000, "s", "S");
  special(8, 0o1000, "t", "T");
  return (type === "f" ? "-" : type) + bits.join("");
}

/** `+N`, `-N` or `N` compared with `value`. */
function numeric(name: string, arg: string): (value: number) => boolean {
  const found = /^([+-]?)(\d+)$/.exec(arg);
  if (found === null) throw new FindError(`invalid argument \`${arg}' to \`${name}'`);
  const n = Number(found[2]);
  if (found[1] === "+") return (value) => value > n;
  if (found[1] === "-") return (value) => value < n;
  return (value) => value === n;
}

const SIZE_UNITS: Readonly<Record<string, number>> = { c: 1, w: 2, b: 512, k: 1024, M: 1024 ** 2, G: 1024 ** 3 };

/** A -perm mode: octal, or symbolic clauses applied to 0. */
function parseMode(text: string): number | undefined {
  if (/^[0-7]+$/.test(text)) return parseInt(text, 8);
  let mode = 0;
  for (const clause of text.split(",")) {
    const found = /^([ugoa]*)([-+=])([rwxXst]*)$/.exec(clause);
    if (found === null) return undefined;
    const who = found[1] === "" || (found[1] as string).includes("a") ? "ugo" : (found[1] as string);
    let bits = 0;
    for (const perm of found[3] as string) {
      for (const scope of who) {
        const shift = scope === "u" ? 6 : scope === "g" ? 3 : 0;
        if (perm === "r") bits |= 4 << shift;
        if (perm === "w") bits |= 2 << shift;
        if (perm === "x" || perm === "X") bits |= 1 << shift;
        if (perm === "s" && scope === "u") bits |= 0o4000;
        if (perm === "s" && scope === "g") bits |= 0o2000;
        if (perm === "t") bits |= 0o1000;
      }
    }
    if (found[2] === "+") mode |= bits;
    else if (found[2] === "-") mode &= ~bits;
    else {
      let mask = 0;
      for (const scope of who) mask |= scope === "u" ? 0o4700 : scope === "g" ? 0o2070 : 0o1007;
      mode = (mode & ~mask) | bits;
    }
  }
  return mode;
}

/** The id of a user or group name in `/etc/passwd` or `/etc/group`, or the number given. */
function lookupId(run: Run, file: string, name: string): number | undefined {
  if (/^\d+$/.test(name)) return Number(name);
  try {
    const fd = run.sys.openat(AT.AT_FDCWD, file, SYSCALL_FLAGS.open.O_RDONLY | SYSCALL_FLAGS.open.O_CLOEXEC, 0);
    const text = bin(readAll(run.sys, fd));
    run.sys.close(fd);
    for (const line of text.split("\n")) {
      const fields = line.split(":");
      if (fields[0] === name && fields[2] !== undefined) return Number(fields[2]);
    }
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
  }
  return undefined;
}

function nameOf(run: Run, file: string, id: number): string {
  try {
    const fd = run.sys.openat(AT.AT_FDCWD, file, SYSCALL_FLAGS.open.O_RDONLY | SYSCALL_FLAGS.open.O_CLOEXEC, 0);
    const text = bin(readAll(run.sys, fd));
    run.sys.close(fd);
    for (const line of text.split("\n")) {
      const fields = line.split(":");
      if (Number(fields[2]) === id && fields[0] !== undefined && fields[2] !== undefined) return fields[0];
    }
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
  }
  return String(id);
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December"
];

/** A -printf time directive (`%Tk` and friends) in UTC, with GNU's ten-digit fractions. */
function timeField(seconds: number, nanos: number, letter: string): string | undefined {
  const date = new Date(seconds * 1000);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const fraction = `${String(nanos).padStart(9, "0")}0`;
  const h = date.getUTCHours();
  const fields: Readonly<Record<string, () => string>> = {
    "@": () => `${seconds}.${fraction}`,
    Y: () => String(date.getUTCFullYear()),
    y: () => pad(date.getUTCFullYear() % 100),
    m: () => pad(date.getUTCMonth() + 1),
    d: () => pad(date.getUTCDate()),
    e: () => String(date.getUTCDate()).padStart(2, " "),
    H: () => pad(h),
    k: () => String(h).padStart(2, " "),
    I: () => pad(h % 12 === 0 ? 12 : h % 12),
    l: () => String(h % 12 === 0 ? 12 : h % 12).padStart(2, " "),
    M: () => pad(date.getUTCMinutes()),
    S: () => `${pad(date.getUTCSeconds())}.${fraction}`,
    T: () => `${pad(h)}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${fraction}`,
    F: () => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`,
    D: () => `${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}/${pad(date.getUTCFullYear() % 100)}`,
    a: () => DAYS[date.getUTCDay()] as string,
    A: () => DAY_NAMES[date.getUTCDay()] as string,
    b: () => MONTHS[date.getUTCMonth()] as string,
    h: () => MONTHS[date.getUTCMonth()] as string,
    B: () => MONTH_NAMES[date.getUTCMonth()] as string,
    p: () => (h < 12 ? "AM" : "PM"),
    s: () => String(seconds),
    j: () =>
      pad(
        Math.floor(
          (Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) -
            Date.UTC(date.getUTCFullYear(), 0, 1)) /
            86_400_000
        ) + 1,
        3
      ),
    Z: () => "UTC",
    "+": () =>
      `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}+${pad(h)}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${fraction}`
  };
  return fields[letter]?.();
}

function ctimeText(seconds: number, nanos: number): string {
  const date = new Date(seconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${DAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2, " ")} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${String(nanos).padStart(9, "0")}0 ${date.getUTCFullYear()}`;
}

/** The -printf format compiled to a function of the visit. */
function printfFormat(run: Run, format: string): (file: Visit) => string {
  const pieces: ((file: Visit) => string)[] = [];
  let text = "";
  const flush = () => {
    const literal = text;
    if (literal !== "") pieces.push(() => literal);
    text = "";
  };
  const escapes: Readonly<Record<string, string>> = {
    n: "\n",
    t: "\t",
    "\\": "\\",
    a: "\x07",
    b: "\b",
    f: "\f",
    r: "\r",
    v: "\v",
    "0": "\0"
  };
  for (let at = 0; at < format.length; at += 1) {
    const char = format[at] as string;
    if (char === "\\") {
      const next = format[at + 1];
      const octal = /^[0-7]{1,3}/.exec(format.slice(at + 1))?.[0];
      if (octal !== undefined && octal !== "0") {
        text += String.fromCharCode(parseInt(octal, 8) & 0xff);
        at += octal.length;
      } else if (next === "c") {
        flush();
        pieces.push(() => {
          throw new StopFormat();
        });
        at += 1;
      } else if (next !== undefined && escapes[next] !== undefined) {
        text += escapes[next];
        at += 1;
      } else text += "\\";
      continue;
    }
    if (char !== "%") {
      text += char;
      continue;
    }
    const spec = /^([-+ #0]*)(\d*)(?:\.(\d+))?/.exec(format.slice(at + 1)) as RegExpExecArray;
    at += spec[0].length + 1;
    const directive = format[at];
    if (directive === undefined) {
      text += "%";
      break;
    }
    if (directive === "%") {
      text += "%";
      continue;
    }
    flush();
    const flags = spec[1] as string;
    const width = spec[2] === "" ? 0 : Number(spec[2]);
    const precision = spec[3] === undefined ? undefined : Number(spec[3]);
    const pad = (value: string) => {
      const cut = precision === undefined ? value : value.slice(0, precision);
      return flags.includes("-")
        ? cut.padEnd(width)
        : cut.padStart(width, flags.includes("0") && /^\d/.test(cut) ? "0" : " ");
    };
    let field: (file: Visit) => string;
    if (directive === "T" || directive === "A" || directive === "C") {
      const letter = format[at + 1] ?? "";
      at += 1;
      const pick = (file: Visit): [number, number] =>
        directive === "T"
          ? [file.stat.st_mtime, file.stat.st_mtime_nsec]
          : directive === "A"
            ? [file.stat.st_atime, file.stat.st_atime_nsec]
            : [file.stat.st_ctime, file.stat.st_ctime_nsec];
      field = (file) => {
        const [seconds, nanos] = pick(file);
        return timeField(seconds, nanos, letter) ?? "";
      };
    } else {
      const simple: Readonly<Record<string, (file: Visit) => string>> = {
        p: (file) => file.path,
        f: (file) => file.name,
        h: (file) => {
          const slash = file.path.replace(/\/+$/, "").lastIndexOf("/");
          return slash === -1 ? "." : slash === 0 ? "/" : file.path.slice(0, slash);
        },
        P: (file) => (file.depth === 0 ? "" : file.path.slice(file.start.length).replace(/^\/+/, "")),
        H: (file) => file.start,
        d: (file) => String(file.depth),
        s: (file) => String(file.stat.st_size),
        m: (file) => (flags.includes("#") ? "0" : "") + (file.stat.st_mode & 0o7777).toString(8),
        M: (file) => symbolicMode(file.stat.st_mode),
        y: (file) => typeLetter(file.lstat.st_mode),
        Y: (file) =>
          (file.lstat.st_mode & MODE.S_IFMT) === MODE.S_IFLNK
            ? file.target === undefined
              ? "N"
              : typeLetter(file.target.st_mode)
            : typeLetter(file.lstat.st_mode),
        l: (file) =>
          (file.lstat.st_mode & MODE.S_IFMT) === MODE.S_IFLNK
            ? bin(run.sys.readlinkat(AT.AT_FDCWD, file.path, 4096))
            : "",
        n: (file) => String(file.stat.st_nlink),
        i: (file) => String(file.stat.st_ino),
        U: (file) => String(file.stat.st_uid),
        G: (file) => String(file.stat.st_gid),
        u: (file) => nameOf(run, "/etc/passwd", file.stat.st_uid),
        g: (file) => nameOf(run, "/etc/group", file.stat.st_gid),
        k: (file) => String(Math.ceil(file.stat.st_blocks / 2)),
        b: (file) => String(file.stat.st_blocks),
        D: (file) => String(file.stat.st_dev),
        t: (file) => ctimeText(file.stat.st_mtime, file.stat.st_mtime_nsec),
        a: (file) => ctimeText(file.stat.st_atime, file.stat.st_atime_nsec),
        c: (file) => ctimeText(file.stat.st_ctime, file.stat.st_ctime_nsec)
      };
      const found = simple[directive];
      if (found === undefined) throw new FindError(`warning: unrecognized format directive \`%${directive}'`);
      field = found;
    }
    pieces.push((file) => pad(field(file)));
  }
  flush();
  return (file) => {
    let out = "";
    try {
      for (const piece of pieces) out += piece(file);
    } catch (error) {
      if (!(error instanceof StopFormat)) throw error;
    }
    return out;
  };
}

class StopFormat extends Error {}

/** The finder: parsed expression, settings, and the run's state (pruning, quitting, status). */
class Find {
  readonly run: Run;
  readonly follow: "P" | "H" | "L";
  readonly settings: Settings = { maxdepth: Infinity, mindepth: 0, depthFirst: false, hasAction: false, execs: [] };
  readonly now: number;
  prune = false;
  quit = false;
  status = 0;

  constructor(run: Run, follow: "P" | "H" | "L") {
    this.run = run;
    this.follow = follow;
    const clock = run.sys.clock_gettime(0);
    this.now = clock.tv_sec + clock.tv_nsec / 1e9;
  }

  print(text: string): void {
    this.run.out.bin(text);
  }

  /** The predicate for primary `name` with its arguments taken from `take`. */
  primary(
    name: string,
    take: () => string,
    command: () => { readonly argv: string[]; readonly plus: boolean }
  ): Predicate {
    const { run, settings } = this;
    const global = (apply: () => void): Predicate => {
      apply();
      return () => true;
    };
    const glob = (field: "name" | "path", casefold: boolean): Predicate => {
      const regex = compileGlob(utf8Bin(take()), { casefold });
      return (file) => regex.test(field === "name" ? file.name : file.path);
    };
    const age = (field: "m" | "a" | "c", unit: number, rounded: boolean): Predicate => {
      const arg = take();
      const test = numeric(name, arg);
      return (file) => {
        const time =
          field === "m"
            ? file.stat.st_mtime + file.stat.st_mtime_nsec / 1e9
            : field === "a"
              ? file.stat.st_atime + file.stat.st_atime_nsec / 1e9
              : file.stat.st_ctime + file.stat.st_ctime_nsec / 1e9;
        const delta = (this.now - time) / unit;
        return test(rounded ? Math.floor(delta) : Math.ceil(delta));
      };
    };
    const access =
      (mode: number): Predicate =>
      (file) => {
        try {
          run.sys.faccessat(AT.AT_FDCWD, file.path, mode);
          return true;
        } catch (error) {
          if (errnoOf(error) === undefined) throw error;
          return false;
        }
      };
    const action = (body: Predicate): Predicate => {
      settings.hasAction = true;
      return body;
    };
    const exec = (inDir: boolean, ok: boolean): Predicate => {
      settings.hasAction = true;
      const { argv, plus } = command();
      if (plus && ok) throw new FindError(`missing argument to \`${name}'`);
      if (argv.length === 0) throw new FindError(`missing argument to \`${name}'`);
      const entry: Exec = { argv: plus ? argv.slice(0, -1) : argv, plus, inDir, batch: [], batchDir: "", size: 0 };
      if (plus) {
        settings.execs.push(entry);
        return (file) => {
          const dir = inDir ? this.dirOf(file.path) : "";
          const item = inDir ? `./${file.name}` : file.path;
          if (entry.batch.length > 0 && (entry.size + item.length > BATCH_LIMIT || dir !== entry.batchDir))
            this.flushExec(entry);
          entry.batchDir = dir;
          entry.batch.push(item);
          entry.size += item.length + 1;
          return true;
        };
      }
      return (file) => {
        const item = inDir ? `./${file.name}` : file.path;
        const argvFor = entry.argv.map((arg) => arg.replaceAll("{}", item));
        if (ok) {
          run.out.flush();
          this.prompt(`< ${argvFor[0] ?? ""} ... ${item} > ? `);
          if (!this.confirm()) return false;
        }
        const outcome = runCommand(
          run,
          argvFor.map(binText),
          inDir ? [{ kind: "chdir", path: this.dirOf(file.path) }] : []
        );
        if (outcome.kind === "failed") {
          run.warn(`'${argvFor[0] ?? ""}': ${errnoText(outcome.errno)}`);
          return false;
        }
        return outcome.kind === "exited" && outcome.code === 0;
      };
    };
    const table: Readonly<Record<string, () => Predicate>> = {
      "-name": () => glob("name", false),
      "-iname": () => glob("name", true),
      "-path": () => glob("path", false),
      "-wholename": () => glob("path", false),
      "-ipath": () => glob("path", true),
      "-iwholename": () => glob("path", true),
      "-type": () => this.typeTest(take(), false),
      "-xtype": () => this.typeTest(take(), true),
      "-maxdepth": () => global(() => (settings.maxdepth = this.depthArg(name, take()))),
      "-mindepth": () => global(() => (settings.mindepth = this.depthArg(name, take()))),
      "-depth": () => global(() => (settings.depthFirst = true)),
      "-d": () => global(() => (settings.depthFirst = true)),
      "-noleaf": () => global(() => undefined),
      "-xdev": () => global(() => undefined),
      "-mount": () => global(() => undefined),
      "-ignore_readdir_race": () => global(() => undefined),
      "-noignore_readdir_race": () => global(() => undefined),
      "-nowarn": () => global(() => undefined),
      "-warn": () => global(() => undefined),
      "-true": () => () => true,
      "-false": () => () => false,
      "-empty": () => (file) => {
        const type = file.stat.st_mode & MODE.S_IFMT;
        if (type === MODE.S_IFREG) return file.stat.st_size === 0;
        if (type !== MODE.S_IFDIR) return false;
        try {
          return readDir(run.sys, file.path).length === 0;
        } catch {
          return false;
        }
      },
      "-size": () => {
        const arg = take();
        const found = /^([+-]?)(\d+)([cwbkMG]?)$/.exec(arg);
        if (found === null) throw new FindError(`invalid -size type \`${arg.replace(/^[+-]?\d*/, "")}'`);
        const unit = SIZE_UNITS[found[3] === "" ? "b" : (found[3] as string)] as number;
        const test = numeric(name, `${found[1]}${found[2]}`);
        return (file) => test(Math.ceil(file.stat.st_size / unit));
      },
      "-newer": () => {
        const ref = take();
        let stat: Stat;
        try {
          stat =
            this.follow === "P"
              ? run.sys.newfstatat(AT.AT_FDCWD, ref, AT.AT_SYMLINK_NOFOLLOW)
              : run.sys.newfstatat(AT.AT_FDCWD, ref, 0);
        } catch (error) {
          throw new FindError(`'${ref}': ${strerror(error)}`);
        }
        return (file) =>
          file.stat.st_mtime > stat.st_mtime ||
          (file.stat.st_mtime === stat.st_mtime && file.stat.st_mtime_nsec > stat.st_mtime_nsec);
      },
      "-mtime": () => age("m", 86_400, true),
      "-atime": () => age("a", 86_400, true),
      "-ctime": () => age("c", 86_400, true),
      "-mmin": () => age("m", 60, false),
      "-amin": () => age("a", 60, false),
      "-cmin": () => age("c", 60, false),
      "-perm": () => {
        const arg = take();
        const kind = arg[0] === "-" ? "all" : arg[0] === "/" || arg[0] === "+" ? "any" : "exact";
        const mode = parseMode(kind === "exact" ? arg : arg.slice(1));
        if (mode === undefined) throw new FindError(`invalid mode '${arg}'`);
        return (file) => {
          const bits = file.stat.st_mode & 0o7777;
          if (kind === "all") return (bits & mode) === mode;
          if (kind === "any") return mode === 0 || (bits & mode) !== 0;
          return bits === mode;
        };
      },
      "-user": () => {
        const arg = take();
        const id = lookupId(run, "/etc/passwd", arg);
        if (id === undefined) throw new FindError(`'${arg}' is not the name of a known user`);
        return (file) => file.stat.st_uid === id;
      },
      "-group": () => {
        const arg = take();
        const id = lookupId(run, "/etc/group", arg);
        if (id === undefined) throw new FindError(`'${arg}' is not the name of an existing group`);
        return (file) => file.stat.st_gid === id;
      },
      "-uid": () => {
        const test = numeric(name, take());
        return (file) => test(file.stat.st_uid);
      },
      "-gid": () => {
        const test = numeric(name, take());
        return (file) => test(file.stat.st_gid);
      },
      "-links": () => {
        const test = numeric(name, take());
        return (file) => test(file.stat.st_nlink);
      },
      "-inum": () => {
        const test = numeric(name, take());
        return (file) => test(Number(file.stat.st_ino));
      },
      "-readable": () => access(ACCESS.R_OK),
      "-writable": () => access(ACCESS.W_OK),
      "-executable": () => access(ACCESS.X_OK),
      "-print": () => action((file) => (this.print(`${file.path}\n`), true)),
      "-print0": () => action((file) => (this.print(`${file.path}\0`), true)),
      "-printf": () => {
        const format = printfFormat(run, utf8Bin(take()));
        return action((file) => (this.print(format(file)), true));
      },
      "-prune": () => () => {
        if (!settings.depthFirst) this.prune = true;
        return true;
      },
      "-quit": () => action(() => (this.quit = true)),
      "-delete": () => {
        settings.depthFirst = true;
        return action((file) => {
          if (file.depth === 0 && file.path === ".") return true;
          const isDir = (file.lstat.st_mode & MODE.S_IFMT) === MODE.S_IFDIR;
          try {
            run.sys.unlinkat(AT.AT_FDCWD, file.path, isDir ? AT.AT_REMOVEDIR : 0);
            return true;
          } catch (error) {
            run.error(`cannot delete '${file.path}': ${strerror(error)}`);
            this.status = 1;
            return false;
          }
        });
      },
      "-exec": () => exec(false, false),
      "-execdir": () => exec(true, false),
      "-ok": () => exec(false, true),
      "-okdir": () => exec(true, true)
    };
    const build = table[name];
    if (build === undefined) throw new FindError(`unknown predicate \`${name}'`);
    return build();
  }

  /** `-ok`'s question on stderr, with no newline, as GNU asks it. */
  prompt(text: string): void {
    this.run.out.flush();
    try {
      this.run.sys.write(2, utf8(text));
    } catch {
      // Prompting on a closed stderr is not fatal; the answer is still read.
    }
  }

  #answers: Generator<string> | undefined;

  confirm(): boolean {
    this.#answers ??= lines(this.run.sys, 0);
    const next = this.#answers.next();
    return !next.done && /^[yY]/.test(next.value);
  }

  dirOf(path: string): string {
    const slash = path.lastIndexOf("/");
    return slash === -1 ? "." : slash === 0 ? "/" : path.slice(0, slash);
  }

  depthArg(name: string, arg: string): number {
    if (!/^\d+$/.test(arg))
      throw new FindError(`Expected a positive decimal integer argument to ${name}, but got '${arg}'`);
    return Number(arg);
  }

  typeTest(arg: string, opposite: boolean): Predicate {
    const letters = arg.split(",");
    for (const letter of letters) {
      if (!/^[fdlpsbcD]$/.test(letter))
        throw new FindError(`Unknown argument to ${opposite ? "-xtype" : "-type"}: ${letter}`);
    }
    return (file) => {
      let stat: Stat | undefined;
      if (!opposite)
        stat =
          this.follow === "L"
            ? (file.target ?? file.lstat)
            : file.depth === 0 && this.follow === "H"
              ? (file.target ?? file.lstat)
              : file.lstat;
      else stat = this.follow === "L" ? file.lstat : (file.target ?? file.lstat);
      return letters.includes(typeLetter(stat.st_mode));
    };
  }

  flushExec(entry: Exec): void {
    if (entry.batch.length === 0) return;
    const argv = [...entry.argv, ...entry.batch].map(binText);
    entry.batch = [];
    entry.size = 0;
    const outcome = runCommand(this.run, argv, entry.inDir ? [{ kind: "chdir", path: entry.batchDir }] : []);
    if (outcome.kind === "failed") {
      this.run.warn(`'${argv[0] ?? ""}': ${errnoText(outcome.errno)}`);
      this.status = 1;
    } else if (outcome.kind !== "exited" || outcome.code !== 0) this.status = 1;
  }

  evaluate(node: Node, file: Visit): boolean {
    switch (node.kind) {
      case "primary":
        return node.test(file);
      case "not":
        return !this.evaluate(node.operand, file);
      case "and":
        return this.evaluate(node.left, file) && !this.quit && this.evaluate(node.right, file);
      case "or":
        return this.evaluate(node.left, file) || (!this.quit && this.evaluate(node.right, file));
      case "comma":
        this.evaluate(node.left, file);
        return !this.quit && this.evaluate(node.right, file);
    }
  }

  /** Visits `path` and, for a directory within `maxdepth`, everything under it. */
  walk(expression: Node, path: string, name: string, depth: number, start: string, ancestors: readonly bigint[]): void {
    const { run, settings } = this;
    let lstat: Stat;
    try {
      lstat = run.sys.newfstatat(AT.AT_FDCWD, path, AT.AT_SYMLINK_NOFOLLOW);
    } catch (error) {
      run.error(`'${path}': ${strerror(error)}`);
      this.status = 1;
      return;
    }
    let target: Stat | undefined;
    if ((lstat.st_mode & MODE.S_IFMT) === MODE.S_IFLNK) {
      try {
        target = run.sys.newfstatat(AT.AT_FDCWD, path, 0);
      } catch (error) {
        if (errnoOf(error) === undefined) throw error;
      }
    }
    const follows = this.follow === "L" || (this.follow === "H" && depth === 0);
    const stat = follows ? (target ?? lstat) : lstat;
    const file: Visit = { path, name, depth, start, stat, lstat, target };
    const isDir = (stat.st_mode & MODE.S_IFMT) === MODE.S_IFDIR;
    const evaluate = () => {
      if (depth >= settings.mindepth) this.evaluate(expression, file);
    };
    this.prune = false;
    if (!settings.depthFirst) evaluate();
    if (this.quit) return;
    if (isDir && depth < settings.maxdepth && !this.prune) {
      const key = (stat.st_dev << 32n) ^ stat.st_ino;
      if (follows && ancestors.includes(key)) {
        run.error(`File system loop detected; '${path}' is part of the same file system loop as '${start}'.`);
        this.status = 1;
      } else {
        let entries: DirEntry[];
        try {
          entries = readDir(run.sys, path);
        } catch (error) {
          run.error(`'${path}': ${strerror(error)}`);
          this.status = 1;
          entries = [];
        }
        for (const entry of entries) {
          this.walk(expression, joinPath(path, entry.name), entry.name, depth + 1, start, [...ancestors, key]);
          if (this.quit) return;
        }
      }
    }
    if (settings.depthFirst) evaluate();
  }
}

const OPERATORS = new Set(["!", "-not", "(", ")", "-a", "-and", "-o", "-or", ","]);
const PATTERN_TAKERS = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-lname",
  "-ilname"
]);

/** Recursive descent over the expression tokens with find's precedence: `!` > `-a` > `-o` > `,`. */
class ExpressionParser {
  readonly tokens: readonly string[];
  readonly find: Find;
  at = 0;

  constructor(tokens: readonly string[], find: Find) {
    this.tokens = tokens;
    this.find = find;
  }

  peek(): string | undefined {
    return this.tokens[this.at];
  }

  comma(): Node {
    let left = this.or();
    while (this.peek() === ",") {
      this.at += 1;
      if (this.peek() === undefined)
        throw new FindError("invalid expression; you have used a binary operator ',' with nothing after it.");
      left = { kind: "comma", left, right: this.or() };
    }
    return left;
  }

  or(): Node {
    let left = this.and();
    while (this.peek() === "-o" || this.peek() === "-or") {
      const op = this.peek() as string;
      this.at += 1;
      if (this.peek() === undefined || this.peek() === ")" || this.peek() === ",")
        throw new FindError(`invalid expression; you have used a binary operator '${op}' with nothing after it.`);
      left = { kind: "or", left, right: this.and() };
    }
    return left;
  }

  and(): Node {
    let left = this.unary();
    for (;;) {
      const token = this.peek();
      if (token === "-a" || token === "-and") {
        this.at += 1;
        if (this.peek() === undefined || this.peek() === ")")
          throw new FindError(`invalid expression; you have used a binary operator '${token}' with nothing after it.`);
        left = { kind: "and", left, right: this.unary() };
      } else if (token !== undefined && token !== ")" && token !== "," && token !== "-o" && token !== "-or")
        left = { kind: "and", left, right: this.unary() };
      else return left;
    }
  }

  unary(): Node {
    const token = this.peek();
    if (token === undefined) throw new FindError("invalid expression");
    if (token === "!" || token === "-not") {
      this.at += 1;
      if (this.peek() === undefined)
        throw new FindError(`invalid expression; you have used a unary operator '${token}' with nothing after it.`);
      return { kind: "not", operand: this.unary() };
    }
    if (token === "(") {
      this.at += 1;
      if (this.peek() === ")") throw new FindError("invalid expression; empty parentheses are not allowed.");
      const inner = this.comma();
      if (this.peek() !== ")")
        throw new FindError("invalid expression; I was expecting to find a ')' somewhere but did not see one.");
      this.at += 1;
      return inner;
    }
    if (token === "-a" || token === "-and" || token === "-o" || token === "-or" || token === ",") {
      throw new FindError(`invalid expression; you have used a binary operator '${token}' with nothing before it.`);
    }
    if (token === ")") throw new FindError("invalid expression; you have too many ')'");
    if (!token.startsWith("-") || token === "-") {
      const previous = this.tokens[this.at - 2];
      const hint =
        previous !== undefined && PATTERN_TAKERS.has(previous)
          ? `\nfind: possible unquoted pattern after predicate \`${previous}'?`
          : "";
      throw new FindError(`paths must precede expression: \`${token}'${hint}`);
    }
    this.at += 1;
    const take = (): string => {
      const value = this.tokens[this.at];
      if (value === undefined) throw new FindError(`missing argument to \`${token}'`);
      this.at += 1;
      return value;
    };
    /** A command up to `;`, or up to `{} +`, which batches paths. */
    const command = (): { readonly argv: string[]; readonly plus: boolean } => {
      const argv: string[] = [];
      for (;;) {
        const value = this.tokens[this.at];
        if (value === undefined) throw new FindError(`missing argument to \`${token}'`);
        this.at += 1;
        if (value === ";") return { argv, plus: false };
        if (value === "+" && argv.at(-1) === "{}") return { argv, plus: true };
        argv.push(value);
      }
    };
    return { kind: "primary", test: this.find.primary(token, take, command) };
  }
}

export default utility({
  name: "find",
  usage: "[-H] [-L] [-P] [path...] [expression]",
  summary:
    "Search for files in a directory hierarchy. Directories are read in the order the kernel returns them, unsorted, as GNU find does. Tests: -name -iname -path -ipath -type -xtype -maxdepth -mindepth -depth -newer -mtime -mmin -atime -amin -ctime -cmin -size -empty -perm -user -group -uid -gid -links -inum -readable -writable -executable -true -false. Actions: -print -print0 -printf -exec -execdir -ok -okdir -delete -prune -quit. Operators: ( ) ! -not -a -and -o -or ,. Times print in UTC.",
  options: [],
  parse: false,
  main(run) {
    const args = run.operands;
    if (args[0] === "--help") {
      run.out.text(helpText(run.name, run.util.usage, run.util.summary, []));
      return 0;
    }
    if (args[0] === "--version") {
      run.out.text("find (nuriteo coreutils) 0.1\n");
      return 0;
    }
    let at = 0;
    let follow: "P" | "H" | "L" = "P";
    for (; at < args.length; at += 1) {
      const arg = args[at] as string;
      if (arg === "-H" || arg === "-L" || arg === "-P") follow = arg.slice(1) as "P" | "H" | "L";
      else if (arg === "--") {
        at += 1;
        break;
      } else break;
    }
    const paths: string[] = [];
    for (; at < args.length; at += 1) {
      const arg = args[at] as string;
      if ((arg.startsWith("-") && arg !== "-") || OPERATORS.has(arg)) break;
      paths.push(arg);
    }
    const tokens = args.slice(at);
    if (tokens.includes("-follow")) follow = "L";
    const find = new Find(run, follow);
    let expression: Node;
    try {
      const parser = new ExpressionParser(
        tokens.filter((token) => token !== "-follow"),
        find
      );
      expression =
        tokens.filter((token) => token !== "-follow").length === 0
          ? { kind: "primary", test: () => true }
          : parser.comma();
      if (parser.at < parser.tokens.length) throw new FindError("invalid expression; you have too many ')'");
    } catch (error) {
      if (error instanceof FindError) return run.fail(error.message);
      throw error;
    }
    if (!find.settings.hasAction)
      expression = {
        kind: "and",
        left: expression,
        right: { kind: "primary", test: (file) => (find.print(`${file.path}\n`), true) }
      };
    for (const start of paths.length === 0 ? ["."] : paths) {
      const trimmed = start.replace(/(.)\/+$/, "$1");
      const name = trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
      find.walk(expression, start, name, 0, start, []);
      if (find.quit) break;
    }
    for (const entry of find.settings.execs) find.flushExec(entry);
    run.out.flush();
    return Math.max(find.status, run.status);
  }
});
