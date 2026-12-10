/**
 * `sh -c command [argv0 [args...]]` and `sh file [args...]`: the subset of POSIX sh that npm
 * lifecycle scripts and `child_process.exec` use. The whole command is parsed before any of it runs.
 *
 * Runs: simple commands; `;`, newline, `&&`, `||` (left-associative, `&&` and `||` equal); pipelines
 * `a | b`; redirections `<` `>` `>>` `N<` `N>` `N>>` `N>&M` `N<&M` `>&M` `<&M`; `A=1 cmd` and `A=1`;
 * `'..'`, `".."` (with `\$ \` \" \\`), backslash; `$VAR` `${VAR}` `$?` `$$` `$#` `$@` `"$@"`
 * `$0`..`$9` `${N}`; field splitting of unquoted expansions on IFS whitespace; `~` and `~/` at word
 * start and after `NAME=`; `#` comments. Builtins: cd exit true false : echo export pwd unset.
 *
 * Rejects with `sh: unsupported syntax: <what> in <command>` and status 2, running nothing:
 * `$(..)`, backquotes, `$((..))`, `${VAR<op>..}`, `$* $! $-`, unquoted `* ? [`, `&`, `( ) { }`,
 * reserved words (if, for, while, case, `!`, ...), `<<`, `<>`, `>|`, `&>`, `|&`, `>&word`, `~user`.
 *
 * A builtin in a multi-command pipeline runs in this process on a copy of the shell's state, as a
 * subshell would: `cd` there checks the directory but does not change it.
 */
import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { SpawnAction, Sys } from "../../protocol/src/sys/index.ts";
import { waitStatus } from "../../protocol/src/sys/index.ts";
import { searchPath, spawnProgram } from "./exec.ts";
import type { Program, ProgramContext } from "./runner.ts";
import { parse, ShellSyntaxError } from "./sh-parse.ts";
import type { List, Pipeline, Redirect, SimpleCommand, Word } from "./sh-parse.ts";

const { at: AT, fcntl: F, mode: MODE, open: O, signal: SIG } = SYSCALL_FLAGS;
const USAGE = 2;
const FAILED = 1;
const NOT_FOUND = 127;
const NOT_EXECUTABLE = 126;
const SIGNALED = 128;
/** Saved copies of redirected descriptors go at or above this, out of the way of `N>` targets. */
const SAVED_FD_MIN = 10;
/** Every signal reset to its default action in a child, except the two that cannot be caught. */
const ALL_SIGNALS = ((1n << 64n) - 1n) & ~(1n << BigInt(SIG.SIGKILL - 1)) & ~(1n << BigInt(SIG.SIGSTOP - 1));
const SIG_DFL = 0n;
const SIG_IGN = 1n;
const SIGSET_SIZE = 8;
const IFS_DEFAULT = " \t\n";
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const ERRNO_TEXT: Readonly<Record<number, string>> = {
  [ERRNO.ENOENT]: "No such file or directory",
  [ERRNO.EACCES]: "Permission denied",
  [ERRNO.ENOEXEC]: "Exec format error",
  [ERRNO.EISDIR]: "Is a directory",
  [ERRNO.ENOTDIR]: "Not a directory",
  [ERRNO.EBADF]: "Bad file descriptor",
  [ERRNO.EEXIST]: "File exists"
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function errnoOf(error: unknown): number | undefined {
  return error instanceof SyscallError ? error.errno : undefined;
}

function errnoText(error: unknown): string {
  const errno = errnoOf(error);
  if (errno === undefined) throw error;
  return ERRNO_TEXT[errno] ?? `error ${errno}`;
}

function writeAll(sys: Sys, fd: number, text: string): void {
  let bytes = encoder.encode(text);
  while (bytes.byteLength > 0) bytes = bytes.subarray(sys.write(fd, bytes));
}

/** `sh: message` on fd 2; a shell without a usable fd 2 carries on silently. */
function complain(sys: Sys, message: string): void {
  try {
    writeAll(sys, 2, `sh: ${message}\n`);
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
  }
}

type Variable = { value: string | undefined; exported: boolean };

/** A descriptor move, the same for a spawned child (file actions) and a builtin (dup3 here). */
type FdMove = { readonly from: number; readonly to: number };

/** Redirections opened and ready: the moves to make, and the files this shell must close afterwards. */
type FdPlan = { readonly moves: readonly FdMove[]; readonly opened: readonly number[] };

type Builtin = (shell: Shell, args: readonly string[]) => number;

/** A command started but not finished: a child to wait for, a builtin to run, or a status already known. */
type Started = { readonly kind: "child"; readonly pid: number } | { readonly kind: "builtin"; readonly run: () => number } | { readonly kind: "done"; readonly status: number };

/** Exits from the whole shell (or, in a pipeline, from that command's subshell). */
class Exit {
  readonly status: number;

  constructor(status: number) {
    this.status = status;
  }
}

class RedirectError extends Error {}

const SPECIAL_BUILTINS = new Set([":", "exit", "export", "unset"]);

const BUILTINS: ReadonlyMap<string, Builtin> = new Map<string, Builtin>([
  [":", () => 0],
  ["true", () => 0],
  ["false", () => 1],
  [
    "echo",
    (shell, args) => {
      const newline = args[0] !== "-n";
      shell.write(1, `${(newline ? args : args.slice(1)).join(" ")}${newline ? "\n" : ""}`);
      return 0;
    }
  ],
  [
    "pwd",
    (shell) => {
      shell.write(1, `${shell.sys.getcwd(4096)}\n`);
      return 0;
    }
  ],
  ["cd", (shell, args) => shell.cd(args)],
  [
    "exit",
    (shell, args) => {
      const code = args[0] === undefined ? shell.status : Number(args[0]);
      if (!Number.isInteger(code) || code < 0) {
        shell.error(`exit: Illegal number: ${args[0] ?? ""}`);
        throw new Exit(USAGE);
      }
      throw new Exit(code & 0xff);
    }
  ],
  [
    "export",
    (shell, args) => {
      if (args.length === 0) {
        for (const [name, variable] of [...shell.vars].sort(([a], [b]) => (a < b ? -1 : 1))) {
          if (variable.exported) shell.write(1, variable.value === undefined ? `export ${name}\n` : `export ${name}='${variable.value.replaceAll("'", "'\\''")}'\n`);
        }
        return 0;
      }
      let status = 0;
      for (const arg of args) {
        const eq = arg.indexOf("=");
        const name = eq === -1 ? arg : arg.slice(0, eq);
        if (!NAME.test(name)) {
          shell.error(`export: ${arg}: bad variable name`);
          status = 1;
          continue;
        }
        const variable = shell.vars.get(name) ?? { value: undefined, exported: true };
        variable.exported = true;
        if (eq !== -1) variable.value = arg.slice(eq + 1);
        shell.vars.set(name, variable);
      }
      return status;
    }
  ],
  [
    "unset",
    (shell, args) => {
      for (const name of args[0] === "-v" ? args.slice(1) : args) shell.vars.delete(name);
      return 0;
    }
  ]
]);

class Shell {
  readonly sys: Sys;
  readonly vars: Map<string, Variable>;
  readonly arg0: string;
  readonly positional: readonly string[];
  /** A copy for a pipeline's builtin: what it changes stays in that copy. */
  readonly subshell: boolean;
  status = 0;

  constructor(sys: Sys, vars: Map<string, Variable>, arg0: string, positional: readonly string[], subshell: boolean) {
    this.sys = sys;
    this.vars = vars;
    this.arg0 = arg0;
    this.positional = positional;
    this.subshell = subshell;
  }

  fork(): Shell {
    const vars = new Map([...this.vars].map(([name, variable]) => [name, { ...variable }]));
    const copy = new Shell(this.sys, vars, this.arg0, this.positional, true);
    copy.status = this.status;
    return copy;
  }

  write(fd: number, text: string): void {
    writeAll(this.sys, fd, text);
  }

  error(message: string): void {
    complain(this.sys, message);
  }

  get(name: string): string | undefined {
    return this.vars.get(name)?.value;
  }

  set(name: string, value: string): void {
    const variable = this.vars.get(name);
    if (variable === undefined) this.vars.set(name, { value, exported: false });
    else variable.value = value;
  }

  environment(overrides: ReadonlyMap<string, string>): string[] {
    const env = new Map<string, string>();
    for (const [name, variable] of this.vars) if (variable.exported && variable.value !== undefined) env.set(name, variable.value);
    for (const [name, value] of overrides) env.set(name, value);
    return [...env].map(([name, value]) => `${name}=${value}`);
  }

  cd(args: readonly string[]): number {
    const target = args[0] ?? this.get("HOME");
    if (target === undefined || target === "") {
      this.error("cd: HOME not set");
      return 1;
    }
    try {
      if (this.subshell) {
        if ((this.sys.newfstatat(AT.AT_FDCWD, target, 0).st_mode & MODE.S_IFMT) !== MODE.S_IFDIR) throw new SyscallError(0, ERRNO.ENOTDIR);
        return 0;
      }
      const before = this.sys.getcwd(4096);
      this.sys.chdir(target);
      this.set("OLDPWD", before);
      this.set("PWD", this.sys.getcwd(4096));
      return 0;
    } catch (error) {
      this.error(`cd: can't cd to ${target}: ${errnoText(error)}`);
      return 2;
    }
  }

  /** The values a parameter stands for: several only for `$@`. */
  #param(name: string): string[] {
    if (name === "@") return [...this.positional];
    if (name === "?") return [String(this.status)];
    if (name === "$") return [String(this.sys.getpid())];
    if (name === "#") return [String(this.positional.length)];
    if (name === "0") return [this.arg0];
    if (/^\d+$/.test(name)) return [this.positional[Number(name) - 1] ?? ""];
    return [this.get(name) ?? ""];
  }

  #home(): string {
    return this.get("HOME") ?? "";
  }

  /** A word as one string: assignment values and declaration arguments, never split. */
  expandString(word: Word): string {
    return word.map((part) => (part.kind === "literal" ? part.text : part.kind === "tilde" ? this.#home() : this.#param(part.name).join(" "))).join("");
  }

  /** A word as fields: unquoted expansions split on IFS whitespace, `"$@"` one field per argument. */
  expandFields(word: Word): string[] {
    const ifs = [...(this.get("IFS") ?? IFS_DEFAULT)].filter((char) => IFS_DEFAULT.includes(char));
    const fields: string[] = [];
    let current = "";
    let started = false;
    const flush = (): void => {
      if (started) fields.push(current);
      current = "";
      started = false;
    };
    const splitInto = (text: string): void => {
      let pieces = [""];
      for (const char of text) {
        if (ifs.includes(char)) pieces.push("");
        else pieces[pieces.length - 1] += char;
      }
      if (pieces.length === 1) {
        if (text !== "") {
          current += text;
          started = true;
        }
        return;
      }
      const first = pieces[0] ?? "";
      const last = pieces.at(-1) ?? "";
      pieces = pieces.slice(1, -1).filter((piece) => piece !== "");
      if (first !== "") {
        current += first;
        started = true;
      }
      flush();
      for (const piece of pieces) fields.push(piece);
      if (last !== "") {
        current = last;
        started = true;
      }
    };
    for (const part of word) {
      if (part.kind === "literal") {
        current += part.text;
        started = true;
      } else if (part.kind === "tilde") {
        current += this.#home();
        started = true;
      } else {
        const values = this.#param(part.name);
        values.forEach((value, index) => {
          if (index > 0) flush();
          if (part.quoted) {
            current += value;
            started = true;
          } else splitInto(value);
        });
      }
    }
    flush();
    return fields;
  }

  run(list: List): number {
    for (const andOr of list) {
      this.status = this.#pipeline(andOr.first);
      for (const { op, pipeline } of andOr.rest) {
        if ((op === "&&") === (this.status === 0)) this.status = this.#pipeline(pipeline);
      }
    }
    return this.status;
  }

  #pipeline(pipeline: Pipeline): number {
    const [only] = pipeline;
    if (pipeline.length === 1 && only !== undefined) {
      const started = this.#start(only, []);
      return started.kind === "builtin" ? started.run() : this.#reap(started);
    }
    const pipes = pipeline.slice(1).map(() => this.sys.pipe2(O.O_CLOEXEC));
    const started = pipeline.map((command, index) => {
      const input = pipes[index - 1]?.[0];
      const output = pipes[index]?.[1];
      const moves = [...(input === undefined ? [] : [{ from: input, to: 0 }]), ...(output === undefined ? [] : [{ from: output, to: 1 }])];
      return this.fork().#start(command, moves);
    });
    // A builtin writing to a pipe whose reader is gone would get SIGPIPE in this shell, not in a subshell.
    const builtins = started.some((entry) => entry.kind === "builtin");
    if (builtins) this.#setSigpipe(true);
    let finished: Exclude<Started, { kind: "builtin" }>[];
    try {
      finished = started.map((entry) => (entry.kind === "builtin" ? { kind: "done", status: runSubshell(entry.run) } : entry));
    } finally {
      if (builtins) this.#setSigpipe(false);
      for (const [read, write] of pipes) {
        this.sys.close(read);
        this.sys.close(write);
      }
    }
    return finished.map((entry) => this.#reap(entry)).at(-1) ?? 0;
  }

  #setSigpipe(ignore: boolean): void {
    this.sys.rt_sigaction(SIG.SIGPIPE, { sa_handler: ignore ? SIG_IGN : SIG_DFL, sa_flags: 0n, sa_restorer: 0n, sa_mask: 0n }, SIGSET_SIZE);
  }

  /** Waits for a child; a child killed by a signal reports 128 plus the signal, as POSIX shells do. */
  #reap(entry: Exclude<Started, { kind: "builtin" }>): number {
    if (entry.kind === "done") return entry.status;
    const { wstatus } = this.sys.wait4(entry.pid, 0);
    if (wstatus === null) throw new Error(`wait4 ${entry.pid} returned no status`);
    const status = waitStatus(wstatus);
    if (status.kind === "exited") return status.code;
    if (status.kind === "signaled") return SIGNALED + status.signal;
    throw new Error(`wait4 ${entry.pid} reported ${status.kind} without WUNTRACED`);
  }

  /** Expands and starts `command` with `moves` (a pipeline's pipe ends) applied before its redirections. */
  #start(command: SimpleCommand, moves: readonly FdMove[]): Started {
    const declaration = isLiteral(command.words[0], "export");
    const argv = command.words.flatMap((word, index) => (index > 0 && declaration && isAssignmentWord(word) ? [this.expandString(word)] : this.expandFields(word)));
    let plan: FdPlan;
    try {
      plan = this.#open(command.redirects, moves);
    } catch (error) {
      if (!(error instanceof RedirectError)) throw error;
      this.error(error.message);
      return { kind: "done", status: FAILED };
    }
    const assignments = new Map(command.assignments.map(({ name: variable, value }) => [variable, value] as const));
    const [program, ...args] = argv;
    if (program === undefined) {
      this.#closeOpened(plan);
      for (const [variable, value] of assignments) this.set(variable, this.expandString(value));
      return { kind: "done", status: 0 };
    }
    const builtin = BUILTINS.get(program);
    if (builtin !== undefined) {
      return {
        kind: "builtin",
        run: () => {
          const restore = this.#assignFor(assignments, SPECIAL_BUILTINS.has(program));
          try {
            return this.#inProcess(plan, () => builtin(this, args));
          } finally {
            restore();
          }
        }
      };
    }
    const overrides = new Map([...assignments].map(([variable, value]) => [variable, this.expandString(value)] as const));
    try {
      const path = searchPath(this.sys, program, overrides.get("PATH") ?? this.get("PATH"));
      const actions = plan.moves.map((move): SpawnAction => ({ kind: "dup2", from: move.from, to: move.to }));
      return { kind: "child", pid: spawnProgram(this.sys, path, { argv, envp: this.environment(overrides), actions, sigdefault: ALL_SIGNALS, sigmask: 0n }) };
    } catch (error) {
      const errno = errnoOf(error);
      if (errno === undefined) throw error;
      if (errno === ERRNO.ENOENT) {
        this.error(`${program}: not found`);
        return { kind: "done", status: NOT_FOUND };
      }
      this.error(`${program}: ${errnoText(error)}`);
      return { kind: "done", status: errno === ERRNO.EACCES || errno === ERRNO.ENOEXEC ? NOT_EXECUTABLE : USAGE };
    } finally {
      this.#closeOpened(plan);
    }
  }

  /** Sets a command's prefix assignments; a regular builtin gets them back undone by the returned function. */
  #assignFor(assignments: ReadonlyMap<string, Word>, persist: boolean): () => void {
    const saved = new Map<string, Variable | undefined>();
    for (const [name, value] of assignments) {
      if (!saved.has(name)) saved.set(name, this.vars.has(name) ? { ...(this.vars.get(name) as Variable) } : undefined);
      this.set(name, this.expandString(value));
    }
    if (persist) return () => undefined;
    return () => {
      for (const [name, variable] of saved) {
        if (variable === undefined) this.vars.delete(name);
        else this.vars.set(name, variable);
      }
    };
  }

  /** Opens the files `redirects` name and lists every descriptor move in order. */
  #open(redirects: readonly Redirect[], moves: readonly FdMove[]): FdPlan {
    const opened: number[] = [];
    const all = [...moves];
    try {
      for (const redirect of redirects) {
        if (redirect.kind === "dup") {
          all.push({ from: redirect.from, to: redirect.fd });
          continue;
        }
        const fields = this.expandFields(redirect.target);
        const [path] = fields;
        if (fields.length !== 1 || path === undefined) throw new RedirectError(`${this.expandString(redirect.target)}: ambiguous redirect`);
        const flags = redirect.mode === "read" ? O.O_RDONLY : O.O_WRONLY | O.O_CREAT | (redirect.mode === "append" ? O.O_APPEND : O.O_TRUNC);
        let fd: number;
        try {
          fd = this.sys.openat(AT.AT_FDCWD, path, flags | O.O_CLOEXEC, 0o666);
        } catch (error) {
          throw new RedirectError(`cannot ${redirect.mode === "read" ? "open" : "create"} ${path}: ${errnoText(error)}`);
        }
        opened.push(fd);
        all.push({ from: fd, to: redirect.fd });
      }
    } catch (error) {
      this.#closeOpened({ moves: all, opened });
      throw error;
    }
    return { moves: all, opened };
  }

  #closeOpened(plan: FdPlan): void {
    for (const fd of plan.opened) this.sys.close(fd);
  }

  /** Runs `body` with `plan`'s moves made on this process's descriptors, then puts them back. */
  #inProcess(plan: FdPlan, body: () => number): number {
    const saved = new Map<number, number | undefined>();
    try {
      for (const { from, to } of plan.moves) {
        if (!saved.has(to)) saved.set(to, this.#save(to));
        if (from === to) continue;
        try {
          this.sys.dup3(from, to, 0);
        } catch (error) {
          this.error(`${from}: ${errnoText(error)}`);
          return USAGE;
        }
      }
      try {
        return body();
      } catch (error) {
        if (errnoOf(error) === ERRNO.EPIPE) return SIGNALED + SIG.SIGPIPE;
        throw error;
      }
    } finally {
      for (const [fd, copy] of [...saved].reverse()) {
        if (copy === undefined) {
          try {
            this.sys.close(fd);
          } catch (error) {
            if (errnoOf(error) !== ERRNO.EBADF) throw error;
          }
        } else {
          this.sys.dup3(copy, fd, 0);
          this.sys.close(copy);
        }
      }
      this.#closeOpened(plan);
    }
  }

  #save(fd: number): number | undefined {
    try {
      return this.sys.fcntl(fd, F.F_DUPFD_CLOEXEC, SAVED_FD_MIN);
    } catch (error) {
      if (errnoOf(error) === ERRNO.EBADF) return undefined;
      throw error;
    }
  }
}

/** A pipeline's builtin: `exit` ends only its subshell. */
function runSubshell(run: () => number): number {
  try {
    return run();
  } catch (error) {
    if (error instanceof Exit) return error.status;
    throw error;
  }
}

function isLiteral(word: Word | undefined, text: string): boolean {
  const only = word?.[0];
  return word?.length === 1 && only?.kind === "literal" && !only.quoted && only.text === text;
}

function isAssignmentWord(word: Word): boolean {
  const head = word[0];
  return head?.kind === "literal" && !head.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(head.text);
}

function readFile(sys: Sys, path: string): string {
  const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
  try {
    let text = "";
    for (let chunk = sys.read(fd, 65_536); chunk.byteLength > 0; chunk = sys.read(fd, 65_536)) text += decoder.decode(chunk, { stream: true });
    return text + decoder.decode();
  } finally {
    sys.close(fd);
  }
}

/** What to run: the source, where it came from for messages, and the parameters. */
type Invocation = { readonly source: string; readonly origin: string; readonly arg0: string; readonly positional: readonly string[] };

function invocation({ sys, argv }: ProgramContext): Invocation | number {
  const [self = "sh", first, ...rest] = argv;
  if (first === "-c") {
    const [source, arg0 = self, ...positional] = rest;
    if (source === undefined) {
      complain(sys, "-c requires an argument");
      return USAGE;
    }
    return { source, origin: source, arg0, positional };
  }
  if (first === undefined || first.startsWith("-")) {
    complain(sys, "usage: sh -c command [name [arg...]] | sh file [arg...]");
    return USAGE;
  }
  try {
    return { source: readFile(sys, first), origin: first, arg0: first, positional: rest };
  } catch (error) {
    complain(sys, `cannot open ${first}: ${errnoText(error)}`);
    return NOT_FOUND;
  }
}

export const sh: Program = (context) => {
  const vars = new Map(Object.entries(context.env).map(([name, value]): [string, Variable] => [name, { value, exported: true }]));
  const what = invocation(context);
  if (typeof what === "number") return what;
  let list: List;
  try {
    list = parse(what.source);
  } catch (error) {
    if (!(error instanceof ShellSyntaxError)) throw error;
    complain(context.sys, `${error.message} in ${what.origin}`);
    return USAGE;
  }
  try {
    return new Shell(context.sys, vars, what.arg0, what.positional, false).run(list);
  } catch (error) {
    if (error instanceof Exit) return error.status;
    throw error;
  }
};
