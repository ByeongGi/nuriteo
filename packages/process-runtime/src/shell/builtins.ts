/**
 * The shell's builtins (XCU 2.14 special builtins and the regular ones dash has), worded as dash
 * words them. `printf` and `test` use the engines `/usr/bin/printf` and `/usr/bin/test` share.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { waitStatus } from "../../../protocol/src/sys/index.ts";
import { evaluateArith, ArithError } from "./arith.ts";
import {
  BreakSignal,
  ContinueSignal,
  ExitSignal,
  Interrupt,
  OPTION_LETTERS,
  OPTION_NAMES,
  ReturnSignal,
  ShellFatal,
  errnoText,
  isName
} from "./shell.ts";
import type { Builtin, BuiltinTable, OptionName, Shell } from "./shell.ts";
import { signalName, signalNames, signalNumber } from "./signals.ts";

const { at: AT, seek: SEEK, rlimit: RLIMIT } = SYSCALL_FLAGS;
const decoder = new TextDecoder();
const encoder = new TextEncoder();
/** Loaded on the first `printf`, then reused. */
let printfEngine: Promise<typeof import("../coreutils/lib/printf.ts")> | undefined;
const KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "case",
  "esac",
  "while",
  "until",
  "for",
  "{",
  "}",
  "!",
  "in"
]);

/** dash's quoting for `set`, `export -p`, `alias`: always single quotes. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function usageError(message: string): never {
  throw new ShellFatal(message);
}

const colon: Builtin = () => 0;

const dot: Builtin = async (shell, args) => {
  const [file] = args;
  if (file === undefined) usageError(".: not enough arguments");
  const path = file.includes("/") ? file : searchReadable(shell, file);
  if (path === undefined) usageError(`.: cannot open ${file}: No such file`);
  let source: string;
  try {
    source = decoder.decode(shell.sys.nuriteo_readfile(AT.AT_FDCWD, path, 0, 1 << 26).buf.slice());
  } catch (error) {
    if (!(error instanceof SyscallError)) throw error;
    return usageError(
      `.: cannot open ${file}: ${error.errno === ERRNO.ENOENT ? "No such file" : errnoText(error.errno)}`
    );
  }
  const positional = shell.state.positional;
  if (args.length > 1 && shell.bash) shell.state.positional = args.slice(1);
  shell.dotDepth += 1;
  try {
    return await shell.runSource(source, 1);
  } catch (signal) {
    if (signal instanceof ReturnSignal) return signal.status;
    throw signal;
  } finally {
    shell.dotDepth -= 1;
    if (args.length > 1 && shell.bash) shell.state.positional = positional;
  }
};

function searchReadable(shell: Shell, file: string): string | undefined {
  for (const dir of (shell.getVar("PATH") ?? "").split(":")) {
    const candidate = `${dir === "" ? "." : dir}/${file}`;
    try {
      if ((shell.sys.newfstatat(AT.AT_FDCWD, candidate, 0).st_mode & 0o170000) === 0o100000) return candidate;
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
  }
  return shell.bash ? file : undefined;
}

function loopCount(shell: Shell, name: string, args: readonly string[]): number {
  const text = args[0] ?? "1";
  const count = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(count > 0)) usageError(`${name}: Illegal number: ${text}`);
  return Math.min(count, shell.loopDepth);
}

const breakBuiltin: Builtin = (shell, args) => {
  const levels = loopCount(shell, "break", args);
  if (levels === 0) return 0;
  throw new BreakSignal(levels);
};

const continueBuiltin: Builtin = (shell, args) => {
  const levels = loopCount(shell, "continue", args);
  if (levels === 0) return 0;
  throw new ContinueSignal(levels);
};

const evalBuiltin: Builtin = async (shell, args) => {
  if (args.length === 0) return 0;
  return shell.runSource(args.join(" "));
};

function exitCode(shell: Shell, name: string, text: string | undefined): number {
  if (text === undefined) return shell.status;
  if (!/^\d+$/.test(text)) usageError(`${name}: Illegal number: ${text}`);
  return Number(text) & 0xff;
}

const exitBuiltin: Builtin = (shell, args) => {
  throw new ExitSignal(exitCode(shell, "exit", args[0]));
};

const returnBuiltin: Builtin = (shell, args) => {
  const status = exitCode(shell, "return", args[0]);
  if (shell.funcDepth === 0 && shell.dotDepth === 0) throw new ExitSignal(status);
  throw new ReturnSignal(status);
};

function declare(shell: Shell, name: "export" | "readonly", args: readonly string[]): number {
  const flag = name === "export" ? "exported" : "readonly";
  if (args.length === 0 || (args.length === 1 && args[0] === "-p")) {
    const lines = [...shell.state.vars]
      .filter(([, variable]) => variable[flag])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, variable]) =>
        variable.value === undefined ? `${name} ${key}\n` : `${name} ${key}=${shellQuote(variable.value)}\n`
      );
    shell.write(1, lines.join(""));
    return 0;
  }
  for (const arg of args) {
    if (arg === "-p" || arg === "--") continue;
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg : arg.slice(0, eq);
    if (!isName(key)) usageError(`${name}: ${key}: bad variable name`);
    if (eq !== -1) shell.setVar(key, arg.slice(eq + 1), name === "export" ? { export: true } : { readonly: true });
    else {
      const variable = shell.state.vars.get(key);
      if (variable === undefined)
        shell.state.vars.set(key, { value: undefined, exported: name === "export", readonly: name === "readonly" });
      else if (name === "export") variable.exported = true;
      else (variable as { readonly: boolean }).readonly = true;
    }
  }
  return 0;
}

function printOptions(shell: Shell, reusable: boolean): void {
  const lines = OPTION_NAMES.map((name) =>
    reusable
      ? `set ${shell.options[name] ? "-o" : "+o"} ${name}\n`
      : shell.bash
        ? `${name.padEnd(15)}\t${shell.options[name] ? "on" : "off"}\n`
        : `${name.padEnd(16)}${shell.options[name] ? "on" : "off"}\n`
  );
  shell.write(1, reusable || shell.bash ? lines.join("") : `Current option settings\n${lines.join("")}`);
}

/** Applies `-e`, `+o name` and friends; returns the index of the first non-option argument. */
export function applyOptions(shell: Shell, args: readonly string[], allowedLetters = "abCefhmnuvx"): number {
  let at = 0;
  for (; at < args.length; at += 1) {
    const arg = args[at] as string;
    if (arg === "--") return at + 1;
    if (arg === "-") return at + 1;
    if (!/^[-+]/.test(arg) || arg.length < 2) break;
    const on = arg.startsWith("-");
    for (const letter of arg.slice(1)) {
      if (letter === "o") {
        const name = args[at + 1];
        if (name === undefined) {
          printOptions(shell, !on);
          return args.length;
        }
        if (!(OPTION_NAMES as readonly string[]).includes(name)) usageError(`set: Illegal option -o ${name}`);
        shell.options[name as OptionName] = on;
        at += 1;
        continue;
      }
      const name = OPTION_LETTERS[letter];
      if (name === undefined || !allowedLetters.includes(letter))
        usageError(`set: Illegal option ${on ? "-" : "+"}${letter}`);
      shell.options[name as OptionName] = on;
    }
  }
  return at;
}

const setBuiltin: Builtin = (shell, args) => {
  if (args.length === 0) {
    const lines = [...shell.state.vars]
      .filter(([, variable]) => variable.value !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, variable]) => `${key}=${shellQuote(variable.value ?? "")}\n`);
    shell.write(1, lines.join(""));
    return 0;
  }
  const rest = applyOptions(shell, args);
  if (rest < args.length || args.includes("--") || args[0] === "-") shell.state.positional = args.slice(rest);
  return 0;
};

const shift: Builtin = (shell, args) => {
  const text = args[0] ?? "1";
  if (!/^\d+$/.test(text)) usageError(`shift: Illegal number: ${text}`);
  const count = Number(text);
  if (count > shell.state.positional.length) usageError("shift: can't shift that many");
  shell.state.positional = shell.state.positional.slice(count);
  return 0;
};

const times: Builtin = (shell) => {
  const cpu = shell.sys.clock_gettime(SYSCALL_FLAGS.clock.CLOCK_PROCESS_CPUTIME_ID);
  const seconds = cpu.tv_sec + cpu.tv_nsec / 1e9;
  const format = (value: number): string => `${Math.floor(value / 60)}m${(value % 60).toFixed(6)}s`;
  shell.write(1, `${format(seconds)} 0m0.000000s\n0m0.000000s 0m0.000000s\n`);
  return 0;
};

const trap: Builtin = (shell, args) => {
  if (args.length === 0) {
    // bash names signals with their SIG prefix: `trap -- 'echo T' SIGINT`.
    const lines = [...shell.state.traps].map(
      ([name, action]) => `trap -- ${shellQuote(action)} ${shell.bash && name !== "EXIT" ? `SIG${name}` : name}\n`
    );
    shell.write(1, lines.join(""));
    return 0;
  }
  if (args[0] === "-l") {
    shell.write(
      1,
      signalNames()
        .map(([number, name]) => `${number}) SIG${name}\n`)
        .join("")
    );
    return 0;
  }
  let rest = args[0] === "--" ? args.slice(1) : args;
  let action: string | undefined = rest[0];
  if (action === "-" || (action !== undefined && /^\d+$/.test(action))) {
    if (action === "-") rest = rest.slice(1);
    action = undefined;
  } else rest = rest.slice(1);
  let status = 0;
  for (const name of rest) {
    const number = signalNumber(name);
    if (number === undefined || number === 9 || number === 19) {
      shell.error(`trap: ${name}: bad trap`);
      status = 1;
      continue;
    }
    shell.setTrap(number === 0 ? "EXIT" : (signalName(number) as string), action);
  }
  return status;
};

const unset: Builtin = (shell, args) => {
  let functions = false;
  for (const arg of args) {
    if (arg === "-f") {
      functions = true;
      continue;
    }
    if (arg === "-v") continue;
    if (functions) shell.state.functions.delete(arg);
    else shell.unsetVar(arg);
  }
  return 0;
};

const exec: Builtin = () => 0;

// ---- regular builtins ----

const alias: Builtin = (shell, args) => {
  if (args.length === 0) {
    shell.write(
      1,
      [...shell.state.aliases]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, value]) => `${name}=${shellQuote(value)}\n`)
        .join("")
    );
    return 0;
  }
  let status = 0;
  for (const arg of args) {
    const eq = arg.indexOf("=");
    if (eq > 0) shell.state.aliases.set(arg.slice(0, eq), arg.slice(eq + 1));
    else {
      const value = shell.state.aliases.get(arg);
      if (value === undefined) {
        shell.error(`alias: ${arg} not found`);
        status = 1;
      } else shell.write(1, `${arg}=${shellQuote(value)}\n`);
    }
  }
  return status;
};

const unalias: Builtin = (shell, args) => {
  if (args[0] === "-a") {
    shell.state.aliases.clear();
    return 0;
  }
  let status = 0;
  for (const name of args) {
    if (!shell.state.aliases.delete(name)) {
      shell.error(`unalias: ${name} not found`);
      status = 1;
    }
  }
  return status;
};

/** Lexical `.` and `..` resolution of a logical path, as `cd -L` does it. */
function canonical(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

const cd: Builtin = (shell, args) => {
  let physical = false;
  let rest = args;
  while (rest[0] === "-L" || rest[0] === "-P") {
    physical = rest[0] === "-P";
    rest = rest.slice(1);
  }
  if (rest[0] === "--") rest = rest.slice(1);
  let target = rest[0];
  let print = false;
  if (target === undefined) {
    target = shell.getVar("HOME");
    if (target === undefined || target === "") usageError("cd: HOME not set");
  } else if (target === "-") {
    target = shell.getVar("OLDPWD");
    if (target === undefined) usageError("cd: OLDPWD not set");
    print = true;
  }
  const candidates: string[] = [];
  const cdpath = shell.getVar("CDPATH");
  if (!target.startsWith("/") && !/^\.\.?(\/|$)/.test(target) && cdpath !== undefined) {
    for (const dir of cdpath.split(":")) {
      candidates.push(dir === "" ? target : `${dir.replace(/\/$/, "")}/${target}`);
      if (dir !== "") print = true;
    }
  } else candidates.push(target);
  const pwd = shell.getVar("PWD");
  for (const candidate of candidates) {
    const logical =
      !physical && pwd !== undefined && pwd.startsWith("/")
        ? canonical(candidate.startsWith("/") ? candidate : `${pwd}/${candidate}`)
        : candidate;
    try {
      shell.beforeProcessChange("cwd");
      shell.sys.chdir(logical);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      continue;
    }
    const now = physical || pwd === undefined ? shell.sys.getcwd(4096) : logical;
    if (pwd !== undefined) shell.setVar("OLDPWD", pwd);
    shell.setVar("PWD", now);
    if (print && candidate !== target) shell.write(1, `${now}\n`);
    else if (args[0] === "-") shell.write(1, `${now}\n`);
    return 0;
  }
  shell.error(`cd: can't cd to ${target}`);
  return 2;
};

/** dash's echo: `-n` only, escapes always interpreted. bash's: `-n -e -E`, escapes only with `-e`. */
const echo: Builtin = (shell, args) => {
  let rest = args;
  let newline = true;
  let escapes = !shell.bash;
  if (shell.bash) {
    while (rest[0] !== undefined && /^-[neE]+$/.test(rest[0])) {
      for (const letter of rest[0].slice(1)) {
        if (letter === "n") newline = false;
        else escapes = letter === "e";
      }
      rest = rest.slice(1);
    }
  } else if (rest[0] === "-n") {
    newline = false;
    rest = rest.slice(1);
  }
  const text = rest.join(" ");
  // Text is written as UTF-8; an octal escape names one byte, whatever its value.
  const bytes: number[] = [];
  const literal = (part: string): void => {
    bytes.push(...encoder.encode(part));
  };
  if (!escapes) literal(text);
  else {
    const pattern = /\\(0[0-7]{0,3}|[abcefnrtv\\])/g;
    let from = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      literal(text.slice(from, match.index));
      from = match.index + match[0].length;
      const code = match[1] as string;
      if (code === "c") {
        newline = false;
        from = text.length;
        break;
      }
      if (code.startsWith("0")) bytes.push(parseInt(code.slice(1) || "0", 8) & 0xff);
      else
        literal(
          (
            { a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\" } as Record<
              string,
              string
            >
          )[code] ?? code
        );
    }
    literal(text.slice(from));
  }
  if (newline) bytes.push(10);
  shell.write(1, Uint8Array.from(bytes));
  return 0;
};

const getopts: Builtin = (shell, args) => {
  const [spec, name, ...given] = args;
  if (spec === undefined || name === undefined) usageError("getopts: usage: getopts optstring var [arg]");
  const params = given.length > 0 ? given : shell.state.positional;
  const silent = spec.startsWith(":");
  let index = Number(shell.getVar("OPTIND") ?? "1");
  if (!Number.isInteger(index) || index < 1) index = 1;
  if (shell.optindSeen !== index) shell.optPosition = 1;
  const finish = (value: string, status: number): number => {
    shell.setVar(name, value);
    shell.setVar("OPTIND", String(index));
    shell.optindSeen = index;
    return status;
  };
  const arg = params[index - 1];
  if (arg === undefined || !arg.startsWith("-") || arg === "-") {
    shell.unsetVar("OPTARG");
    return finish("?", 1);
  }
  if (arg === "--") {
    index += 1;
    shell.unsetVar("OPTARG");
    return finish("?", 1);
  }
  const letter = arg[shell.optPosition] as string;
  shell.optPosition += 1;
  const advance = (): void => {
    if (shell.optPosition >= arg.length) {
      index += 1;
      shell.optPosition = 1;
    }
  };
  const at = spec.indexOf(letter);
  if (at === -1 || letter === ":") {
    advance();
    if (silent) {
      shell.setVar("OPTARG", letter);
      return finish("?", 0);
    }
    shell.unsetVar("OPTARG");
    shell.writeErr(`Illegal option -${letter}\n`);
    return finish("?", 0);
  }
  if (spec[at + 1] === ":") {
    let value: string | undefined;
    if (shell.optPosition < arg.length) {
      value = arg.slice(shell.optPosition);
      index += 1;
    } else {
      value = params[index];
      index += 2;
    }
    shell.optPosition = 1;
    if (value === undefined) {
      if (silent) {
        shell.setVar("OPTARG", letter);
        return finish(":", 0);
      }
      shell.unsetVar("OPTARG");
      shell.writeErr(`No arg for -${letter} option\n`);
      return finish("?", 0);
    }
    shell.setVar("OPTARG", value);
    return finish(letter, 0);
  }
  advance();
  shell.unsetVar("OPTARG");
  return finish(letter, 0);
};

const hash: Builtin = (shell, args) => {
  if (args.length === 0) {
    shell.write(1, [...shell.remembered().values()].map((path) => `${path}\n`).join(""));
    return 0;
  }
  if (args[0] === "-r") {
    shell.forget();
    return 0;
  }
  let status = 0;
  for (const name of args) {
    if (shell.resolve(name) === undefined) {
      shell.error(`hash: ${name}: not found`);
      status = 1;
    }
  }
  return status;
};

const kill: Builtin = (shell, args) => {
  let signal: number = SYSCALL_FLAGS.signal.SIGTERM;
  let rest = [...args];
  const first = rest[0];
  if (first === "-l" || first === "-L") {
    const code = rest[1];
    if (code !== undefined) {
      const number = Number(code) > 128 ? Number(code) - 128 : Number(code);
      shell.write(1, `${signalName(number) ?? code}\n`);
      return 0;
    }
    shell.write(
      1,
      `0\n${signalNames()
        .map(([, name]) => name)
        .join("\n")}\n`
    );
    return 0;
  }
  if (first === "-s" || first === "-n") {
    const value = signalNumber(rest[1] ?? "");
    if (value === undefined) usageError(`kill: invalid signal number or name: ${rest[1] ?? ""}`);
    signal = value;
    rest = rest.slice(2);
  } else if (first !== undefined && /^-./.test(first) && first !== "--") {
    const value = signalNumber(first.slice(1));
    if (value === undefined) usageError(`kill: invalid signal number or name: ${first.slice(1)}`);
    signal = value;
    rest = rest.slice(1);
  }
  if (rest[0] === "--") rest = rest.slice(1);
  if (rest.length === 0)
    usageError("kill: usage: kill [-s sigspec | -signum | -sigspec] [pid | job]... or\nkill -l [exitstatus]");
  let status = 0;
  for (const target of rest) {
    const pid = target.startsWith("%") ? shell.jobPid(target) : /^-?\d+$/.test(target) ? Number(target) : undefined;
    if (pid === undefined) {
      shell.error(`kill: Illegal number: ${target}`);
      status = 1;
      continue;
    }
    try {
      shell.sys.kill(pid, signal);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      shell.error(`kill: ${errnoName(error.errno)}`);
      status = 1;
    }
  }
  return status;
};

function errnoName(errno: number): string {
  return errno === ERRNO.ESRCH
    ? "No such process"
    : errno === ERRNO.EPERM
      ? "Operation not permitted"
      : errnoText(errno);
}

const local: Builtin = (shell, args) => {
  const frame = shell.state.locals.at(-1);
  if (frame === undefined) usageError("local: not in a function");
  for (const arg of args) {
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name === "-") continue;
    if (!isName(name)) usageError(`local: ${name}: bad variable name`);
    if (!frame.has(name)) {
      const old = shell.state.vars.get(name);
      frame.set(name, old === undefined ? undefined : { ...old });
    }
    if (eq !== -1) shell.setVar(name, arg.slice(eq + 1));
    else if (!shell.state.vars.has(name))
      shell.state.vars.set(name, { value: undefined, exported: false, readonly: false });
  }
  return 0;
};

const printf: Builtin = async (shell, args) => {
  const { printfTo } = await (printfEngine ??= import("../coreutils/lib/printf.ts"));
  let rest = args;
  if (rest[0] === "--") rest = rest.slice(1);
  else if (rest[0] !== undefined && /^-./.test(rest[0])) {
    shell.error(`printf: Illegal option ${rest[0].slice(0, 2)}`);
    return 2;
  }
  const [format, ...values] = rest;
  if (format === undefined) {
    shell.error("printf: usage: printf format [arg ...]");
    return 2;
  }
  return printfTo(
    format,
    values,
    "dash",
    (bytes) =>
      shell.write(
        1,
        Uint8Array.from(bytes, (char) => char.charCodeAt(0))
      ),
    (message) => shell.error(`printf: ${message}`)
  );
};

const pwd: Builtin = (shell, args) => {
  const physical = args.includes("-P");
  const logical = shell.getVar("PWD");
  if (!physical && logical !== undefined && logical.startsWith("/")) {
    try {
      const a = shell.sys.newfstatat(AT.AT_FDCWD, logical, 0);
      const b = shell.sys.newfstatat(AT.AT_FDCWD, ".", 0);
      if (a.st_ino === b.st_ino && a.st_dev === b.st_dev) {
        shell.write(1, `${logical}\n`);
        return 0;
      }
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
  }
  shell.write(1, `${shell.sys.getcwd(4096)}\n`);
  return 0;
};

/** One line from fd 0 without reading past it: byte by byte unless the input can seek back. */
function readLine(shell: Shell, raw: boolean): { line: string; eof: boolean } {
  const bytes: number[] = [];
  let seekable = true;
  try {
    shell.sys.lseek(0, 0, SEEK.SEEK_CUR);
  } catch {
    seekable = false;
  }
  let eof = false;
  let done = false;
  while (!done) {
    let chunk: Uint8Array;
    try {
      chunk = shell.sys.read(0, seekable ? 4096 : 1);
    } catch (error) {
      if (error instanceof SyscallError && error.errno === ERRNO.EINTR) {
        if (shell.interrupted) throw new Interrupt();
        if (shell.hasPendingTraps) return { line: "", eof: true };
        continue;
      }
      throw error;
    }
    if (chunk.byteLength === 0) {
      eof = true;
      break;
    }
    for (let at = 0; at < chunk.byteLength; at += 1) {
      const byte = chunk[at] as number;
      if (byte === 10) {
        if (!raw && bytes.at(-1) === 92) {
          bytes.pop();
          continue;
        }
        done = true;
        if (seekable && at + 1 < chunk.byteLength) shell.sys.lseek(0, at + 1 - chunk.byteLength, SEEK.SEEK_CUR);
        break;
      }
      bytes.push(byte);
    }
  }
  return { line: decoder.decode(Uint8Array.from(bytes)), eof };
}

const read: Builtin = (shell, args) => {
  let raw = false;
  let rest = [...args];
  while (rest[0] !== undefined && rest[0].startsWith("-") && rest[0] !== "-") {
    const option = rest.shift() as string;
    if (option === "--") break;
    if (option === "-r") raw = true;
    else if (option === "-p") {
      const prompt = rest.shift() ?? "";
      if (isTerminal(shell, 0)) shell.writeErr(prompt);
    } else usageError(`read: Illegal option ${option}`);
  }
  if (rest.length === 0) usageError("read: arg count");
  const { line, eof } = readLine(shell, raw);
  const ifs = shell.getVar("IFS") ?? " \t\n";
  const whitespace = [...ifs].filter((char) => " \t\n".includes(char));
  const isWs = (char: string): boolean => whitespace.includes(char);
  // Split into fields, honouring backslash escapes unless -r; the last variable takes the rest.
  const chars: { char: string; escaped: boolean }[] = [];
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at] as string;
    if (!raw && char === "\\" && at + 1 < line.length) {
      chars.push({ char: line[at + 1] as string, escaped: true });
      at += 1;
    } else if (!raw && char === "\\") continue;
    else chars.push({ char, escaped: false });
  }
  let at = 0;
  const skipWs = (): void => {
    while (at < chars.length && !chars[at]?.escaped && isWs(chars[at]?.char ?? "")) at += 1;
  };
  skipWs();
  for (const [index, name] of rest.entries()) {
    if (!isName(name)) usageError(`read: ${name}: bad variable name`);
    if (index === rest.length - 1) {
      let end = chars.length;
      while (end > at && !chars[end - 1]?.escaped && isWs(chars[end - 1]?.char ?? "")) end -= 1;
      shell.setVar(
        name,
        chars
          .slice(at, end)
          .map((entry) => entry.char)
          .join("")
      );
      break;
    }
    let value = "";
    while (at < chars.length && (chars[at]?.escaped || !ifs.includes(chars[at]?.char ?? "")))
      value += chars[at++]?.char;
    shell.setVar(name, value);
    skipWs();
    if (
      at < chars.length &&
      !chars[at]?.escaped &&
      ifs.includes(chars[at]?.char ?? "") &&
      !isWs(chars[at]?.char ?? "")
    ) {
      at += 1;
      skipWs();
    }
  }
  return eof ? 1 : 0;
};

function isTerminal(shell: Shell, fd: number): boolean {
  try {
    shell.sys.ioctl(fd, "TCGETS");
    return true;
  } catch (error) {
    if (error instanceof SyscallError) return false;
    throw error;
  }
}

const testBuiltin: Builtin = (shell, args) => shell.runTest(args);

const bracket: Builtin = (shell, args) => {
  if (args.at(-1) !== "]") {
    shell.error("[: missing ]");
    return 2;
  }
  return shell.runTest(args.slice(0, -1));
};

function describeCommand(shell: Shell, name: string, verbose: boolean): string | undefined {
  if (shell.state.aliases.has(name))
    return verbose
      ? `${name} is an alias for ${shell.state.aliases.get(name) ?? ""}`
      : `alias ${name}=${shellQuote(shell.state.aliases.get(name) ?? "")}`;
  if (KEYWORDS.has(name)) return verbose ? `${name} is a shell keyword` : name;
  if (shell.state.functions.has(name)) return verbose ? `${name} is a shell function` : name;
  if (shell.builtins.special.has(name)) return verbose ? `${name} is a special shell builtin` : name;
  if (shell.builtins.regular.has(name)) return verbose ? `${name} is a shell builtin` : name;
  const path = shell.resolve(name);
  if (path === undefined) return undefined;
  return verbose ? `${name} is ${path}` : path;
}

const type: Builtin = (shell, args) => {
  let status = 0;
  for (const name of args) {
    const text = describeCommand(shell, name, true);
    if (text === undefined) {
      shell.write(1, `${name}: not found\n`);
      status = 127;
    } else shell.write(1, `${text}\n`);
  }
  return status;
};

const command: Builtin = async (shell, args) => {
  let rest = [...args];
  let mode: "run" | "v" | "V" = "run";
  let defaultPath = false;
  while (rest[0] !== undefined && /^-[pvV]+$/.test(rest[0])) {
    for (const letter of (rest.shift() as string).slice(1)) {
      if (letter === "p") defaultPath = true;
      else mode = letter === "v" ? "v" : "V";
    }
  }
  if (rest[0] === "--") rest = rest.slice(1);
  const [name] = rest;
  if (name === undefined) return 0;
  if (mode !== "run") {
    const text = describeCommand(shell, name, mode === "V");
    if (text === undefined) {
      if (mode === "V") shell.error(`command: ${name}: not found`);
      return 127;
    }
    shell.write(1, `${text}\n`);
    return 0;
  }
  const builtin = shell.builtins.special.get(name) ?? shell.builtins.regular.get(name);
  if (builtin !== undefined) return builtin(shell, rest.slice(1));
  return shell.external(rest, defaultPath ? new Map([["PATH", "/usr/bin:/bin"]]) : new Map());
};

function formatMask(mask: number, symbolic: boolean): string {
  if (!symbolic) return mask.toString(8).padStart(4, "0");
  const who = (shift: number): string => {
    const bits = ~mask >> shift;
    return `${bits & 4 ? "r" : ""}${bits & 2 ? "w" : ""}${bits & 1 ? "x" : ""}`;
  };
  return `u=${who(6)},g=${who(3)},o=${who(0)}`;
}

const umask: Builtin = (shell, args) => {
  const symbolic = args[0] === "-S";
  const rest = symbolic ? args.slice(1) : args;
  const current = shell.sys.umask(0);
  shell.sys.umask(current);
  const [spec] = rest;
  if (spec === undefined) {
    shell.write(1, `${formatMask(current, symbolic)}\n`);
    return 0;
  }
  let mask: number;
  if (/^[0-7]+$/.test(spec)) mask = parseInt(spec, 8) & 0o777;
  else {
    let perms = ~current & 0o777;
    for (const clause of spec.split(",")) {
      const match = /^([ugoa]*)([-+=])([rwx]*)$/.exec(clause);
      if (match === null) usageError(`umask: Illegal mode: ${spec}`);
      const [, whoText = "", op, what = ""] = match;
      const who =
        whoText === "" || whoText.includes("a")
          ? 0o777
          : (whoText.includes("u") ? 0o700 : 0) |
            (whoText.includes("g") ? 0o070 : 0) |
            (whoText.includes("o") ? 0o007 : 0);
      const bits = ((what.includes("r") ? 4 : 0) | (what.includes("w") ? 2 : 0) | (what.includes("x") ? 1 : 0)) * 0o111;
      if (op === "+") perms |= bits & who;
      else if (op === "-") perms &= ~(bits & who);
      else perms = (perms & ~who) | (bits & who);
    }
    mask = ~perms & 0o777;
  }
  shell.beforeProcessChange("umask");
  shell.sys.umask(mask);
  return 0;
};

const ulimit: Builtin = (shell, args) => {
  const resources: Record<string, readonly [number, string, number]> = {
    f: [RLIMIT.RLIMIT_FSIZE, "file size (blocks)", 512],
    n: [RLIMIT.RLIMIT_NOFILE, "open files", 1],
    s: [RLIMIT.RLIMIT_STACK, "stack size (kb)", 1024],
    c: [RLIMIT.RLIMIT_CORE, "core file size (blocks)", 512],
    d: [RLIMIT.RLIMIT_DATA, "data seg size (kb)", 1024],
    v: [RLIMIT.RLIMIT_AS, "virtual memory (kb)", 1024],
    u: [RLIMIT.RLIMIT_NPROC, "max user processes", 1],
    t: [RLIMIT.RLIMIT_CPU, "cpu time (seconds)", 1]
  };
  let hard = false;
  let which = "f";
  let all = false;
  const rest: string[] = [];
  for (const arg of args) {
    if (/^-[HSa-z]+$/.test(arg)) {
      for (const letter of arg.slice(1)) {
        if (letter === "H") hard = true;
        else if (letter === "S") hard = false;
        else if (letter === "a") all = true;
        else if (letter in resources) which = letter;
        else usageError(`ulimit: Illegal option -${letter}`);
      }
    } else rest.push(arg);
  }
  const show = (letter: string): string => {
    const [resource, , unit] = resources[letter] as readonly [number, string, number];
    const limit = shell.sys.getrlimit(resource);
    const value = hard ? limit.rlim_max : limit.rlim_cur;
    return value >= 0x7fffffffffffffffn || value === 0xffffffffffffffffn ? "unlimited" : String(value / BigInt(unit));
  };
  if (all) {
    shell.write(
      1,
      Object.entries(resources)
        .map(([letter, [, label]]) => `-${letter}: ${label.padEnd(26)}${show(letter)}\n`)
        .join("")
    );
    return 0;
  }
  const [value] = rest;
  if (value === undefined) {
    shell.write(1, `${show(which)}\n`);
    return 0;
  }
  const [resource, , unit] = resources[which] as readonly [number, string, number];
  const current = shell.sys.getrlimit(resource);
  const amount = value === "unlimited" ? 0xffffffffffffffffn : BigInt(value) * BigInt(unit);
  try {
    shell.sys.prlimit64(
      0,
      resource,
      hard ? { rlim_cur: current.rlim_cur, rlim_max: amount } : { rlim_cur: amount, rlim_max: current.rlim_max }
    );
  } catch (error) {
    if (!(error instanceof SyscallError)) throw error;
    shell.error(`ulimit: error setting limit (${errnoText(error.errno)})`);
    return 2;
  }
  return 0;
};

const wait: Builtin = (shell, args) => {
  const targets =
    args.length === 0
      ? [...shell.children]
      : args.map((arg) => (arg.startsWith("%") ? shell.jobPid(arg) : Number(arg)));
  let status = 0;
  for (const pid of targets) {
    if (pid === undefined || !Number.isInteger(pid)) {
      status = 127;
      continue;
    }
    for (;;) {
      try {
        const { wstatus } = shell.sys.wait4(pid, 0);
        shell.children.delete(pid);
        if (wstatus === null) {
          status = 127;
          break;
        }
        const decoded = waitStatus(wstatus);
        status = decoded.kind === "exited" ? decoded.code : decoded.kind === "signaled" ? 128 + decoded.signal : 0;
        break;
      } catch (error) {
        if (!(error instanceof SyscallError)) throw error;
        if (error.errno === ERRNO.EINTR) {
          if (shell.interrupted) throw new Interrupt();
          // A trapped signal ends `wait` with 128 plus its number; the trap runs next.
          const trapped = shell.pendingTrap;
          if (trapped !== undefined) return 128 + trapped;
          continue;
        }
        shell.children.delete(pid);
        status = 127;
        break;
      }
    }
  }
  if (args.length === 0) return 0;
  return status;
};

const letBuiltin: Builtin = (shell, args) => {
  let result = 0n;
  for (const expr of args) {
    try {
      result = evaluateArith(
        expr,
        { get: (name) => shell.parameter(name), set: (name, value) => shell.setVar(name, value) },
        true
      );
    } catch (error) {
      if (error instanceof ArithError) usageError(`let: ${error.message}`);
      throw error;
    }
  }
  return result === 0n ? 1 : 0;
};

const jobsBuiltin: Builtin = (shell, args) => shell.jobCommand("jobs", args);
const fg: Builtin = (shell, args) => shell.jobCommand("fg", args);
const bg: Builtin = (shell, args) => shell.jobCommand("bg", args);

/** `history [-c] [n]`: the interactive shell's history, numbered as bash prints it. */
const historyBuiltin: Builtin = (shell, args) => {
  const [first] = args;
  if (first === "-c") {
    shell.history?.clear();
    return 0;
  }
  const entries = shell.history?.entries ?? [];
  let from = 0;
  if (first !== undefined) {
    if (!/^\d+$/.test(first)) {
      shell.error(`history: ${first}: numeric argument required`);
      return 2;
    }
    from = Math.max(0, entries.length - Number(first));
  }
  shell.write(
    1,
    entries
      .slice(from)
      .map((entry, index) => `${String(from + index + 1).padStart(5)}  ${entry}\n`)
      .join("")
  );
  return 0;
};

const SPECIAL: ReadonlyMap<string, Builtin> = new Map([
  [":", colon],
  [".", dot],
  ["break", breakBuiltin],
  ["continue", continueBuiltin],
  ["eval", evalBuiltin],
  ["exec", exec],
  ["exit", exitBuiltin],
  ["export", (shell: Shell, args: readonly string[]) => declare(shell, "export", args)],
  ["readonly", (shell: Shell, args: readonly string[]) => declare(shell, "readonly", args)],
  ["return", returnBuiltin],
  ["set", setBuiltin],
  ["shift", shift],
  ["times", times],
  ["trap", trap],
  ["unset", unset]
]);

const REGULAR: ReadonlyMap<string, Builtin> = new Map([
  ["alias", alias],
  ["bg", bg],
  ["cd", cd],
  ["command", command],
  ["echo", echo],
  ["false", () => 1],
  ["fg", fg],
  ["getopts", getopts],
  ["hash", hash],
  ["history", historyBuiltin],
  ["jobs", jobsBuiltin],
  ["kill", kill],
  ["local", local],
  ["printf", printf],
  ["pwd", pwd],
  ["read", read],
  ["test", testBuiltin],
  ["[", bracket],
  ["true", () => 0],
  ["type", type],
  ["ulimit", ulimit],
  ["umask", umask],
  ["unalias", unalias],
  ["wait", wait]
]);

const BASH_REGULAR: ReadonlyMap<string, Builtin> = new Map([...REGULAR, ["source", dot], ["let", letBuiltin]]);

export function builtinTable(bash: boolean): BuiltinTable {
  return { special: SPECIAL, regular: bash ? BASH_REGULAR : REGULAR };
}
