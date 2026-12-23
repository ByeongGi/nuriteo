/**
 * `tar`: create, extract and list archives as GNU tar 1.34 does, with `-z` through this
 * system's gzip code. It writes POSIX ustar headers, with pax extended headers for what ustar
 * cannot hold (long names and link targets, large sizes and ids); it reads ustar, pax (`x` and
 * `g`), GNU (`L` and `K` long names, the old `ustar  ` magic) and v7 headers. As GNU tar does by
 * default, it removes the prefix through the last `..` and any leading `/` from a member name and
 * from a hard link target, and on extract it refuses a member whose name contains `..`. It
 * defers symlinks that point up or out until the end, so no member can be written through one.
 */
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Stat, Sys } from "../../../protocol/src/sys/index.ts";
import type { Program, ProgramContext } from "../runner.ts";
import { text, utf8 } from "./lib/bytes.ts";
import { errnoOf, errnoText, UtilExit } from "./lib/errors.ts";
import { currentUmask, fileType, Names, permString } from "./lib/fs.ts";
import { ByteSource, GzipError, GzipWriter, gunzip } from "./lib/gzip-format.ts";
import { Output, READ_SIZE, writeAll } from "./lib/io.ts";
import { fields, parseZone } from "./lib/time.ts";
import type { Zone } from "./lib/time.ts";

const { at: AT, open: O, mode: M } = SYSCALL_FLAGS;
const UTIME_NOW = 1_073_741_823;
const BLOCK = 512;
const RECORD = 20 * BLOCK;
const encoder = new TextEncoder();

type Operation = "create" | "extract" | "list";
type Compression = "gzip" | "bzip2" | "xz" | "zstd" | "compress" | undefined;

type Settings = {
  operation: Operation | undefined;
  archive: string | undefined;
  compression: Compression;
  verbose: number;
  toStdout: boolean;
  keepOld: boolean;
  touch: boolean;
  preserve: boolean;
  absolute: boolean;
  numericOwner: boolean;
  strip: number;
  sort: "none" | "name";
  recursion: boolean;
  dereference: boolean;
  autoCompress: boolean;
  /** Operands with the `-C` directory in force where each was given. */
  readonly names: { readonly dir: string | undefined; readonly name: string }[];
  readonly excludes: string[];
  directory: string | undefined;
};

class Fatal extends Error {}

/** One member as a header describes it, after any pax or GNU long-name entries before it. */
type Member = {
  name: string;
  linkname: string;
  type: string;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  mtime: number;
  uname: string;
  gname: string;
  devmajor: number;
  devminor: number;
};

// ---- the program ----

class Tar {
  readonly sys: Sys;
  readonly context: ProgramContext;
  readonly name: string;
  readonly out: Output;
  readonly settings: Settings;
  /** Exit status: 2 once an error was reported, as GNU tar ends "with failure status". */
  failed = false;
  readonly #warnedPrefixes = new Set<string>();
  readonly zone: Zone;
  #names: Names | undefined;

  constructor(context: ProgramContext, settings: Settings) {
    this.sys = context.sys;
    this.context = context;
    this.name = "tar";
    this.settings = settings;
    this.out = new Output(context.sys, 1);
    this.zone = parseZone(context.env["TZ"]);
  }

  get names(): Names {
    this.#names ??= new Names(this.sys);
    return this.#names;
  }

  say(message: string): void {
    this.out.flush();
    try {
      writeAll(this.sys, 2, utf8(`tar: ${message}\n`));
    } catch {
      // Nowhere to report.
    }
  }

  error(message: string): void {
    this.say(message);
    this.failed = true;
  }

  fatal(message: string): never {
    this.say(message);
    return this.abort();
  }

  abort(): never {
    this.say("Error is not recoverable: exiting now");
    throw new Fatal();
  }

  /** GNU's safer_name_suffix: drops leading `/` and everything up to the last `..`, warning once per prefix. */
  safeName(name: string, what: "member names" | "hard link targets"): string {
    if (this.settings.absolute) return name;
    let prefix = 0;
    for (let at = 0; at < name.length;) {
      if (name[at] === "." && name[at + 1] === "." && (name[at + 2] === "/" || at + 2 === name.length)) prefix = at + 2;
      const slash = name.indexOf("/", at);
      at = slash === -1 ? name.length : slash + 1;
    }
    while (name[prefix] === "/") prefix += 1;
    if (prefix > 0) {
      const removed = name.slice(0, prefix);
      const key = `${what}\0${removed}`;
      if (!this.#warnedPrefixes.has(key)) {
        this.#warnedPrefixes.add(key);
        this.say(`Removing leading \`${removed}' from ${what}`);
      }
    }
    const rest = name.slice(prefix);
    return rest === "" && prefix > 0 ? "." : rest;
  }

  /** GNU tar's quoting of names in listings: C escapes for controls, octal for anything not printable ASCII. */
  quote(name: string): string {
    let out = "";
    for (const byte of utf8(name)) {
      if (byte === 0x5c) out += "\\\\";
      else if (byte === 0x0a) out += "\\n";
      else if (byte === 0x09) out += "\\t";
      else if (byte === 0x0d) out += "\\r";
      else if (byte === 0x0c) out += "\\f";
      else if (byte === 0x0b) out += "\\v";
      else if (byte === 0x08) out += "\\b";
      else if (byte === 0x07) out += "\\a";
      else if (byte < 0x20 || byte >= 0x7f) out += `\\${byte.toString(8).padStart(3, "0")}`;
      else out += String.fromCharCode(byte);
    }
    return out;
  }

  /** `-tv`'s line for a member. */
  longLine(member: Member, shownName: string, widths: { ugs: number }): string {
    const typeChar: Readonly<Record<string, string>> = { "5": "d", "2": "l", "1": "h", "3": "c", "4": "b", "6": "p" };
    const mode = `${typeChar[member.type] ?? "-"}${permString(member.mode)}`;
    const user = this.settings.numericOwner || member.uname === "" ? String(member.uid) : member.uname;
    const group = this.settings.numericOwner || member.gname === "" ? String(member.gid) : member.gname;
    const size =
      member.type === "3" || member.type === "4"
        ? `${member.devmajor},${member.devminor}`
        : String(member.type === "1" || member.type === "2" || member.type === "5" ? 0 : member.size);
    const pad = user.length + 1 + group.length + 1 + size.length;
    if (pad > widths.ugs) widths.ugs = pad;
    const t = fields({ sec: member.mtime, nsec: 0 }, this.zone);
    const two = (value: number): string => String(value).padStart(2, "0");
    const date = `${String(t.year).padStart(4, "0")}-${two(t.month)}-${two(t.day)} ${two(t.hour)}:${two(t.minute)}`;
    let line = `${mode} ${user}/${group} ${size.padStart(widths.ugs - pad + size.length)} ${date} ${this.quote(shownName)}`;
    if (member.type === "2") line += ` -> ${this.quote(member.linkname)}`;
    else if (member.type === "1") line += ` link to ${this.quote(member.linkname)}`;
    return `${line}\n`;
  }

  /** Where verbose output goes: stderr when the archive itself is on stdout. */
  verboseOut(line: string): void {
    if (this.settings.operation === "create" && (this.settings.archive ?? "-") === "-") {
      this.out.flush();
      writeAll(this.sys, 2, utf8(line));
    } else this.out.text(line);
  }
}

// ---- argument parsing ----

const LONG: Readonly<Record<string, { readonly key: string; readonly arg?: boolean }>> = {
  create: { key: "c" },
  extract: { key: "x" },
  get: { key: "x" },
  list: { key: "t" },
  file: { key: "f", arg: true },
  directory: { key: "C", arg: true },
  verbose: { key: "v" },
  gzip: { key: "z" },
  gunzip: { key: "z" },
  ungzip: { key: "z" },
  bzip2: { key: "j" },
  xz: { key: "J" },
  zstd: { key: "zstd" },
  compress: { key: "Z" },
  uncompress: { key: "Z" },
  "auto-compress": { key: "a" },
  "to-stdout": { key: "O" },
  "keep-old-files": { key: "k" },
  "skip-old-files": { key: "k" },
  overwrite: { key: "overwrite" },
  touch: { key: "m" },
  "preserve-permissions": { key: "p" },
  "same-permissions": { key: "p" },
  "no-same-permissions": { key: "no-same-permissions" },
  "no-same-owner": { key: "no-same-owner" },
  "same-owner": { key: "same-owner" },
  "absolute-names": { key: "P" },
  "numeric-owner": { key: "numeric-owner" },
  "strip-components": { key: "strip-components", arg: true },
  exclude: { key: "exclude", arg: true },
  sort: { key: "sort", arg: true },
  format: { key: "H", arg: true },
  "no-recursion": { key: "no-recursion" },
  recursion: { key: "recursion" },
  dereference: { key: "h" },
  "one-file-system": { key: "one-file-system" },
  warning: { key: "warning", arg: true },
  help: { key: "help" },
  version: { key: "version" },
  append: { key: "r" },
  update: { key: "u" },
  delete: { key: "delete" },
  concatenate: { key: "A" }
};

/** Short options that take an argument. */
const SHORT_ARG = new Set(["f", "C", "H", "b", "T", "X", "N", "K", "g", "V", "F", "L"]);
const SHORT = new Set([..."ctxvzjJZaOkmpPhrAu", ...SHORT_ARG]);

class Usage extends Error {}

function parse(argv: readonly string[]): Settings {
  const settings: Settings = {
    operation: undefined,
    archive: undefined,
    compression: undefined,
    verbose: 0,
    toStdout: false,
    keepOld: false,
    touch: false,
    preserve: false,
    absolute: false,
    numericOwner: false,
    strip: 0,
    sort: "none",
    recursion: true,
    dereference: false,
    autoCompress: false,
    names: [],
    excludes: [],
    directory: undefined
  };
  const operation = (op: Operation): void => {
    if (settings.operation !== undefined && settings.operation !== op)
      throw new Usage("You may not specify more than one '-Acdtrux', '--delete' or  '--test-label' option");
    settings.operation = op;
  };
  const apply = (key: string, value: string | undefined): void => {
    switch (key) {
      case "c":
        return operation("create");
      case "x":
        return operation("extract");
      case "t":
        return operation("list");
      case "r":
      case "u":
      case "A":
      case "delete":
        throw new Usage(
          `unsupported operation: ${key === "r" ? "--append" : key === "u" ? "--update" : key === "A" ? "--concatenate" : "--delete"}`
        );
      case "f":
        settings.archive = value;
        return;
      case "C":
        settings.directory =
          settings.directory === undefined || (value ?? "").startsWith("/") ? value : `${settings.directory}/${value}`;
        return;
      case "v":
        settings.verbose += 1;
        return;
      case "z":
        settings.compression = "gzip";
        return;
      case "j":
        settings.compression = "bzip2";
        return;
      case "J":
        settings.compression = "xz";
        return;
      case "Z":
        settings.compression = "compress";
        return;
      case "zstd":
        settings.compression = "zstd";
        return;
      case "a":
        settings.autoCompress = true;
        return;
      case "O":
        settings.toStdout = true;
        return;
      case "k":
        settings.keepOld = true;
        return;
      case "overwrite":
        settings.keepOld = false;
        return;
      case "m":
        settings.touch = true;
        return;
      case "p":
        settings.preserve = true;
        return;
      case "no-same-permissions":
        settings.preserve = false;
        return;
      case "P":
        settings.absolute = true;
        return;
      case "numeric-owner":
        settings.numericOwner = true;
        return;
      case "strip-components": {
        if (!/^\d+$/.test(value ?? "")) throw new Usage(`Invalid number of elements: '${value ?? ""}'`);
        settings.strip = Number(value);
        return;
      }
      case "exclude":
        settings.excludes.push(value ?? "");
        return;
      case "sort":
        if (value !== "none" && value !== "name" && value !== "inode")
          throw new Usage(`invalid argument '${value ?? ""}' for '--sort'`);
        settings.sort = value === "name" ? "name" : "none";
        return;
      case "H":
        if (!["ustar", "pax", "posix", "gnu", "oldgnu", "v7"].includes(value ?? ""))
          throw new Usage(`${value ?? ""}: Invalid archive format`);
        return;
      case "no-recursion":
        settings.recursion = false;
        return;
      case "recursion":
        settings.recursion = true;
        return;
      case "h":
        settings.dereference = true;
        return;
      default:
        // Accepted and without effect here: ownership as a non-root user, one file system, warnings.
        return;
    }
  };
  const args = [...argv];
  // Old style: a first argument without a dash is a cluster of letters whose arguments follow in order.
  if (args.length > 0 && !(args[0] as string).startsWith("-")) {
    const letters = args.shift() as string;
    for (const letter of letters) {
      if (!SHORT.has(letter)) throw new Usage(`invalid option -- '${letter}'`);
      if (SHORT_ARG.has(letter)) {
        const value = args.shift();
        if (value === undefined) throw new Usage(`option requires an argument -- '${letter}'`);
        apply(letter, value);
      } else apply(letter, undefined);
    }
  }
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] as string;
    if (arg === "--") {
      for (const rest of args.slice(at + 1)) settings.names.push({ dir: settings.directory, name: rest });
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const given = arg.slice(2, eq === -1 ? undefined : eq);
      const matches = Object.keys(LONG).filter((name) => name.startsWith(given));
      const exact = LONG[given];
      const chosen = exact !== undefined ? given : matches.length === 1 ? matches[0] : undefined;
      if (chosen === undefined)
        throw new Usage(matches.length > 1 ? `option '${arg}' is ambiguous` : `unrecognized option '${arg}'`);
      const spec = LONG[chosen] as { key: string; arg?: boolean };
      let value: string | undefined;
      if (spec.arg === true) {
        if (eq !== -1) value = arg.slice(eq + 1);
        else {
          at += 1;
          value = args[at];
          if (value === undefined) throw new Usage(`option '--${chosen}' requires an argument`);
        }
      } else if (eq !== -1) throw new Usage(`option '--${chosen}' doesn't allow an argument`);
      if (spec.key === "help" || spec.key === "version") throw new UsageExit(spec.key);
      apply(spec.key, value);
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const letter = arg[k] as string;
        if (!SHORT.has(letter)) throw new Usage(`invalid option -- '${letter}'`);
        if (SHORT_ARG.has(letter)) {
          let value = arg.slice(k + 1);
          if (value === "") {
            at += 1;
            value = args[at] as string;
            if (value === undefined) throw new Usage(`option requires an argument -- '${letter}'`);
          }
          apply(letter, value);
          break;
        }
        apply(letter, undefined);
      }
      continue;
    }
    settings.names.push({ dir: settings.directory, name: arg });
  }
  return settings;
}

class UsageExit extends Error {
  readonly which: string;
  constructor(which: string) {
    super(which);
    this.which = which;
  }
}

// ---- pattern matching (--exclude) ----

function wildcard(pattern: string, name: string): boolean {
  let source = "^";
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at] as string;
    if (char === "*") source += ".*";
    else if (char === "?") source += ".";
    else if (char === "[") {
      const close = pattern.indexOf("]", at + 2);
      if (close === -1) source += "\\[";
      else {
        let body = pattern.slice(at + 1, close);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        source += `[${body.replace(/\\/g, "\\\\")}]`;
        at = close;
      }
    } else if (char === "\\" && at + 1 < pattern.length) {
      at += 1;
      source += (pattern[at] as string).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${source}$`, "s").test(name);
}

/** GNU's default for `--exclude`: unanchored (any trailing part of the name), `*` matches `/`. */
function excluded(settings: Settings, name: string): boolean {
  if (settings.excludes.length === 0) return false;
  const trimmed = name.replace(/\/+$/, "");
  const tails = [trimmed];
  for (let at = trimmed.indexOf("/"); at !== -1; at = trimmed.indexOf("/", at + 1)) tails.push(trimmed.slice(at + 1));
  return settings.excludes.some((pattern) => tails.some((tail) => wildcard(pattern, tail)));
}

// ---- headers ----

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, "0");
}

function putString(block: Uint8Array, offset: number, length: number, value: string | Uint8Array): void {
  const bytes = typeof value === "string" ? utf8(value) : value;
  block.set(bytes.subarray(0, length), offset);
}

function checksum(block: Uint8Array): number {
  let sum = 0;
  for (let at = 0; at < BLOCK; at += 1) sum += at >= 148 && at < 156 ? 32 : (block[at] as number);
  return sum;
}

function header(member: Member, name: string, linkname: string): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const nameBytes = utf8(name);
  if (nameBytes.length <= 100) putString(block, 0, 100, nameBytes);
  else {
    // Split at a slash into prefix (155) and name (100); the caller checked that one exists.
    let split = -1;
    for (let at = nameBytes.length - 1; at > 0; at -= 1) {
      if (nameBytes[at] === 0x2f && at <= 155 && nameBytes.length - at - 1 <= 100 && nameBytes.length - at - 1 > 0) {
        split = at;
        break;
      }
    }
    putString(block, 0, 100, nameBytes.subarray(split + 1));
    putString(block, 345, 155, nameBytes.subarray(0, split));
  }
  putString(block, 100, 8, octal(member.mode & 0o7777, 8));
  putString(block, 108, 8, octal(Math.min(member.uid, 0o7777777), 8));
  putString(block, 116, 8, octal(Math.min(member.gid, 0o7777777), 8));
  putString(block, 124, 12, octal(member.size > 0o77777777777 ? 0 : member.size, 12));
  putString(block, 136, 12, octal(Math.max(0, Math.min(member.mtime, 0o77777777777)), 12));
  block[156] = member.type.charCodeAt(0);
  putString(block, 157, 100, linkname);
  putString(block, 257, 6, "ustar\0");
  putString(block, 263, 2, "00");
  putString(block, 265, 32, member.uname);
  putString(block, 297, 32, member.gname);
  putString(block, 329, 8, octal(member.devmajor, 8));
  putString(block, 337, 8, octal(member.devminor, 8));
  putString(block, 148, 8, `${octal(checksum(block), 7)}\0 `);
  return block;
}

/** Whether `name` fits ustar's name field, directly or split into prefix and name. */
function fitsUstar(name: string): boolean {
  const bytes = utf8(name);
  if (bytes.length <= 100) return true;
  for (let at = bytes.length - 1; at > 0; at -= 1)
    if (bytes[at] === 0x2f && at <= 155 && bytes.length - at - 1 <= 100 && bytes.length - at - 1 > 0) return true;
  return false;
}

/** A pax record: `LEN key=value\n`, where LEN counts itself. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyLength = utf8(body).length;
  let length = bodyLength + 1;
  while (String(length).length + bodyLength !== length) length = String(length).length + bodyLength;
  return `${length}${body}`;
}

function parseNumber(field: Uint8Array): number {
  if (((field[0] as number) & 0x80) !== 0) {
    // GNU base-256: big-endian, the top bit marks it.
    let value = (field[0] as number) & 0x3f;
    if (((field[0] as number) & 0x40) !== 0) value -= 0x40;
    for (let at = 1; at < field.length; at += 1) value = value * 256 + (field[at] as number);
    return value;
  }
  const textValue = text(field).replace(/\0.*$/s, "").trim();
  return textValue === "" ? 0 : parseInt(textValue, 8);
}

function cString(field: Uint8Array): string {
  const end = field.indexOf(0);
  return text(end === -1 ? field : field.subarray(0, end));
}

function parsePax(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space === -1) break;
    const length = Number(text(data.subarray(at, space)));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = text(data.subarray(space + 1, at + length - 1));
    const eq = record.indexOf("=");
    if (eq !== -1) records.set(record.slice(0, eq), record.slice(eq + 1));
    at += length;
  }
  return records;
}

// ---- reading an archive ----

type Pending =
  | { kind: "data"; member: Member; left: number; sink: ((data: Uint8Array) => void) | undefined; end: () => void }
  | { kind: "meta"; type: string; buffer: Uint8Array; filled: number }
  | { kind: "skip"; left: number };

/** A streaming tar reader: `push` bytes as they come; it calls `onMember` for each member. */
class Reader {
  readonly #onMember: (member: Member) => { sink: ((data: Uint8Array) => void) | undefined; end: () => void };
  readonly #block = new Uint8Array(BLOCK);
  #filled = 0;
  #pending: Pending | undefined;
  #longName: string | undefined;
  #longLink: string | undefined;
  #pax = new Map<string, string>();
  readonly #global = new Map<string, string>();
  ended = false;
  sawHeader = false;

  constructor(onMember: (member: Member) => { sink: ((data: Uint8Array) => void) | undefined; end: () => void }) {
    this.#onMember = onMember;
  }

  push(data: Uint8Array): void {
    let at = 0;
    while (at < data.length && !this.ended) {
      const pending = this.#pending;
      if (pending !== undefined && pending.kind === "data" && pending.left > 0) {
        const take = Math.min(pending.left, data.length - at);
        pending.sink?.(data.subarray(at, at + take));
        pending.left -= take;
        at += take;
        if (pending.left === 0) {
          pending.end();
          const padding = (BLOCK - (pending.member.size % BLOCK)) % BLOCK;
          this.#pending = padding > 0 ? { kind: "skip", left: padding } : undefined;
        }
        continue;
      }
      if (pending !== undefined && pending.kind === "skip") {
        const take = Math.min(pending.left, data.length - at);
        pending.left -= take;
        at += take;
        if (pending.left === 0) this.#pending = undefined;
        continue;
      }
      if (pending !== undefined && pending.kind === "meta") {
        const take = Math.min(pending.buffer.length - pending.filled, data.length - at);
        pending.buffer.set(data.subarray(at, at + take), pending.filled);
        pending.filled += take;
        at += take;
        if (pending.filled === pending.buffer.length) {
          this.#pending = undefined;
          this.#meta(pending.type, pending.buffer);
        }
        continue;
      }
      const take = Math.min(BLOCK - this.#filled, data.length - at);
      this.#block.set(data.subarray(at, at + take), this.#filled);
      this.#filled += take;
      at += take;
      if (this.#filled === BLOCK) {
        this.#filled = 0;
        this.#header(this.#block);
      }
    }
  }

  /** At the end of input: a member cut short is an error, as GNU tar reports it. */
  finish(): "ok" | "truncated" | "empty" | "not-tar" {
    if (this.ended) return "ok";
    if (!this.sawHeader && this.#filled > 0) return "not-tar";
    if (this.#pending !== undefined && !(this.#pending.kind === "skip")) return "truncated";
    if (!this.sawHeader) return "empty";
    return "ok";
  }

  #header(block: Uint8Array): void {
    if (block.every((byte) => byte === 0)) {
      // GNU tar stops at the first zero block (and warns only about a lone one); so do we.
      this.ended = true;
      return;
    }
    const stored = parseNumber(block.subarray(148, 156));
    if (stored !== checksum(block)) throw new ArchiveError("This does not look like a tar archive");
    this.sawHeader = true;
    const type = String.fromCharCode(block[156] as number);
    const size = parseNumber(block.subarray(124, 136));
    if (type === "L" || type === "K" || type === "x" || type === "g") {
      const padded = Math.ceil(size / BLOCK) * BLOCK;
      const buffer = new Uint8Array(padded);
      if (padded === 0) this.#meta(type, buffer.subarray(0, 0));
      else this.#pending = { kind: "meta", type: `${type}${size}`, buffer, filled: 0 };
      return;
    }
    const magic = text(block.subarray(257, 263));
    const gnu = magic === "ustar ";
    let name = cString(block.subarray(0, 100));
    if (!gnu && magic.startsWith("ustar")) {
      const prefix = cString(block.subarray(345, 500));
      if (prefix !== "") name = `${prefix}/${name}`;
    }
    const pax = new Map([...this.#global, ...this.#pax]);
    const member: Member = {
      name: this.#longName ?? pax.get("path") ?? name,
      linkname: this.#longLink ?? pax.get("linkpath") ?? cString(block.subarray(157, 257)),
      type: type === "\0" ? "0" : type === "7" ? "0" : type,
      mode: parseNumber(block.subarray(100, 108)) & 0o7777,
      uid: Number(pax.get("uid") ?? parseNumber(block.subarray(108, 116))),
      gid: Number(pax.get("gid") ?? parseNumber(block.subarray(116, 124))),
      size: Number(pax.get("size") ?? size),
      mtime: Math.floor(Number(pax.get("mtime") ?? parseNumber(block.subarray(136, 148)))),
      uname: pax.get("uname") ?? cString(block.subarray(265, 297)),
      gname: pax.get("gname") ?? cString(block.subarray(297, 329)),
      devmajor: parseNumber(block.subarray(329, 337)),
      devminor: parseNumber(block.subarray(337, 345))
    };
    // A v7 directory is a regular entry whose name ends in a slash.
    if (member.type === "0" && member.name.endsWith("/")) member.type = "5";
    this.#longName = undefined;
    this.#longLink = undefined;
    this.#pax = new Map();
    const carries = member.type === "0" || member.type === "S";
    const { sink, end } = this.#onMember(member);
    if (carries && member.size > 0) this.#pending = { kind: "data", member, left: member.size, sink, end };
    else {
      end();
      if (!carries && size > 0 && member.type !== "1" && member.type !== "2" && member.type !== "5")
        this.#pending = { kind: "skip", left: Math.ceil(size / BLOCK) * BLOCK };
    }
  }

  #meta(tagged: string, buffer: Uint8Array): void {
    const type = tagged[0] as string;
    const size = tagged.length > 1 ? Number(tagged.slice(1)) : 0;
    const data = buffer.subarray(0, size);
    if (type === "L") this.#longName = cString(data);
    else if (type === "K") this.#longLink = cString(data);
    else if (type === "x") this.#pax = parsePax(data);
    else for (const [key, value] of parsePax(data)) this.#global.set(key, value);
  }
}

class ArchiveError extends Error {}

// ---- extraction ----

type Delayed = { readonly path: string; readonly mode: number; readonly mtime: number };
type DelayedLink = {
  readonly path: string;
  readonly target: string;
  readonly mtime: number;
  readonly dev: bigint;
  readonly ino: bigint;
};

class Extractor {
  readonly #tar: Tar;
  readonly #sys: Sys;
  readonly #umask: number;
  readonly #dirs: Delayed[] = [];
  readonly #links: DelayedLink[] = [];

  constructor(tar: Tar) {
    this.#tar = tar;
    this.#sys = tar.sys;
    this.#umask = currentUmask(tar.sys);
  }

  #mode(mode: number): number {
    return this.#tar.settings.preserve ? mode & 0o7777 : mode & 0o777 & ~this.#umask;
  }

  #fail(path: string, what: string, error: unknown): void {
    const errno = errnoOf(error);
    if (errno === undefined) throw error;
    this.#tar.error(`${this.#tar.quote(path)}: ${what}: ${errnoText(errno)}`);
  }

  /** Makes the parents of `path` that are missing, as GNU tar does (mode 0777 less the umask). */
  #parents(path: string): void {
    const parts = path.split("/").slice(0, -1);
    let prefix = "";
    for (const part of parts) {
      prefix = prefix === "" ? part : `${prefix}/${part}`;
      if (part === "" || part === ".") continue;
      try {
        this.#sys.mkdirat(AT.AT_FDCWD, prefix, 0o777);
      } catch (error) {
        if (errnoOf(error) !== ERRNO.EEXIST) return;
      }
    }
  }

  /** Clears the way for a new entry at `path`: GNU tar removes what is there unless `-k`. */
  #clear(path: string, isDirEntry: boolean): boolean {
    let existing: Stat;
    try {
      existing = this.#sys.newfstatat(AT.AT_FDCWD, path, AT.AT_SYMLINK_NOFOLLOW);
    } catch {
      return true;
    }
    if (isDirEntry && (existing.st_mode & M.S_IFMT) === M.S_IFDIR) return true;
    if (this.#tar.settings.keepOld) {
      this.#tar.error(`${this.#tar.quote(path)}: Cannot open: File exists`);
      return false;
    }
    if ((existing.st_mode & M.S_IFMT) === M.S_IFDIR) {
      try {
        this.#sys.unlinkat(AT.AT_FDCWD, path, AT.AT_REMOVEDIR);
      } catch (error) {
        this.#fail(path, "Cannot unlink", error);
        return false;
      }
      return true;
    }
    try {
      this.#sys.unlinkat(AT.AT_FDCWD, path, 0);
    } catch (error) {
      this.#fail(path, "Cannot unlink", error);
      return false;
    }
    return true;
  }

  #times(path: string, mtime: number, follow: boolean): void {
    if (this.#tar.settings.touch) return;
    try {
      this.#sys.utimensat(
        AT.AT_FDCWD,
        path,
        [
          { tv_sec: 0, tv_nsec: UTIME_NOW },
          { tv_sec: mtime, tv_nsec: 0 }
        ],
        follow ? 0 : AT.AT_SYMLINK_NOFOLLOW
      );
    } catch (error) {
      this.#fail(path, "Cannot utime", error);
    }
  }

  /** Starts `member` at `path`; returns where its data goes. */
  member(
    member: Member,
    path: string,
    linkTarget: string | undefined
  ): { sink: ((data: Uint8Array) => void) | undefined; end: () => void } {
    const none = { sink: undefined, end: () => undefined };
    const sys = this.#sys;
    switch (member.type) {
      case "5": {
        const dir = path.replace(/\/+$/, "") || ".";
        this.#parents(dir);
        if (!this.#clear(dir, true)) return none;
        try {
          sys.mkdirat(AT.AT_FDCWD, dir, 0o700 | this.#mode(member.mode));
        } catch (error) {
          if (errnoOf(error) !== ERRNO.EEXIST) {
            this.#fail(dir, "Cannot mkdir", error);
            return none;
          }
        }
        this.#dirs.push({ path: dir, mode: this.#mode(member.mode), mtime: member.mtime });
        return none;
      }
      case "2": {
        this.#parents(path);
        if (!this.#clear(path, false)) return none;
        const target = member.linkname;
        // A link that points up or out could carry later members outside: it waits for the end, a placeholder in its place.
        if (!this.#tar.settings.absolute && (target.startsWith("/") || target.split("/").includes(".."))) {
          try {
            const fd = sys.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_CLOEXEC, 0);
            const stat = sys.fstat(fd);
            sys.close(fd);
            this.#links.push({ path, target, mtime: member.mtime, dev: stat.st_dev, ino: stat.st_ino });
          } catch (error) {
            this.#fail(path, "Cannot open", error);
          }
          return none;
        }
        try {
          sys.symlinkat(target, AT.AT_FDCWD, path);
          this.#times(path, member.mtime, false);
        } catch (error) {
          this.#fail(path, "Cannot create symlink to " + `'${this.#tar.quote(target)}'`, error);
        }
        return none;
      }
      case "1": {
        this.#parents(path);
        const target = linkTarget as string;
        if (!this.#clear(path, false)) return none;
        try {
          sys.linkat(AT.AT_FDCWD, target, AT.AT_FDCWD, path, 0);
        } catch (error) {
          this.#fail(path, `Cannot hard link to '${this.#tar.quote(target)}'`, error);
        }
        return none;
      }
      case "3":
      case "4":
      case "6": {
        this.#parents(path);
        if (!this.#clear(path, false)) return none;
        // The kernel has no mknod: devices fail as they do for a user without the capability, and so do FIFOs.
        this.#tar.error(`${this.#tar.quote(path)}: Cannot mknod: ${errnoText(ERRNO.EPERM)}`);
        return none;
      }
      default: {
        if (member.type !== "0")
          this.#tar.say(`${this.#tar.quote(path)}: Unknown file type '${member.type}', extracted as normal file`);
        this.#parents(path);
        if (!this.#clear(path, false)) return none;
        let fd: number;
        try {
          fd = sys.openat(
            AT.AT_FDCWD,
            path,
            O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_NOFOLLOW | O.O_CLOEXEC,
            this.#tar.settings.preserve ? 0o600 : this.#mode(member.mode)
          );
        } catch (error) {
          this.#fail(path, "Cannot open", error);
          return { sink: undefined, end: () => undefined };
        }
        const buffer = new Uint8Array(READ_SIZE);
        let used = 0;
        let broken = false;
        const flush = (): void => {
          if (used === 0 || broken) return;
          try {
            writeAll(sys, fd, buffer.subarray(0, used));
          } catch (error) {
            broken = true;
            this.#fail(path, "Cannot write", error);
          }
          used = 0;
        };
        return {
          sink: (data) => {
            if (data.length >= buffer.length) {
              flush();
              if (!broken) {
                try {
                  writeAll(sys, fd, data);
                } catch (error) {
                  broken = true;
                  this.#fail(path, "Cannot write", error);
                }
              }
              return;
            }
            if (used + data.length > buffer.length) flush();
            buffer.set(data, used);
            used += data.length;
          },
          end: () => {
            flush();
            if (this.#tar.settings.preserve) sys.fchmod(fd, member.mode & 0o7777);
            sys.close(fd);
            this.#times(path, member.mtime, true);
          }
        };
      }
    }
  }

  /** The end of the archive: delayed symlinks replace their placeholders, then directories get their modes and times, deepest first. */
  finish(): void {
    const sys = this.#sys;
    for (const link of this.#links) {
      try {
        const stat = sys.newfstatat(AT.AT_FDCWD, link.path, AT.AT_SYMLINK_NOFOLLOW);
        if (stat.st_dev !== link.dev || stat.st_ino !== link.ino) continue;
        sys.unlinkat(AT.AT_FDCWD, link.path, 0);
        sys.symlinkat(link.target, AT.AT_FDCWD, link.path);
        this.#times(link.path, link.mtime, false);
      } catch (error) {
        this.#fail(link.path, `Cannot create symlink to '${this.#tar.quote(link.target)}'`, error);
      }
    }
    for (const dir of [...this.#dirs].reverse()) {
      try {
        sys.fchmodat(AT.AT_FDCWD, dir.path, dir.mode);
        this.#times(dir.path, dir.mtime, true);
      } catch (error) {
        this.#fail(dir.path, "Cannot change mode", error);
      }
    }
  }
}

// ---- main flows ----

/** Pulls the archive's bytes through any decompression into `push`. */
/** Opens the archive to read, before any `-C` moves the working directory. */
function openArchive(tar: Tar): number {
  const archive = tar.settings.archive ?? tar.context.env["TAPE"] ?? "-";
  if (archive === "-") return 0;
  try {
    return tar.sys.openat(AT.AT_FDCWD, archive, O.O_RDONLY | O.O_CLOEXEC, 0);
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === undefined) throw error;
    return tar.fatal(`${tar.quote(archive)}: Cannot open: ${errnoText(errno)}`);
  }
}

function readArchive(tar: Tar, fd: number, push: (data: Uint8Array) => void, stop: () => boolean): void {
  const { settings, sys } = tar;
  const archive = fd === 0 ? "-" : "file";
  try {
    // A plain archive stops at its end; a compressed one is read to its end, so gzip can check it.
    let honorStop = true;
    const source = new ByteSource(() => {
      if (honorStop && stop()) return undefined;
      const chunk = sys.read(fd, READ_SIZE);
      return chunk.byteLength === 0 ? undefined : chunk;
    });
    const head = source.read(6);
    source.unread(head);
    let compression = settings.compression;
    const detected: Compression =
      head[0] === 0x1f && head[1] === 0x8b
        ? "gzip"
        : head[0] === 0x42 && head[1] === 0x5a && head[2] === 0x68
          ? "bzip2"
          : head[0] === 0xfd && head[1] === 0x37 && head[2] === 0x7a && head[3] === 0x58
            ? "xz"
            : head[0] === 0x28 && head[1] === 0xb5 && head[2] === 0x2f && head[3] === 0xfd
              ? "zstd"
              : undefined;
    if (compression === undefined && detected !== undefined) {
      // GNU tar recognises a compressed archive file by itself; on a pipe it asks for the option.
      if (archive === "-")
        tar.fatal(
          `Archive is compressed. Use ${detected === "gzip" ? "-z" : detected === "bzip2" ? "-j" : detected === "xz" ? "-J" : "--zstd"} option`
        );
      compression = detected;
    }
    if (compression !== undefined && compression !== "gzip") missingProgram(tar, compression);
    if (compression === "gzip") {
      honorStop = false;
      try {
        gunzip(source, push);
      } catch (error) {
        if (!(error instanceof GzipError)) throw error;
        // As GNU tar reports its gzip child failing.
        tar.out.flush();
        writeAll(sys, 2, utf8(`\ngzip: stdin: ${error.message}\n`));
        tar.fatal("Child returned status 1");
      }
    } else for (let chunk = source.chunk(); chunk.length > 0; chunk = source.chunk()) push(chunk);
  } finally {
    if (fd !== 0) sys.close(fd);
  }
}

/** GNU tar with no such compressor installed: on create it runs the program through /bin/sh, on read it execs it. */
function missingProgram(tar: Tar, compression: Compression): never {
  const program =
    compression === "bzip2" ? "bzip2" : compression === "xz" ? "xz" : compression === "zstd" ? "zstd" : "compress";
  tar.out.flush();
  if (tar.settings.operation === "create") {
    writeAll(tar.sys, 2, utf8(`/bin/sh: 1: ${program}: not found\n`));
    return tar.fatal("Child returned status 127");
  }
  writeAll(
    tar.sys,
    2,
    utf8(
      `tar (child): ${program}: Cannot exec: No such file or directory\ntar (child): Error is not recoverable: exiting now\n`
    )
  );
  return tar.fatal("Child returned status 2");
}

function stripComponents(name: string, count: number): string | undefined {
  if (count === 0) return name;
  const parts = name.split("/");
  let skipped = 0;
  let at = 0;
  while (at < parts.length && skipped < count) {
    if (parts[at] !== "") skipped += 1;
    at += 1;
  }
  const rest = parts.slice(at).join("/");
  return rest === "" ? undefined : rest;
}

function listOrExtract(tar: Tar): void {
  const { settings, sys } = tar;
  const extract = settings.operation === "extract";
  const archiveFd = openArchive(tar);
  const wanted = settings.names.map(({ name }) => ({ name: name.replace(/\/+$/, ""), found: false }));
  if (extract && settings.directory !== undefined && !settings.toStdout) {
    try {
      sys.chdir(settings.directory);
    } catch (error) {
      const errno = errnoOf(error);
      if (errno === undefined) throw error;
      tar.fatal(`${tar.quote(settings.directory)}: Cannot open: ${errnoText(errno)}`);
    }
  }
  const extractor = extract && !settings.toStdout ? new Extractor(tar) : undefined;
  const widths = { ugs: 19 };
  const none = { sink: undefined, end: () => undefined };
  const reader = new Reader((member) => {
    const original = member.name;
    const safe = tar.safeName(original, "member names");
    const matchName = safe.replace(/\/+$/, "");
    if (wanted.length > 0) {
      const hit = wanted.find(
        (entry) => matchName === entry.name || matchName.startsWith(`${entry.name}/`) || entry.name === ""
      );
      if (hit === undefined) return none;
      for (const entry of wanted)
        if (matchName === entry.name || matchName.startsWith(`${entry.name}/`)) entry.found = true;
    }
    if (excluded(settings, safe)) return none;
    if (!extract) {
      if (settings.verbose > 0) tar.out.text(tar.longLine(member, original, widths));
      else tar.out.text(`${tar.quote(original)}\n`);
      return none;
    }
    if (!settings.absolute && original.split("/").includes("..")) {
      tar.error(`${tar.quote(original)}: Member name contains '..'`);
      return none;
    }
    const stripped = stripComponents(safe, settings.strip);
    if (stripped === undefined) return none;
    let linkTarget: string | undefined;
    if (member.type === "1") {
      const target = stripComponents(tar.safeName(member.linkname, "hard link targets"), settings.strip);
      if (target === undefined) return none;
      linkTarget = target;
    }
    if (settings.verbose > 1) tar.out.text(tar.longLine(member, stripped, widths));
    else if (settings.verbose > 0) tar.out.text(`${tar.quote(stripped)}\n`);
    if (settings.toStdout) {
      if (member.type !== "0") return none;
      return { sink: (data: Uint8Array) => tar.out.bytes(data), end: () => undefined };
    }
    return (extractor as Extractor).member(member, stripped === "" ? "." : stripped, linkTarget);
  });
  try {
    readArchive(
      tar,
      archiveFd,
      (data) => reader.push(data),
      () => reader.ended
    );
  } catch (error) {
    if (!(error instanceof ArchiveError)) throw error;
    tar.say(error.message);
    tar.say("Exiting with failure status due to previous errors");
    throw new Fatal();
  }
  const state = reader.finish();
  if (state === "not-tar") {
    tar.say("This does not look like a tar archive");
    tar.say("Exiting with failure status due to previous errors");
    throw new Fatal();
  }
  if (state === "truncated") {
    tar.error("Unexpected EOF in archive");
    extractor?.finish();
    tar.abort();
  }
  extractor?.finish();
  for (const entry of wanted) if (!entry.found) tar.error(`${tar.quote(entry.name)}: Not found in archive`);
}

// ---- create ----

class Writer {
  readonly #sink: (data: Uint8Array) => void;
  readonly #gzip: GzipWriter | undefined;
  #written = 0;
  #buffer = new Uint8Array(RECORD);
  #used = 0;

  constructor(sink: (data: Uint8Array) => void, gzip: boolean) {
    this.#sink = sink;
    this.#gzip = gzip ? new GzipWriter({ level: 6 }, sink) : undefined;
  }

  write(data: Uint8Array): void {
    this.#written += data.length;
    let at = 0;
    while (at < data.length) {
      const take = Math.min(RECORD - this.#used, data.length - at);
      this.#buffer.set(data.subarray(at, at + take), this.#used);
      this.#used += take;
      at += take;
      if (this.#used === RECORD) this.#flush();
    }
  }

  #flush(): void {
    const record = this.#buffer.subarray(0, this.#used);
    if (this.#gzip !== undefined) this.#gzip.push(record.slice());
    else this.#sink(record.slice());
    this.#used = 0;
  }

  /** Two zero blocks, then zeros to the end of the record, as GNU tar's blocking factor 20 writes. */
  end(): void {
    this.write(new Uint8Array(2 * BLOCK));
    const rest = (RECORD - (this.#written % RECORD)) % RECORD;
    this.write(new Uint8Array(rest));
    if (this.#used > 0) this.#flush();
    this.#gzip?.end();
  }
}

function create(tar: Tar): void {
  const { settings, sys } = tar;
  if (settings.names.length === 0) {
    tar.say("Cowardly refusing to create an empty archive");
    throw new UsageMessage();
  }
  const archive = settings.archive ?? tar.context.env["TAPE"] ?? "-";
  let compression = settings.compression;
  if (compression === undefined && settings.autoCompress && /\.(tgz|taz|gz)$/.test(archive)) compression = "gzip";
  if (compression !== undefined && compression !== "gzip") missingProgram(tar, compression);
  let fd = 1;
  let archiveStat: Stat | undefined;
  if (archive !== "-") {
    try {
      fd = sys.openat(AT.AT_FDCWD, archive, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o666);
      archiveStat = sys.fstat(fd);
    } catch (error) {
      const errno = errnoOf(error);
      if (errno === undefined) throw error;
      tar.fatal(`${tar.quote(archive)}: Cannot open: ${errnoText(errno)}`);
    }
  }
  tar.out.flush();
  const writer = new Writer((data) => writeAll(sys, fd, data), compression === "gzip");
  const links = new Map<string, string>();
  const home = sys.openat(AT.AT_FDCWD, ".", O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  const widths = { ugs: 19 };
  let at: string | undefined;
  const goTo = (dir: string | undefined): void => {
    if (dir === at) return;
    sys.fchdir(home);
    if (dir !== undefined) {
      try {
        sys.chdir(dir);
      } catch (error) {
        const errno = errnoOf(error);
        if (errno === undefined) throw error;
        tar.fatal(`${tar.quote(dir)}: Cannot open: ${errnoText(errno)}`);
      }
    }
    at = dir;
  };

  const add = (path: string, top: boolean): void => {
    if (excluded(settings, path)) return;
    let stat: Stat;
    try {
      stat = sys.newfstatat(AT.AT_FDCWD, path, settings.dereference ? 0 : AT.AT_SYMLINK_NOFOLLOW);
    } catch (error) {
      const errno = errnoOf(error);
      if (errno === undefined) throw error;
      tar.error(`${tar.quote(path)}: Cannot stat: ${errnoText(errno)}`);
      return;
    }
    if (archiveStat !== undefined && stat.st_dev === archiveStat.st_dev && stat.st_ino === archiveStat.st_ino) {
      tar.say(`${tar.quote(path)}: file is the archive; not dumped`);
      return;
    }
    let name = tar.safeName(path, "member names");
    const kind = fileType(stat.st_mode);
    if (kind === "socket") {
      tar.say(`${tar.quote(path)}: socket ignored`);
      return;
    }
    const member: Member = {
      name,
      linkname: "",
      type:
        kind === "dir"
          ? "5"
          : kind === "symlink"
            ? "2"
            : kind === "char"
              ? "3"
              : kind === "block"
                ? "4"
                : kind === "fifo"
                  ? "6"
                  : "0",
      mode: stat.st_mode & 0o7777,
      uid: stat.st_uid,
      gid: stat.st_gid,
      size: kind === "file" ? stat.st_size : 0,
      mtime: stat.st_mtime,
      uname: tar.names.user(stat.st_uid) ?? "",
      gname: tar.names.group(stat.st_gid) ?? "",
      devmajor: kind === "char" || kind === "block" ? Number(stat.st_rdev >> 8n) & 0xfff : 0,
      devminor: kind === "char" || kind === "block" ? Number(stat.st_rdev & 0xffn) : 0
    };
    if (kind === "dir" && !name.endsWith("/")) name += "/";
    member.name = name;
    if (kind === "symlink") member.linkname = text(sys.readlinkat(AT.AT_FDCWD, path, 4096));
    if (kind !== "dir" && stat.st_nlink > 1) {
      const key = `${stat.st_dev}:${stat.st_ino}`;
      const first = links.get(key);
      if (first !== undefined) {
        member.type = "1";
        member.linkname = first;
        member.size = 0;
      } else links.set(key, name);
    }
    let fileFd: number | undefined;
    if (member.type === "0") {
      try {
        fileFd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC | O.O_NOFOLLOW, 0);
      } catch (error) {
        const errno = errnoOf(error);
        if (errno === undefined) throw error;
        tar.error(`${tar.quote(path)}: Cannot open: ${errnoText(errno)}`);
        return;
      }
    }
    // pax records for what ustar cannot hold.
    const records: string[] = [];
    if (!fitsUstar(name)) records.push(paxRecord("path", name));
    if (utf8(member.linkname).length > 100) records.push(paxRecord("linkpath", member.linkname));
    if (member.size > 0o77777777777) records.push(paxRecord("size", String(member.size)));
    if (member.uid > 0o7777777) records.push(paxRecord("uid", String(member.uid)));
    if (member.gid > 0o7777777) records.push(paxRecord("gid", String(member.gid)));
    if (member.mtime < 0 || member.mtime > 0o77777777777) records.push(paxRecord("mtime", String(member.mtime)));
    if (records.length > 0) {
      const body = utf8(records.join(""));
      const trimmed = name.replace(/\/+$/, "");
      const slash = trimmed.lastIndexOf("/");
      const paxName = `${slash === -1 ? "." : trimmed.slice(0, slash)}/PaxHeaders/${trimmed.slice(slash + 1)}`.slice(
        0,
        100
      );
      const paxMember: Member = { ...member, type: "x", size: body.length, mode: 0o644 };
      writer.write(header(paxMember, utf8(paxName).length > 100 ? paxName.slice(0, 100) : paxName, ""));
      const padded = new Uint8Array(Math.ceil(body.length / BLOCK) * BLOCK);
      padded.set(body);
      writer.write(padded);
    }
    const shortName = fitsUstar(name) ? name : name.slice(-100).replace(/^[^/]*\//, "");
    writer.write(
      header(
        member,
        fitsUstar(name) ? name : shortName,
        utf8(member.linkname).length > 100 ? member.linkname.slice(0, 100) : member.linkname
      )
    );
    if (settings.verbose > 1) tar.verboseOut(tar.longLine(member, name, widths));
    else if (settings.verbose > 0) tar.verboseOut(`${tar.quote(name)}\n`);
    if (fileFd !== undefined) {
      let left = member.size;
      try {
        while (left > 0) {
          const chunk = sys.read(fileFd, Math.min(READ_SIZE, left));
          if (chunk.byteLength === 0) break;
          writer.write(chunk);
          left -= chunk.byteLength;
        }
      } finally {
        sys.close(fileFd);
      }
      if (left > 0) {
        tar.error(`${tar.quote(path)}: File shrank by ${left} bytes; padding with zeros`);
        writer.write(new Uint8Array(left));
      }
      const padding = (BLOCK - (member.size % BLOCK)) % BLOCK;
      if (padding > 0) writer.write(new Uint8Array(padding));
    }
    if (kind === "dir" && (settings.recursion || top)) {
      if (!settings.recursion) return;
      let entries: string[];
      try {
        const dirFd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
        entries = [];
        try {
          for (let batch = sys.getdents64(dirFd, 32_768); batch.length > 0; batch = sys.getdents64(dirFd, 32_768)) {
            for (const entry of batch) if (entry.d_name !== "." && entry.d_name !== "..") entries.push(entry.d_name);
          }
        } finally {
          sys.close(dirFd);
        }
      } catch (error) {
        const errno = errnoOf(error);
        if (errno === undefined) throw error;
        tar.error(`${tar.quote(path)}: Cannot open: ${errnoText(errno)}`);
        return;
      }
      if (settings.sort === "name") entries.sort(byBytes);
      for (const entry of entries) add(path.endsWith("/") ? `${path}${entry}` : `${path}/${entry}`, false);
    }
  };

  try {
    for (const { dir, name } of settings.names) {
      goTo(dir);
      add(name, true);
    }
  } finally {
    goTo(undefined);
    sys.close(home);
  }
  writer.end();
  if (fd !== 1) sys.close(fd);
}

class UsageMessage extends Error {}

const HELP = `Usage: tar [OPTION...] [FILE]...
GNU 'tar' saves many files together into a single tape or disk archive, and can
restore individual files from the archive.

Examples:
  tar -cf archive.tar foo bar  # Create archive.tar from files foo and bar.
  tar -tvf archive.tar         # List all files in archive.tar verbosely.
  tar -xf archive.tar          # Extract all files from archive.tar.

 Main operation mode:
  -c, --create               create a new archive
  -t, --list                 list the contents of an archive
  -x, --extract, --get       extract files from an archive

 Options:
  -C, --directory=DIR        change to directory DIR
  -f, --file=ARCHIVE         use archive file or device ARCHIVE
  -k, --keep-old-files       don't replace existing files when extracting
  -m, --touch                don't extract file modified time
  -O, --to-stdout            extract files to standard output
  -p, --preserve-permissions extract information about file permissions
  -P, --absolute-names       don't strip leading '/'s from file names
  -v, --verbose              verbosely list files processed
  -z, --gzip                 filter the archive through gzip
      --exclude=PATTERN      exclude files, given as a PATTERN
      --numeric-owner        always use numbers for user/group names
      --sort=ORDER           directory sorting order: none, name
      --strip-components=NUMBER   strip NUMBER leading components from file
                             names on extraction
      --help                 give this help list
      --version              print program version
`;

const tarProgram: Program = (context) => {
  const usageTail = "Try 'tar --help' or 'tar --usage' for more information.\n";
  let settings: Settings;
  try {
    settings = parse(context.argv.slice(1));
  } catch (error) {
    if (error instanceof UsageExit) {
      writeAll(context.sys, 1, utf8(error.which === "help" ? HELP : "tar (GNU tar) 1.34\n"));
      return 0;
    }
    if (!(error instanceof Usage)) throw error;
    writeAll(context.sys, 2, utf8(`tar: ${error.message}\n${usageTail}`));
    return 2;
  }
  const tar = new Tar(context, settings);
  try {
    if (settings.operation === undefined) {
      tar.say("You must specify one of the '-Acdtrux', '--delete' or '--test-label' options");
      throw new UsageMessage();
    }
    if (settings.operation === "create") create(tar);
    else listOrExtract(tar);
    tar.out.flush();
  } catch (error) {
    tar.out.flush();
    if (error instanceof UsageMessage) {
      writeAll(context.sys, 2, utf8(usageTail));
      return 2;
    }
    if (error instanceof Fatal) return 2;
    if (error instanceof UtilExit) return error.status;
    throw error;
  }
  if (tar.failed) {
    tar.say("Exiting with failure status due to previous errors");
    return 2;
  }
  return 0;
};

/** Byte order of the UTF-8 names, as `--sort=name` uses strcmp. */
function byBytes(a: string, b: string): number {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  for (let at = 0; at < Math.min(x.length, y.length); at += 1)
    if (x[at] !== y[at]) return (x[at] as number) - (y[at] as number);
  return x.length - y.length;
}

export default tarProgram;
