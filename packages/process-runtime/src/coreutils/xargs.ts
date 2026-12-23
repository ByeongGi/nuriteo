import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { bin, binBytes, binText, utf8Bin } from "./lib/bytes.ts";
import { errnoText, quotef, strerror } from "./lib/errors.ts";
import { closeInput, openInput, readAll, writeAll } from "./lib/io.ts";
import { outcomeOf, spawnCommand } from "./lib/spawn.ts";
import type { Outcome } from "./lib/spawn.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const O = SYSCALL_FLAGS.open;

/** GNU's default -s: the room it leaves for one command line. */
const DEFAULT_SIZE = 131_072;

/** One input item, and whether a line ended after it (for -L). */
type Item = { readonly text: string; readonly endsLine: boolean };

/** Why reading the items stopped early. */
class InputError extends Error {}

const BLANK = /[ \t\n]/;

/**
 * Items in xargs' default notation: blank-separated, with '...', "..." and backslash quoting; a
 * line whose last char is blank continues on the next for -L. With `lineItems` (-I), blanks inside
 * a line are kept and only leading ones dropped.
 */
function* defaultItems(data: string, eof: string | undefined, lineItems: boolean): Generator<Item> {
  let at = 0;
  while (at < data.length) {
    let text = "";
    let quoted = false;
    let started = false;
    while (at < data.length && (data[at] === " " || data[at] === "\t" || (data[at] === "\n" && !lineItems))) at += 1;
    for (; at < data.length; at += 1) {
      const char = data[at] as string;
      if (char === "\n") break;
      if (!lineItems && BLANK.test(char)) break;
      if (char === "'" || char === '"') {
        const close = data.indexOf(char, at + 1);
        const newline = data.indexOf("\n", at + 1);
        if (close === -1 || (newline !== -1 && newline < close))
          throw new InputError(
            `unmatched ${char === "'" ? "single" : "double"} quote; by default quotes are special to xargs unless you use the -0 option`
          );
        text += data.slice(at + 1, close);
        at = close;
        quoted = true;
        started = true;
        continue;
      }
      if (char === "\\" && at + 1 < data.length) {
        at += 1;
        text += data[at];
        started = true;
        continue;
      }
      text += char;
      started = true;
    }
    if (!started) {
      if (data[at] === "\n") at += 1;
      continue;
    }
    if (!quoted && eof !== undefined && eof !== "" && text === eof) return;
    let endsLine = data[at] === "\n" || at >= data.length;
    if (!lineItems && data[at] !== "\n") {
      let look = at;
      while (look < data.length && (data[look] === " " || data[look] === "\t")) look += 1;
      endsLine = look >= data.length || (data[look] === "\n" && look === at);
    }
    if (data[at] === "\n") at += 1;
    yield { text, endsLine };
  }
}

function* delimitedItems(data: string, delimiter: string): Generator<Item> {
  const parts = data.split(delimiter);
  if (parts.at(-1) === "") parts.pop();
  for (const text of parts) yield { text, endsLine: true };
}

/** The `-d` argument: one byte, or a C escape for one. */
function delimiterOf(run: Run, text: string): string {
  const bytes = utf8Bin(text);
  if (bytes.length === 1) return bytes;
  const escapes: Readonly<Record<string, string>> = {
    "\\n": "\n",
    "\\t": "\t",
    "\\0": "\0",
    "\\\\": "\\",
    "\\a": "\x07",
    "\\b": "\b",
    "\\f": "\f",
    "\\r": "\r",
    "\\v": "\v"
  };
  const known = escapes[bytes];
  if (known !== undefined) return known;
  const octal = /^\\([0-7]{1,3})$/.exec(bytes);
  if (octal !== null) return String.fromCharCode(parseInt(octal[1] as string, 8));
  const hex = /^\\x([0-9a-fA-F]{1,2})$/.exec(bytes);
  if (hex !== null) return String.fromCharCode(parseInt(hex[1] as string, 16));
  return run.usage(
    `invalid input delimiter specification ${text}: the delimiter must be either a single character or an escape sequence starting with \\.`
  );
}

function positive(run: Run, option: string, value: string | undefined, minimum: number): number {
  const number = Number(value);
  if (value === undefined || !/^\d+$/.test(value))
    return run.usage(`invalid number "${value ?? ""}" for -${option} option`);
  if (number < minimum) return run.usage(`value ${value} for -${option} option should be >= ${minimum}`);
  return number;
}

export default utility({
  name: "xargs",
  usage: "[OPTION]... COMMAND [INITIAL-ARGS]...",
  summary:
    "Run COMMAND with arguments INITIAL-ARGS and more arguments read from input. The default COMMAND is echo. Items are blank-separated with ' \" and \\ quoting unless -0 or -d is given. Exit 123 if a command failed, 124 if one exited 255, 125 if one was killed, 126 if it could not run, 127 if not found.",
  stopAtOperand: true,
  options: [
    {
      key: "0",
      short: "0",
      long: "null",
      help: "items are separated by a null, not whitespace; disables quote and backslash processing"
    },
    {
      key: "a",
      short: "a",
      long: "arg-file",
      arg: "required",
      value: "FILE",
      help: "read arguments from FILE, not standard input"
    },
    {
      key: "d",
      short: "d",
      long: "delimiter",
      arg: "required",
      value: "CHARACTER",
      help: "items are separated by CHARACTER, not whitespace"
    },
    {
      key: "E",
      short: "E",
      arg: "required",
      value: "END",
      help: "set logical EOF string; if END occurs as a line of input, the rest is ignored"
    },
    {
      key: "e",
      short: "e",
      long: "eof",
      arg: "optional",
      value: "END",
      help: "equivalent to -E END if END is specified; otherwise there is no end-of-file string"
    },
    { key: "I", short: "I", arg: "required", value: "R", help: "same as --replace=R" },
    {
      key: "i",
      short: "i",
      long: "replace",
      arg: "optional",
      value: "R",
      help: "replace R in INITIAL-ARGS with names read from standard input, split at newlines; if R is unspecified, assume {}"
    },
    {
      key: "L",
      short: "L",
      long: "max-lines",
      arg: "required",
      value: "MAX-LINES",
      help: "use at most MAX-LINES non-blank input lines per command line"
    },
    {
      key: "l",
      short: "l",
      arg: "optional",
      value: "MAX-LINES",
      help: "similar to -L but defaults to at most one non-blank input line"
    },
    {
      key: "n",
      short: "n",
      long: "max-args",
      arg: "required",
      value: "MAX-ARGS",
      help: "use at most MAX-ARGS arguments per command line"
    },
    {
      key: "P",
      short: "P",
      long: "max-procs",
      arg: "required",
      value: "MAX-PROCS",
      help: "run at most MAX-PROCS processes at a time"
    },
    { key: "r", short: "r", long: "no-run-if-empty", help: "if there are no arguments, then do not run COMMAND" },
    {
      key: "s",
      short: "s",
      long: "max-chars",
      arg: "required",
      value: "MAX-CHARS",
      help: "limit length of command line to MAX-CHARS"
    },
    { key: "t", short: "t", long: "verbose", help: "print commands before executing them" },
    { key: "x", short: "x", long: "exit", help: "exit if the size (see -s) is exceeded" }
  ],
  main(run) {
    const { options, sys } = run;
    const command = run.operands.length === 0 ? ["echo"] : [...run.operands];
    const replaceKey = options.last("I", "i");
    const replace =
      replaceKey === "I" ? options.value("I") : replaceKey === "i" ? (options.value("i") ?? "{}") : undefined;
    const linesKey = options.last("L", "l");
    const maxLines =
      replace !== undefined
        ? 1
        : linesKey === "L"
          ? positive(run, "L", options.value("L"), 1)
          : linesKey === "l"
            ? positive(run, "l", options.value("l") ?? "1", 1)
            : undefined;
    const maxArgs = options.has("n") && replace === undefined ? positive(run, "n", options.value("n"), 1) : undefined;
    const size = options.has("s") ? positive(run, "s", options.value("s"), 1) : DEFAULT_SIZE;
    const procs = options.has("P") ? positive(run, "P", options.value("P"), 0) : 1;
    const eofKey = options.last("E", "e");
    const eof = eofKey === "E" ? options.value("E") : eofKey === "e" ? options.value("e") : undefined;
    const delimiterKey = options.last("0", "d");
    const delimiter =
      delimiterKey === "0" ? "\0" : delimiterKey === "d" ? delimiterOf(run, options.value("d") ?? "") : undefined;

    const argFile = options.value("a");
    let data: string;
    try {
      const fd = argFile === undefined ? 0 : openInput(sys, argFile);
      data = bin(readAll(sys, fd));
      closeInput(sys, fd);
    } catch (error) {
      return run.fail(`${argFile ?? "-"}: ${strerror(error)}`);
    }
    const items =
      delimiter !== undefined ? delimitedItems(data, delimiter) : defaultItems(data, eof, replace !== undefined);

    const base = command.map(utf8Bin);
    const baseSize = base.reduce((total, arg) => total + arg.length + 1, 0);
    const childStdin =
      argFile === undefined ? [{ kind: "open" as const, fd: 0, path: "/dev/null", flags: O.O_RDONLY, mode: 0 }] : [];
    let status = 0;
    const running = new Set<number>();
    const name = command[0] as string;

    /** Records how one command ended; ends xargs for 255, a signal, or a command that could not run. */
    const settle = (outcome: Outcome) => {
      if (outcome.kind === "failed")
        return run.fail(`${name}: ${errnoText(outcome.errno)}`, outcome.errno === ERRNO.ENOENT ? 127 : 126);
      if (outcome.kind === "signaled") return run.fail(`${name}: terminated by signal ${outcome.signal}`, 125);
      if (outcome.code === 255) return run.fail(`${name}: exited with status 255; aborting`, 124);
      if (outcome.code !== 0) status = 123;
    };
    const reap = () => {
      const { pid, wstatus } = sys.wait4(-1, 0);
      running.delete(pid);
      settle(outcomeOf(wstatus));
    };
    const execute = (argv: readonly string[]) => {
      if (options.has("t")) {
        run.out.flush();
        writeAll(sys, 2, binBytes(`${argv.map((arg) => quotef(arg)).join(" ")}\n`));
      }
      while (procs !== 0 && running.size >= procs) reap();
      const pid = spawnCommand(run, argv.map(binText), childStdin);
      if (typeof pid !== "number") return settle(pid);
      running.add(pid);
      if (procs === 1) reap();
    };

    let group: string[] = [];
    let groupSize = baseSize;
    let lines = 0;
    let ranAny = false;
    const flush = () => {
      if (group.length === 0 && (ranAny || options.has("r"))) return;
      execute([...base, ...group]);
      ranAny = true;
      group = [];
      groupSize = baseSize;
      lines = 0;
    };
    try {
      for (const item of items) {
        if (replace !== undefined) {
          const text = item.text;
          const argv = base.map((arg) => arg.replaceAll(utf8Bin(replace), text));
          execute(argv);
          ranAny = true;
          continue;
        }
        const length = item.text.length + 1;
        if (baseSize + length > size) {
          if (group.length > 0) flush();
          while (running.size > 0) reap();
          return run.fail("cannot fit single argument within argument list size limit");
        }
        if (groupSize + length > size) {
          if (options.has("x") && (maxArgs !== undefined || maxLines !== undefined))
            return run.fail("argument line too long");
          flush();
        }
        group.push(item.text);
        groupSize += length;
        if (item.endsLine) lines += 1;
        if ((maxArgs !== undefined && group.length >= maxArgs) || (maxLines !== undefined && lines >= maxLines)) {
          if (options.has("x") && groupSize > size) return run.fail("argument line too long");
          flush();
        }
      }
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      if (group.length > 0) flush();
      while (running.size > 0) reap();
      return run.fail(error.message);
    }
    if (replace === undefined) {
      if (group.length > 0 || (!ranAny && !options.has("r"))) {
        if (baseSize > size) return run.fail("cannot fit single argument within argument list size limit");
        flush();
      }
    }
    while (running.size > 0) reap();
    return status;
  }
});
