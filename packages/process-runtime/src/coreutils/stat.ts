import type { Stat } from "../../../protocol/src/sys/index.ts";
import { quote, quotef, strerror } from "./lib/errors.ts";
import { fileType, modeString, Names, readLink, statPath, statTime, typeName } from "./lib/fs.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

/** Linux's `major` and `minor` of a dev_t. */
const major = (dev: bigint) => Number(((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn));
const minor = (dev: bigint) => Number((dev & 0xffn) | ((dev >> 12n) & ~0xffn));

type Subject = { readonly path: string; readonly stat: Stat; readonly names: Names; readonly run: Run };

/** Each directive's value, and whether it is a number (for the `0` flag). */
const DIRECTIVES: Readonly<Record<string, (subject: Subject) => string | number | bigint>> = {
  a: ({ stat }) => (stat.st_mode & 0o7777).toString(8),
  A: ({ stat }) => modeString(stat.st_mode),
  b: ({ stat }) => stat.st_blocks,
  B: () => 512,
  d: ({ stat }) => stat.st_dev,
  D: ({ stat }) => stat.st_dev.toString(16),
  f: ({ stat }) => stat.st_mode.toString(16),
  F: ({ stat }) => typeName(stat),
  g: ({ stat }) => stat.st_gid,
  G: ({ stat, names }) => names.group(stat.st_gid) ?? "UNKNOWN",
  h: ({ stat }) => stat.st_nlink,
  i: ({ stat }) => stat.st_ino,
  n: ({ path }) => path,
  N: ({ path, stat, run }) =>
    fileType(stat.st_mode) === "symlink" ? `${quote(path)} -> ${quote(readLink(run.sys, path))}` : quote(path),
  o: ({ stat }) => stat.st_blksize,
  s: ({ stat }) => stat.st_size,
  t: ({ stat }) => major(stat.st_rdev).toString(16),
  T: ({ stat }) => minor(stat.st_rdev).toString(16),
  u: ({ stat }) => stat.st_uid,
  U: ({ stat, names }) => names.user(stat.st_uid) ?? "UNKNOWN",
  w: () => "-",
  W: () => 0,
  x: ({ stat }) => statTime(stat.st_atime, stat.st_atime_nsec),
  X: ({ stat }) => stat.st_atime,
  y: ({ stat }) => statTime(stat.st_mtime, stat.st_mtime_nsec),
  Y: ({ stat }) => stat.st_mtime,
  z: ({ stat }) => statTime(stat.st_ctime, stat.st_ctime_nsec),
  Z: ({ stat }) => stat.st_ctime,
  Hd: ({ stat }) => major(stat.st_dev),
  Ld: ({ stat }) => minor(stat.st_dev),
  Hr: ({ stat }) => major(stat.st_rdev),
  Lr: ({ stat }) => minor(stat.st_rdev)
};

/** `%[-0 +#]*WIDTH[.PRECISION]` applied to a directive's value. */
function pad(value: string | number | bigint, flags: string, width: string, precision: string | undefined): string {
  const numeric = typeof value !== "string";
  let text = String(value);
  if (precision !== undefined && !numeric) text = text.slice(0, Number(precision));
  else if (precision !== undefined) text = text.padStart(Number(precision), "0");
  const size = Number(width || "0");
  if (flags.includes("-")) return text.padEnd(size);
  if (flags.includes("0") && precision === undefined && /^[0-9a-f]+$/.test(text)) return text.padStart(size, "0");
  return text.padStart(size);
}

const ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  '"': '"'
};

/** `--printf`'s backslash escapes. */
function unescape(text: string): string {
  return text.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (whole, code: string) => {
    if (code.startsWith("x")) return String.fromCharCode(parseInt(code.slice(1), 16));
    if (/^[0-7]/.test(code)) return String.fromCharCode(parseInt(code, 8) & 0xff);
    return ESCAPES[code] ?? whole;
  });
}

function expand(format: string, subject: Subject): string {
  return format.replace(
    /%([-0 +#']*)(\d*)(?:\.(\d*))?([HL][dr]|.)?/g,
    (whole, flags: string, width: string, precision: string | undefined, directive: string | undefined) => {
      if (directive === undefined) return whole;
      if (directive === "%") return "%";
      const value = DIRECTIVES[directive];
      if (value === undefined) return "?";
      return pad(value(subject), flags, width, precision);
    }
  );
}

function defaultFormat(subject: Subject): string {
  const { path, stat } = subject;
  const kind = fileType(stat.st_mode);
  const file = kind === "symlink" ? `${quotef(path)} -> ${quotef(readLink(subject.run.sys, path))}` : quotef(path);
  const device = kind === "char" || kind === "block" ? "Links: %-5h Device type: %Hr,%Lr" : "Links: %h";
  return expand(
    `  File: ${file.replaceAll("%", "%%")}\n  Size: %-10s\tBlocks: %-10b IO Block: %-6o %F\nDevice: %Hd,%Ld\tInode: %-11i ${device}\nAccess: (%04a/%10.10A)  Uid: (%5u/%8U)   Gid: (%5g/%8G)\nAccess: %x\nModify: %y\nChange: %z\n Birth: %w\n`,
    subject
  );
}

export default utility({
  name: "stat",
  usage: "[OPTION]... FILE...",
  summary: "Display file status. Times are shown in UTC.",
  options: [
    { key: "L", short: "L", long: "dereference", help: "follow links" },
    {
      key: "c",
      short: "c",
      long: "format",
      arg: "required",
      value: "FORMAT",
      help: "use the specified FORMAT instead of the default; output a newline after each use of FORMAT"
    },
    {
      key: "printf",
      long: "printf",
      arg: "required",
      value: "FORMAT",
      help: "like --format, but interpret backslash escapes, and do not output a mandatory trailing newline"
    }
  ],
  main(run) {
    const { options, operands } = run;
    if (operands.length === 0) run.usage("missing operand");
    const names = new Names(run.sys);
    const which = options.last("c", "printf");
    const format =
      which === "c"
        ? `${options.value("c") ?? ""}\n`
        : which === "printf"
          ? unescape(options.value("printf") ?? "")
          : undefined;
    for (const path of operands) {
      let stat: Stat;
      try {
        stat = statPath(run.sys, path, options.has("L"));
      } catch (error) {
        run.error(`cannot statx ${quote(path)}: ${strerror(error)}`);
        continue;
      }
      const subject = { path, stat, names, run };
      run.out.text(format === undefined ? defaultFormat(subject) : expand(format, subject));
    }
    return 0;
  }
});
