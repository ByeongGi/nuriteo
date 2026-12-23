import { ERRNO } from "../../../protocol/src/syscall-abi.ts";
import type { Program } from "../runner.ts";
import { binText, utf8Bin } from "./lib/bytes.ts";
import { MD5, SHA1, SHA256, hex } from "./lib/digest.ts";
import type { Algorithm } from "./lib/digest.ts";
import { errnoOf, strerror } from "./lib/errors.ts";
import { chunks, closeInput, lines, openInput } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

/** One parsed line of a `--check` list: the expected digest and the file it names. */
type Entry = { readonly digest: string; readonly file: string };

function digestOf(run: Run, algorithm: Algorithm, fd: number): string {
  const state = algorithm.create();
  for (const chunk of chunks(run.sys, fd)) state.update(chunk);
  return hex(state.finish());
}

/** The digest of an operand, or undefined after reporting why it could not be read. */
function digestFile(run: Run, algorithm: Algorithm, file: string): string | undefined {
  let fd: number;
  try {
    fd = openInput(run.sys, file);
  } catch (error) {
    run.fileError(file, error);
    return undefined;
  }
  try {
    return digestOf(run, algorithm, fd);
  } catch (error) {
    run.fileError(file, error);
    return undefined;
  } finally {
    closeInput(run.sys, fd);
  }
}

/** GNU's escaping of a name holding a backslash or newline: the line then starts with `\`. */
function escapeName(name: string): { readonly name: string; readonly escaped: boolean } {
  if (!name.includes("\\") && !name.includes("\n")) return { name, escaped: false };
  return { name: name.replaceAll("\\", "\\\\").replaceAll("\n", "\\n"), escaped: true };
}

function unescapeName(name: string): string | undefined {
  let out = "";
  for (let at = 0; at < name.length; at += 1) {
    const char = name[at] as string;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = name[(at += 1)];
    if (next === "\\") out += "\\";
    else if (next === "n") out += "\n";
    else return undefined;
  }
  return out;
}

/** A `--check` line in either the GNU (`HASH  NAME`, `HASH *NAME`) or the `--tag` form. */
function parseLine(algorithm: Algorithm, line: string): Entry | undefined {
  const escaped = line.startsWith("\\");
  const body = escaped ? line.slice(1) : line;
  const hexLength = algorithm.size * 2;
  const tag = `${algorithm.tag} (`;
  let digest: string;
  let file: string;
  if (body.startsWith(tag)) {
    const close = body.lastIndexOf(") = ");
    if (close < tag.length) return undefined;
    file = body.slice(tag.length, close);
    digest = body.slice(close + 4);
  } else {
    digest = body.slice(0, hexLength);
    const separator = body.slice(hexLength, hexLength + 2);
    if (separator !== "  " && separator !== " *") return undefined;
    file = body.slice(hexLength + 2);
  }
  if (digest.length !== hexLength || !/^[0-9a-fA-F]+$/.test(digest) || file === "") return undefined;
  const name = escaped ? unescapeName(file) : file;
  return name === undefined ? undefined : { digest: digest.toLowerCase(), file: name };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Verifies one list; true when every line it checked passed. */
function checkList(run: Run, algorithm: Algorithm, list: string): boolean {
  const { options } = run;
  const status = options.has("status");
  const quiet = options.has("quiet");
  const label = list === "-" ? "standard input" : list;
  /** A diagnostic that leaves the exit status to the verdict this function returns. */
  const warn = (message: string) => run.error(message, run.status);
  let fd: number;
  try {
    fd = openInput(run.sys, list);
  } catch (error) {
    run.fileError(list, error);
    return false;
  }
  let improper = 0;
  let unreadable = 0;
  let mismatched = 0;
  let proper = 0;
  let verified = 0;
  let number = 0;
  try {
    for (const raw of lines(run.sys, fd)) {
      number += 1;
      const line = raw.replace(/\r?\n$/, "");
      const entry = parseLine(algorithm, line);
      if (entry === undefined) {
        improper += 1;
        if (options.has("warn"))
          warn(`${binText(label)}: ${number}: improperly formatted ${algorithm.tag} checksum line`);
        continue;
      }
      proper += 1;
      const shown = entry.file.includes("\n") ? escapeName(entry.file) : { name: entry.file, escaped: false };
      const name = `${shown.escaped ? "\\" : ""}${shown.name}`;
      const path = binText(entry.file);
      let actual: string | undefined;
      let fileFd: number | undefined;
      try {
        fileFd = openInput(run.sys, path);
        actual = digestOf(run, algorithm, fileFd);
      } catch (error) {
        if (options.has("ignore-missing") && errnoOf(error) === ERRNO.ENOENT) continue;
        unreadable += 1;
        warn(`${path}: ${strerror(error)}`);
        if (!status) run.out.bin(`${name}: FAILED open or read\n`);
        continue;
      } finally {
        if (fileFd !== undefined) closeInput(run.sys, fileFd);
      }
      verified += 1;
      if (actual === entry.digest) {
        if (!status && !quiet) run.out.bin(`${name}: OK\n`);
      } else {
        mismatched += 1;
        if (!status) run.out.bin(`${name}: FAILED\n`);
      }
    }
  } catch (error) {
    run.fileError(list, error);
    return false;
  } finally {
    closeInput(run.sys, fd);
  }
  if (proper === 0) {
    run.error(`${label}: no properly formatted checksum lines found`);
    return false;
  }
  if (!status) {
    if (improper > 0) warn(`WARNING: ${plural(improper, "line is", "lines are")} improperly formatted`);
    if (unreadable > 0) warn(`WARNING: ${plural(unreadable, "listed file", "listed files")} could not be read`);
    if (mismatched > 0) warn(`WARNING: ${plural(mismatched, "computed checksum", "computed checksums")} did NOT match`);
  }
  if (options.has("ignore-missing") && verified === 0) {
    run.error(`${label}: no file was verified`);
    return false;
  }
  return mismatched === 0 && unreadable === 0 && !(options.has("strict") && improper > 0);
}

const CHECK_ONLY = ["ignore-missing", "quiet", "status", "strict", "warn"] as const;

function sumUtility(name: string, algorithm: Algorithm, bits: string): Program {
  return utility({
    name,
    usage: "[OPTION]... [FILE]...",
    summary: `Print or check ${algorithm.tag} (${bits}-bit) checksums. With no FILE, or when FILE is -, read standard input. Binary and text mode read the same bytes.`,
    options: [
      { key: "b", short: "b", long: "binary", help: "read in binary mode (marks the line with '*')" },
      { key: "c", short: "c", long: "check", help: "read checksums from the FILEs and check them" },
      { key: "tag", long: "tag", help: "create a BSD-style checksum" },
      { key: "t", short: "t", long: "text", help: "read in text mode (default)" },
      {
        key: "z",
        short: "z",
        long: "zero",
        help: "end each output line with NUL, not newline, and disable file name escaping"
      },
      {
        key: "ignore-missing",
        long: "ignore-missing",
        help: "don't fail or report status for missing files (with -c)"
      },
      { key: "quiet", long: "quiet", help: "don't print OK for each successfully verified file (with -c)" },
      { key: "status", long: "status", help: "don't output anything, status code shows success (with -c)" },
      { key: "strict", long: "strict", help: "exit non-zero for improperly formatted checksum lines (with -c)" },
      { key: "warn", short: "w", long: "warn", help: "warn about improperly formatted checksum lines (with -c)" }
    ],
    main(run) {
      const { options } = run;
      const files = run.operands.length === 0 ? ["-"] : run.operands;
      if (options.has("c")) {
        if (options.has("tag")) run.usage("the --tag option is meaningless when verifying checksums");
        if (options.has("b") || options.has("t"))
          run.usage("the --binary and --text options are meaningless when verifying checksums");
        let ok = true;
        for (const list of files) ok = checkList(run, algorithm, list) && ok;
        return ok ? 0 : 1;
      }
      for (const option of CHECK_ONLY) {
        if (options.has(option)) run.usage(`the --${option} option is meaningful only when verifying checksums`);
      }
      if (options.has("tag") && options.last("t", "b") === "t") run.usage("--tag does not support --text mode");
      const zero = options.has("z");
      const end = zero ? "\0" : "\n";
      const marker = options.last("b", "t") === "b" ? "*" : " ";
      for (const file of files) {
        const digest = digestFile(run, algorithm, file);
        if (digest === undefined) continue;
        const shown = zero ? { name: utf8Bin(file), escaped: false } : escapeName(utf8Bin(file));
        const prefix = shown.escaped ? "\\" : "";
        run.out.bin(
          options.has("tag")
            ? `${prefix}${algorithm.tag} (${shown.name}) = ${digest}${end}`
            : `${prefix}${digest} ${marker}${shown.name}${end}`
        );
      }
      return 0;
    }
  });
}

export const md5sum = sumUtility("md5sum", MD5, "128");
export const sha1sum = sumUtility("sha1sum", SHA1, "160");
export const sha256sum = sumUtility("sha256sum", SHA256, "256");
