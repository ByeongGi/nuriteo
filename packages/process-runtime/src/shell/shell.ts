/**
 * The shell's interpreter. There is no fork, so everything a forked shell would get for free is
 * done explicitly:
 *
 * - `( list )`, `$( list )`, a pipeline's last shell stage: run here, on a copy of the shell state,
 *   with the descriptors it changes saved above fd 10 and put back, the working directory and
 *   umask restored, and `exit` unwinding only to the subshell's edge. `$( )` writes to an unlinked
 *   temporary file rather than a pipe, so a large output cannot fill a pipe nobody reads yet.
 * - `cmd &` and every other shell stage of a pipeline: a child `sh` that receives the state and the
 *   syntax tree as JSON on a descriptor, since those must run concurrently with this one.
 * - External commands: `nuriteo_spawn`, after the redirections are applied to this process's own
 *   descriptors, which the child inherits.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Sigaction, Sys } from "../../../protocol/src/sys/index.ts";
import { waitStatus } from "../../../protocol/src/sys/index.ts";
import { UTILITIES } from "../coreutils/registry.ts";
import { SH_PATH } from "../exec.ts";
import { Killed } from "../runner.ts";
import type { Program, ProgramContext, Programs } from "../runner.ts";
import type { AndOr, Command, Compound, CondExpr, List, Pipeline, Redirect, Simple, Word } from "./ast.ts";
import { evaluateArith, ArithError } from "./arith.ts";
import { Expander } from "./expand.ts";
import type { ExpandHost } from "./expand.ts";
import { glob } from "./glob.ts";
import { Parser, ShellSyntaxError, literalText } from "./parser.ts";
import { fnmatch } from "./pattern.ts";
import { signalName, signalNumber } from "./signals.ts";

const { at: AT, fcntl: F, open: O, signal: SIG, seek: SEEK } = SYSCALL_FLAGS;
const SAVED_FD_MIN = 10;
const SIGSET_SIZE = 8;
const SIG_IGN = 1n;
const ALL_SIGNALS = ((1n << 64n) - 1n) & ~(1n << BigInt(SIG.SIGKILL - 1)) & ~(1n << BigInt(SIG.SIGSTOP - 1));
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type Variable = { value: string | undefined; exported: boolean; readonly: boolean };

/** `set -o` names; the letter forms map onto these. */
export const OPTION_LETTERS: Readonly<Record<string, string>> = {
  a: "allexport",
  b: "notify",
  C: "noclobber",
  e: "errexit",
  f: "noglob",
  h: "hashall",
  i: "interactive",
  m: "monitor",
  n: "noexec",
  u: "nounset",
  v: "verbose",
  x: "xtrace"
};
/** In dash's order, which `set -o` lists; `pipefail` and `hashall` are this shell's additions. */
export const OPTION_NAMES = [
  "errexit",
  "noglob",
  "ignoreeof",
  "interactive",
  "monitor",
  "noexec",
  "xtrace",
  "verbose",
  "vi",
  "emacs",
  "noclobber",
  "allexport",
  "notify",
  "nounset",
  "nolog",
  "pipefail",
  "hashall"
] as const;
export type OptionName = (typeof OPTION_NAMES)[number];

/** Everything a subshell copies and a child shell receives. */
export type ShellState = {
  vars: Map<string, Variable>;
  functions: Map<string, Compound>;
  aliases: Map<string, string>;
  positional: string[];
  options: Record<OptionName, boolean>;
  /** Trap actions by signal name, `EXIT` included; `""` means ignored. */
  traps: Map<string, string>;
  /** `local` saves: one frame per running function. */
  locals: Map<string, Variable | undefined>[];
};

/** Ends the shell, or the subshell it was raised in. */
export class ExitSignal {
  readonly status: number;

  constructor(status: number) {
    this.status = status;
  }
}

export class BreakSignal {
  levels: number;

  constructor(levels: number) {
    this.levels = levels;
  }
}

export class ContinueSignal {
  levels: number;

  constructor(levels: number) {
    this.levels = levels;
  }
}

export class ReturnSignal {
  readonly status: number;

  constructor(status: number) {
    this.status = status;
  }
}

/** An error that POSIX says ends a non-interactive shell (bad substitution, readonly assignment, ...). */
export class ShellFatal {
  readonly message: string;
  readonly status: number;

  constructor(message: string, status = 2) {
    this.message = message;
    this.status = status;
  }
}

/** ^C in an interactive shell: abandon the command line. */
export class Interrupt {}

export type Builtin = (shell: Shell, args: readonly string[]) => number | Promise<number>;

export type BuiltinTable = {
  readonly special: ReadonlyMap<string, Builtin>;
  readonly regular: ReadonlyMap<string, Builtin>;
};

/** A descriptor swap made in this process, undone in reverse order. */
type Saved = { readonly fd: number; readonly copy: number | undefined };

/** Where a subshell keeps what it must give back. */
type SubshellFrame = {
  cwd: number | undefined;
  umask: number | undefined;
  readonly fds: Saved[];
  /** A command substitution: bash dies of a SIGINT that came while it ran, once it ends, even if it went on. */
  readonly substitution: boolean;
  /** dash: SIGINT is at its default action here (an enclosing shell traps it), so it ends this subshell at once. */
  readonly sigintDefault: boolean;
  /** bash: a SIGINT forgiven inside this substitution still ends the shell that waits for it. */
  held: boolean;
  /** An enclosing shell traps SIGINT: the signal ends this subshell and runs that trap. */
  readonly enclosingTrap: boolean;
};

/**
 * How a non-interactive shell takes SIGINT when no trap is set. `defer` is dash in `sh -c` and
 * scripts: it waits for the foreground child, then dies. `wce` is bash's wait-and-cooperative-exit:
 * it waits for the child and dies only if the child died of SIGINT too.
 */
export type InterruptMode = "defer" | "wce";

/** Utilities cheap and non-blocking enough to run inside the shell's own process (see measurements in the report). */
export const IN_PROCESS_UTILITIES = new Set([
  "basename",
  "dirname",
  "mkdir",
  "rmdir",
  "rm",
  "cp",
  "mv",
  "ln",
  "touch",
  "chmod",
  "realpath",
  "readlink",
  "uname",
  "id",
  "whoami",
  "hostname",
  "nproc",
  "printenv",
  "which",
  "date",
  "seq",
  "wc",
  "cut",
  "tr",
  "sort",
  "uniq",
  "head",
  "cat",
  "stat",
  "mktemp",
  "md5sum",
  "sha1sum",
  "sha256sum"
]);

export type ShellOptions = {
  readonly context: ProgramContext;
  readonly programs: () => Programs;
  readonly builtins: BuiltinTable;
  readonly state: ShellState;
  readonly arg0: string;
  /** What error messages start with: `$0` for `-c`, the script's name for a file. */
  readonly scriptName: string;
  readonly bash: boolean;
  readonly pid: number;
  readonly lastBg?: number;
};

export class Shell implements ExpandHost {
  readonly sys: Sys;
  readonly context: ProgramContext;
  readonly programs: () => Programs;
  readonly builtins: BuiltinTable;
  readonly bash: boolean;
  readonly expander: Expander;
  state: ShellState;
  arg0: string;
  scriptName: string;
  /** `$$`: the top shell's pid, in subshells and child shells alike. */
  readonly pid: number;
  status = 0;
  lastBg: number | undefined;
  lineno = 1;
  funcDepth = 0;
  loopDepth = 0;
  /** Nonzero inside `if` tests, `&&`/`||` left sides and `!`: `set -e` does not fire there. */
  errexitSuppressed = 0;
  readonly #subshells: SubshellFrame[] = [];
  readonly #pathCache = new Map<string, string>();
  readonly #pending = new Set<number>();
  /** Signals the shell ignored on entry or by `trap ''`: children keep them ignored. */
  readonly #ignored = new Set<number>();
  /** Signals ignored when the shell started: a non-interactive shell cannot trap or reset them. */
  readonly #ignoredOnEntry = new Set<number>();
  #tempCounter = 0;
  /** The status the last command substitution left, for a command with no command name. */
  #substStatus: number | undefined;
  dotDepth = 0;
  /** `getopts` position inside a cluster such as `-abc`, valid while OPTIND is `optindSeen`. */
  optPosition = 1;
  optindSeen = 0;
  /** Background children not yet waited for. */
  readonly children = new Set<number>();
  /** Set by the interactive ^C handler, and by the SIGINT handler `deferInterrupts` installs. */
  interrupted = false;
  #interruptMode: InterruptMode | undefined;
  /** Job control hooks, installed by the interactive front end. */
  jobs: JobControl | undefined;
  /** The line editor's history, installed by the interactive front end for `history`. */
  history: CommandHistory | undefined;
  /** The interactive shell is reading a command, not running one (bash's `interactive`). */
  readingCommand = false;
  /** The terminal hung up: whatever the SIGHUP unwound ends the shell. */
  hungUp = false;

  constructor(options: ShellOptions) {
    this.sys = options.context.sys;
    this.context = options.context;
    this.programs = options.programs;
    this.builtins = options.builtins;
    this.bash = options.bash;
    this.state = options.state;
    this.arg0 = options.arg0;
    this.scriptName = options.scriptName;
    this.pid = options.pid;
    this.lastBg = options.lastBg;
    this.expander = new Expander(this);
  }

  get options(): Record<OptionName, boolean> {
    return this.state.options;
  }

  // ---- ExpandHost ----

  get nounset(): boolean {
    return this.state.options.nounset;
  }

  get noglob(): boolean {
    return this.state.options.noglob;
  }

  parameter(name: string): string | undefined {
    if (name.length === 1 || /^\d+$/.test(name)) {
      switch (name) {
        case "?":
          return String(this.status);
        case "$":
          return String(this.pid);
        case "!":
          return this.lastBg === undefined ? undefined : String(this.lastBg);
        case "#":
          return String(this.state.positional.length);
        case "-":
          return this.flags();
        case "0":
          return this.arg0;
        case "@":
        case "*":
          return this.state.positional.join(" ");
        default:
          if (/^\d+$/.test(name)) return this.state.positional[Number(name) - 1];
      }
    }
    if (name === "LINENO" && this.bash) return String(this.lineno);
    if (name === "RANDOM" && this.bash) return String(Math.floor(Math.random() * 32768));
    return this.state.vars.get(name)?.value;
  }

  positional(): readonly string[] {
    return this.state.positional;
  }

  setVariable(name: string, value: string): void {
    this.setVar(name, value);
  }

  home(user: string): string | undefined {
    if (user === "") return this.getVar("HOME") ?? passwdField(this.sys, String(this.sys.getuid()), 2, 5);
    return passwdField(this.sys, user, 0, 5);
  }

  async substitute(body: List): Promise<string> {
    const temp = this.#tempFile();
    let status: number;
    try {
      status = await this.subshell(() => this.runList(body), [{ from: temp, to: 1 }], false, true);
      this.sys.lseek(temp, 0, SEEK.SEEK_SET);
      const chunks: Uint8Array[] = [];
      for (let chunk = this.sys.read(temp, 65_536); chunk.byteLength > 0; chunk = this.sys.read(temp, 65_536))
        chunks.push(chunk.slice());
      this.#substStatus = status;
      this.status = status;
      return decoder.decode(concat(chunks));
    } finally {
      this.sys.close(temp);
    }
  }

  glob(pattern: string): string[] {
    return glob(this.sys, pattern, !this.bash);
  }

  fail(message: string): never {
    throw new ShellFatal(message);
  }

  // ---- variables ----

  getVar(name: string): string | undefined {
    return this.state.vars.get(name)?.value;
  }

  setVar(name: string, value: string, flags: { export?: boolean; readonly?: boolean } = {}): void {
    const vars = this.state.vars;
    const variable = vars.get(name);
    if (variable?.readonly === true) throw new ShellFatal(`${name}: is read only`);
    if (variable === undefined)
      vars.set(name, {
        value,
        exported: flags.export === true || this.state.options.allexport,
        readonly: flags.readonly === true
      });
    else {
      variable.value = value;
      if (flags.export === true || this.state.options.allexport) variable.exported = true;
      if (flags.readonly === true) (variable as { readonly: boolean }).readonly = true;
    }
    if (name === "PATH") this.#pathCache.clear();
  }

  unsetVar(name: string): void {
    const variable = this.state.vars.get(name);
    if (variable?.readonly === true) throw new ShellFatal(`${name}: is read only`);
    this.state.vars.delete(name);
    if (name === "PATH") this.#pathCache.clear();
  }

  /** `$-`. */
  flags(): string {
    const options = this.state.options;
    return Object.entries(OPTION_LETTERS)
      .filter(([, name]) => options[name as OptionName])
      .map(([letter]) => letter)
      .join("");
  }

  environment(extra: ReadonlyMap<string, string> = new Map()): string[] {
    const env = new Map<string, string>();
    for (const [name, variable] of this.state.vars)
      if (variable.exported && variable.value !== undefined) env.set(name, variable.value);
    for (const [name, value] of extra) env.set(name, value);
    return [...env].map(([name, value]) => `${name}=${value}`);
  }

  // ---- messages ----

  /** `name: LINE: message` on stderr, as dash words it. */
  error(message: string): void {
    this.writeErr(`${this.scriptName}: ${this.lineno}: ${message}\n`);
  }

  writeErr(text: string): void {
    try {
      writeAll(this.sys, 2, encoder.encode(text));
    } catch (error) {
      if (!(error instanceof SyscallError) && !(error instanceof Killed)) throw error;
    }
  }

  /** Writes to `fd`; EPIPE ends the (sub)shell as SIGPIPE would. */
  write(fd: number, text: string | Uint8Array): void {
    writeAll(this.sys, fd, typeof text === "string" ? encoder.encode(text) : text);
  }

  // ---- running source ----

  /** Parses and runs `source` one complete command at a time (`eval`, `.`, `trap` actions). */
  async runSource(source: string, line = this.lineno): Promise<number> {
    const parser = new Parser(source, { bash: this.bash, aliases: this.state.aliases, line });
    let status = 0;
    for (;;) {
      let list: List | undefined;
      try {
        list = parser.next();
      } catch (error) {
        if (!(error instanceof ShellSyntaxError)) throw error;
        this.lineno = error.line;
        throw new ShellFatal(error.message);
      }
      if (list === undefined) break;
      if (this.state.options.noexec) continue;
      status = await this.runList(list);
    }
    this.status = status;
    return status;
  }

  async runList(list: List): Promise<number> {
    let status = this.status;
    for (const item of list) {
      if (item.async) {
        await this.background(item.andOr);
        status = 0;
      } else status = await this.runAndOr(item.andOr);
      this.status = status;
      await this.runTraps();
    }
    return status;
  }

  async runAndOr(andOr: AndOr): Promise<number> {
    const last = andOr.rest.length === 0 ? andOr.first : (andOr.rest.at(-1) as { pipeline: Pipeline }).pipeline;
    let status =
      andOr.first === last
        ? await this.runPipeline(andOr.first)
        : await this.suppressed(() => this.runPipeline(andOr.first));
    for (const { op, pipeline } of andOr.rest) {
      if ((op === "&&") !== (status === 0)) continue;
      status =
        pipeline === last ? await this.runPipeline(pipeline) : await this.suppressed(() => this.runPipeline(pipeline));
    }
    return status;
  }

  async suppressed<T>(run: () => Promise<T>): Promise<T> {
    this.errexitSuppressed += 1;
    try {
      return await run();
    } finally {
      this.errexitSuppressed -= 1;
    }
  }

  async runPipeline(pipeline: Pipeline): Promise<number> {
    this.pollSignals();
    if (this.interrupted) throw new Interrupt();
    const run = async (): Promise<number> =>
      pipeline.commands.length === 1
        ? this.runCommand(pipeline.commands[0] as Command)
        : this.#pipeline(pipeline.commands);
    let status = pipeline.bang ? await this.suppressed(run) : await run();
    if (pipeline.bang) status = status === 0 ? 1 : 0;
    this.status = status;
    if (status !== 0 && !pipeline.bang && this.errexitSuppressed === 0 && this.state.options.errexit)
      throw new ExitSignal(status);
    return status;
  }

  async runCommand(command: Command): Promise<number> {
    switch (command.kind) {
      case "simple":
        return this.#simple(command);
      case "function":
        this.state.functions.set(command.name, command.body);
        return 0;
      case "subshell":
        this.lineno = command.line;
        return this.withRedirects(command.redirects, () => this.subshell(() => this.runList(command.body)));
      default:
        this.lineno = command.line;
        return this.withRedirects(command.redirects, () => this.#compound(command));
    }
  }

  async #compound(command: Compound): Promise<number> {
    switch (command.kind) {
      case "group":
        return this.runList(command.body);
      case "if": {
        for (const clause of command.clauses) {
          if ((await this.suppressed(() => this.runList(clause.test))) === 0) return this.runList(clause.body);
        }
        if (command.otherwise !== undefined) return this.runList(command.otherwise);
        this.status = 0;
        return 0;
      }
      case "loop":
        return this.#loop(
          async () => ((await this.suppressed(() => this.runList(command.test))) === 0) !== command.until,
          command.body
        );
      case "for": {
        const items =
          command.items === undefined ? [...this.state.positional] : await this.expander.fields(command.items);
        let index = 0;
        return this.#loop(async () => {
          if (index >= items.length) return false;
          this.setVar(command.name, items[index] as string);
          index += 1;
          return true;
        }, command.body);
      }
      case "case": {
        const subject = await this.expander.string(command.word);
        this.#trace(["case", subject]);
        let status = 0;
        let falling = false;
        for (const item of command.items) {
          let matched = falling;
          for (const pattern of item.patterns) {
            if (matched) break;
            matched = fnmatch(await this.expander.pattern(pattern), subject, { bangOnly: !this.bash });
          }
          if (!matched) continue;
          status = await this.runList(item.body);
          if (!item.fallthrough) return status;
          falling = true;
        }
        this.status = status;
        return status;
      }
      case "cond":
        return (await this.#cond(command.expr)) ? 0 : 1;
      case "arithcmd": {
        const source = await this.expander.quoted(command.expr);
        try {
          return evaluateArith(
            source,
            { get: (name) => this.parameter(name), set: (name, value) => this.setVar(name, value) },
            true
          ) === 0n
            ? 1
            : 0;
        } catch (error) {
          if (error instanceof ArithError) throw new ShellFatal(`arithmetic expression: ${error.message}`);
          throw error;
        }
      }
      default:
        throw new Error(`unexpected ${command.kind}`);
    }
  }

  async #loop(next: () => Promise<boolean>, body: List): Promise<number> {
    let status = 0;
    this.loopDepth += 1;
    try {
      while (await next()) {
        this.pollSignals();
        if (this.interrupted) throw new Interrupt();
        try {
          status = await this.runList(body);
        } catch (signal) {
          if (signal instanceof BreakSignal) {
            if (signal.levels > 1) {
              signal.levels -= 1;
              throw signal;
            }
            break;
          }
          if (signal instanceof ContinueSignal) {
            if (signal.levels > 1) {
              signal.levels -= 1;
              throw signal;
            }
            continue;
          }
          throw signal;
        }
      }
    } finally {
      this.loopDepth -= 1;
    }
    this.status = status;
    return status;
  }

  async #cond(expr: CondExpr): Promise<boolean> {
    switch (expr.kind) {
      case "not":
        return !(await this.#cond(expr.expr));
      case "and":
        return (await this.#cond(expr.left)) && this.#cond(expr.right);
      case "or":
        return (await this.#cond(expr.left)) || this.#cond(expr.right);
      case "word":
        return (await this.expander.string(expr.arg)) !== "";
      case "unary":
        return (await this.runTest([expr.op, await this.expander.string(expr.arg)])) === 0;
      case "binary": {
        const left = await this.expander.string(expr.left);
        if (expr.op === "==" || expr.op === "=" || expr.op === "!=") {
          const matched = fnmatch(await this.expander.pattern(expr.right), left);
          return expr.op === "!=" ? !matched : matched;
        }
        if (expr.op === "=~") {
          const { parseRegex, RegexError } = await import("../coreutils/lib/regex.ts");
          const { utf8Bin } = await import("../coreutils/lib/bytes.ts");
          try {
            const regex = parseRegex(utf8Bin(await this.expander.string(expr.right)), { extended: true });
            return new RegExp(regex.alternatives.join("|")).test(utf8Bin(left));
          } catch (error) {
            if (error instanceof RegexError) return false;
            throw error;
          }
        }
        const right = await this.expander.string(expr.right);
        if (expr.op === "<") return left < right;
        if (expr.op === ">") return left > right;
        return (await this.runTest([left, expr.op, right])) === 0;
      }
    }
  }

  /** `test` with the shell's dialect; the engine is shared with /usr/bin/test. */
  async runTest(args: readonly string[]): Promise<number> {
    const { evaluateTest } = await (testEngine ??= import("../coreutils/lib/test.ts"));
    return evaluateTest(args, this.sys, this.bash ? "gnu" : "dash", (message) => this.error(`test: ${message}`));
  }

  // ---- simple commands ----

  async #simple(command: Simple): Promise<number> {
    this.lineno = command.line;
    this.#substStatus = undefined;
    const argv = await this.expander.fields(command.words);
    const [name] = argv;
    if (name === undefined) {
      const assigned: string[] = [];
      for (const assignment of command.assignments) {
        const value = await this.#assignmentValue(assignment.name, assignment.value, assignment.append === true);
        this.setVar(assignment.name, value);
        assigned.push(`${assignment.name}=${value}`);
      }
      this.#trace(assigned);
      const status = this.#substStatus ?? 0;
      if (command.redirects.length > 0) {
        const redirected = await this.withRedirects(command.redirects, async () => status);
        return redirected;
      }
      return status;
    }
    const assignments = new Map<string, string>();
    for (const assignment of command.assignments)
      assignments.set(
        assignment.name,
        await this.#assignmentValue(assignment.name, assignment.value, assignment.append === true)
      );
    this.#trace([...[...assignments].map(([key, value]) => `${key}=${value}`), ...argv]);
    if (name === "exec") return this.#exec(command, argv.slice(1), assignments);
    const special = this.builtins.special.get(name);
    if (special !== undefined) {
      for (const [key, value] of assignments) this.setVar(key, value);
      return this.withRedirects(command.redirects, () => this.#builtin(name, special, argv.slice(1)), true);
    }
    const fn = this.state.functions.get(name);
    if (fn !== undefined)
      return this.withTemporary(assignments, () =>
        this.withRedirects(command.redirects, () => this.callFunction(fn, argv.slice(1)))
      );
    const builtin = this.builtins.regular.get(name);
    if (builtin !== undefined)
      return this.withTemporary(assignments, () =>
        this.withRedirects(command.redirects, () => this.#builtin(name, builtin, argv.slice(1)))
      );
    return this.withRedirects(command.redirects, () => this.external(argv, assignments));
  }

  /**
   * `exec`: alone, its redirections stay. With a command, a registered program runs in this
   * process as exec would run it (same pid); anything else is spawned, waited for, and its
   * status becomes this shell's, so its pid differs from `$$`.
   */
  async #exec(command: Simple, args: readonly string[], assignments: ReadonlyMap<string, string>): Promise<number> {
    for (const [key, value] of assignments) this.setVar(key, value, { export: args.length > 0 });
    try {
      await this.applyPermanent(command.redirects);
    } catch (error) {
      if (!(error instanceof RedirectError)) throw error;
      this.error(error.message);
      throw new ExitSignal(2);
    }
    const [name] = args;
    if (name === undefined) return 0;
    const path = this.resolve(name);
    if (path === undefined) {
      this.error(`exec: ${name}: not found`);
      throw new ExitSignal(127);
    }
    this.execed = true;
    const program = this.programs().get(path);
    if (program !== undefined && this.jobs === undefined) {
      for (const [trapName, action] of this.state.traps)
        if (action !== "" && trapName !== "EXIT") this.context.signals.reset(signalNumber(trapName) as number);
      throw new ExitSignal(await this.runProgram(program, path, args, this.environment()));
    }
    const pid = this.spawn(path, args, this.environment());
    if (typeof pid === "string") {
      this.error(`exec: ${name}: ${pid === "ENOENT" ? "not found" : "Permission denied"}`);
      throw new ExitSignal(pid === "ENOENT" ? 127 : 126);
    }
    const status = this.waitPid(pid);
    // The program replaced the shell, so its status is the process's, whatever SIGINT the shell held.
    this.interrupted = false;
    throw new ExitSignal(status);
  }

  /** Set once `exec` replaced the shell: its EXIT trap no longer runs. */
  execed = false;

  /** The process group (or pid) a `%job` names; job control owns the table. */
  jobPid(spec: string): number | undefined {
    if (this.jobs === undefined) {
      if (spec === "%%" || spec === "%+" || spec === "%") return this.lastBg;
      return undefined;
    }
    return this.jobs.pidOf(spec);
  }

  async jobCommand(name: "jobs" | "fg" | "bg", args: readonly string[]): Promise<number> {
    if (this.jobs === undefined) {
      if (name === "jobs") return 0;
      this.error(`${name}: No current job`);
      return 2;
    }
    return this.jobs.command(name, args);
  }

  /** A builtin whose output descriptor is closed or broken reports an I/O error rather than ending the shell. */
  async #builtin(name: string, builtin: Builtin, args: readonly string[]): Promise<number> {
    try {
      return await builtin(this, args);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      this.error(`${name}: I/O error`);
      return 1;
    }
  }

  async #assignmentValue(name: string, value: Word, append: boolean): Promise<string> {
    const text = await this.expander.string(value);
    return append ? (this.getVar(name) ?? "") + text : text;
  }

  /** Runs `body` with `assignments` set and exported, then puts the variables back. */
  async withTemporary(assignments: ReadonlyMap<string, string>, body: () => Promise<number>): Promise<number> {
    if (assignments.size === 0) return body();
    const saved = new Map<string, Variable | undefined>();
    for (const [name, value] of assignments) {
      const old = this.state.vars.get(name);
      saved.set(name, old === undefined ? undefined : { ...old });
      this.setVar(name, value, { export: true });
    }
    try {
      return await body();
    } finally {
      for (const [name, old] of saved) {
        if (old === undefined) this.state.vars.delete(name);
        else this.state.vars.set(name, old);
      }
      if (assignments.has("PATH")) this.#pathCache.clear();
    }
  }

  async callFunction(body: Compound, args: readonly string[]): Promise<number> {
    const positional = this.state.positional;
    this.state.positional = [...args];
    this.state.locals.push(new Map());
    this.funcDepth += 1;
    try {
      return await this.runCommand(body);
    } catch (signal) {
      if (signal instanceof ReturnSignal) {
        this.status = signal.status;
        return signal.status;
      }
      throw signal;
    } finally {
      this.funcDepth -= 1;
      const locals = this.state.locals.pop() as Map<string, Variable | undefined>;
      for (const [name, old] of locals) {
        if (old === undefined) this.state.vars.delete(name);
        else this.state.vars.set(name, old);
      }
      this.state.positional = positional;
    }
  }

  /** `execvp`'s lookup with dash's remembered locations. Undefined when not found; `EACCES` as a string. */
  resolve(name: string, path = this.getVar("PATH"), remember = true): string | undefined {
    if (name.includes("/")) return name;
    const cached = path === this.getVar("PATH") ? this.#pathCache.get(name) : undefined;
    if (cached !== undefined) return cached;
    let denied: string | undefined;
    for (const dir of (path ?? "/usr/bin:/bin").split(":")) {
      const candidate = `${dir === "" ? "." : dir.replace(/\/+$/, "")}/${name}`;
      let mode: number;
      try {
        mode = this.sys.newfstatat(AT.AT_FDCWD, candidate, 0).st_mode;
      } catch (error) {
        if (error instanceof SyscallError) continue;
        throw error;
      }
      if ((mode & 0o170000) !== 0o100000) continue;
      if ((mode & 0o111) === 0) {
        denied ??= candidate;
        continue;
      }
      if (remember && path === this.getVar("PATH")) this.#pathCache.set(name, candidate);
      return candidate;
    }
    return denied;
  }

  forget(name?: string): void {
    if (name === undefined) this.#pathCache.clear();
    else this.#pathCache.delete(name);
  }

  remembered(): ReadonlyMap<string, string> {
    return this.#pathCache;
  }

  /** The registered in-process program `path` names, when it may run here. */
  inProcessProgram(path: string): Program | undefined {
    if (this.jobs !== undefined) return undefined;
    const slash = path.lastIndexOf("/");
    const dir = path.slice(0, slash);
    const name = path.slice(slash + 1);
    if ((dir !== "/bin" && dir !== "/usr/bin") || !IN_PROCESS_UTILITIES.has(name) || UTILITIES[name] === undefined)
      return undefined;
    return this.programs().get(path);
  }

  /** Runs an external command and waits for it. */
  async external(argv: readonly string[], assignments: ReadonlyMap<string, string>): Promise<number> {
    const name = argv[0] as string;
    const path = this.resolve(name, assignments.get("PATH"));
    if (path === undefined) {
      this.error(`${name}: not found`);
      return 127;
    }
    const program = this.inProcessProgram(path);
    if (program !== undefined) return this.runProgram(program, path, argv, this.environment(assignments));
    let pid = this.spawn(path, argv, this.environment(assignments));
    // A file with no format the kernel knows is a shell script, as execvp's ENOEXEC fallback runs it.
    if (pid === "ENOEXEC")
      pid = this.spawn(SH_PATH, [this.bash ? "bash" : "sh", path, ...argv.slice(1)], this.environment(assignments));
    if (typeof pid === "string") {
      if (pid === "ENOENT") {
        this.forget(name);
        this.error(`${name}: not found`);
        return 127;
      }
      this.error(`${name}: ${pid === "EACCES" ? "Permission denied" : pid === "ENOEXEC" ? "Exec format error" : pid}`);
      return 126;
    }
    return this.waitForeground([pid], argv.join(" "));
  }

  /** Runs a registered program in this process, as a forked child would run it after exec. */
  async runProgram(program: Program, path: string, argv: readonly string[], envp: readonly string[]): Promise<number> {
    const env: Record<string, string> = {};
    for (const entry of envp) {
      const at = entry.indexOf("=");
      env[entry.slice(0, at)] = entry.slice(at + 1);
    }
    const context: ProgramContext = {
      ...this.context,
      argv,
      env,
      image: { ...this.context.image, path, argv, envp },
      exit: (code: number): never => {
        throw new ExitSignal(code & 0xff);
      },
      trapFaults: () => undefined
    };
    const sigpipe = this.sys.rt_sigaction(
      SIG.SIGPIPE,
      { sa_handler: SIG_IGN, sa_flags: 0n, sa_restorer: 0n, sa_mask: 0n },
      SIGSET_SIZE
    );
    // A forked child would start with SIGINT at its default action and die of it at once, while the
    // shell went on by its own rule: hold it (dash), wait-and-cooperative-exit (bash), or run its trap.
    const trapped = (this.state.traps.get("INT") ?? "") !== "" || this.#subshells.at(-1)?.enclosingTrap === true;
    const sigint = this.#interruptMode !== undefined || trapped ? this.#interruptProgram() : undefined;
    try {
      return (await program(context)) & 0xff;
    } catch (error) {
      if (error instanceof ExitSignal) return error.status;
      if (error instanceof Killed) return 128 + error.signal;
      throw error;
    } finally {
      this.sys.rt_sigaction(SIG.SIGPIPE, sigpipe, SIGSET_SIZE);
      if (sigint !== undefined) this.sys.rt_sigaction(SIG.SIGINT, sigint, SIGSET_SIZE);
    }
  }

  /** Makes SIGINT end an in-process program as it would end a forked one; returns the shell's own action to put back. */
  #interruptProgram(): Sigaction {
    const saved = this.sys.rt_sigaction(SIG.SIGINT, null, SIGSET_SIZE);
    this.context.signals.handle(SIG.SIGINT, () => {
      const own = (this.state.traps.get("INT") ?? "") !== "";
      if (own || this.#subshells.at(-1)?.enclosingTrap === true) this.pend(SIG.SIGINT);
      if (!own) this.interrupted = true;
      throw new Killed(SIG.SIGINT);
    });
    return saved;
  }

  /** The signals a child must start with at their default action: all but those this shell keeps ignored. */
  childDefaults(): bigint {
    let set = ALL_SIGNALS;
    for (const signal of this.#ignored) set &= ~(1n << BigInt(signal - 1));
    return set;
  }

  /** Spawns `path`; on failure the errno's name. */
  spawn(
    path: string,
    argv: readonly string[],
    envp: readonly string[],
    options: { pgroup?: number; sigdefault?: bigint } = {}
  ): number | string {
    try {
      return this.sys.nuriteo_spawn(AT.AT_FDCWD, path, {
        argv,
        envp,
        sigdefault: options.sigdefault ?? this.childDefaults(),
        ...(options.pgroup === undefined ? (this.jobs === undefined ? {} : { pgroup: 0 }) : { pgroup: options.pgroup })
      });
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      const name = Object.entries(ERRNO).find(([, value]) => value === error.errno)?.[0];
      return name ?? `error ${error.errno}`;
    }
  }

  /** Waits for a foreground job's processes; the status is the last one's (or pipefail's). */
  async waitForeground(pids: readonly number[], text: string): Promise<number> {
    if (this.jobs !== undefined) return this.jobs.foreground(pids, text);
    const ends = pids.map((pid) => this.waitEnd(pid));
    this.#cooperate(ends);
    this.reportSignal(ends.at(-1)?.signal);
    return this.#pipelineStatus(ends.map((end) => end.status));
  }

  /** dash names the signal that killed a foreground job, except SIGINT and SIGPIPE; a plain `exit 143` prints nothing. */
  reportSignal(signal: number | undefined): void {
    if (signal === undefined || signal === SIG.SIGINT || signal === SIG.SIGPIPE) return;
    const text = signalText(signal);
    if (text !== undefined) this.writeErr(`${text}\n`);
  }

  /**
   * bash's wait-and-cooperative-exit after a foreground job that SIGINT reached: when one of its
   * processes did not die of SIGINT, bash takes the signal as handled and goes on; when they all
   * died of it, bash dies too (at its next step). dash dies either way.
   */
  #cooperate(ends: readonly ProcessEnd[]): void {
    if (!this.interrupted || this.#interruptMode !== "wce" || !ends.some((end) => end.signal !== SIG.SIGINT)) return;
    this.interrupted = false;
    const substitution = this.#subshells.findLast((frame) => frame.substitution);
    if (substitution !== undefined) substitution.held = true;
  }

  #pipelineStatus(statuses: readonly number[]): number {
    if (this.state.options.pipefail) return [...statuses].reverse().find((status) => status !== 0) ?? 0;
    return statuses.at(-1) ?? 0;
  }

  /** `wait4(pid)` until it exits, through signal interruptions; 128+N for a signal death. */
  waitPid(pid: number): number {
    return this.waitEnd(pid).status;
  }

  /**
   * `wait4(pid)` until it exits, through signal interruptions. Inside a dash subshell whose SIGINT
   * is at its default action, SIGINT ends the wait (and the subshell) at once, the child still running.
   */
  waitEnd(pid: number): ProcessEnd {
    for (;;) {
      try {
        const { wstatus } = this.sys.wait4(pid, 0);
        if (wstatus === null) return { status: 127, signal: undefined };
        const status = waitStatus(wstatus);
        if (status.kind === "exited") return { status: status.code, signal: undefined };
        if (status.kind === "signaled") return { status: 128 + status.signal, signal: status.signal };
      } catch (error) {
        if (error instanceof SyscallError && error.errno === ERRNO.EINTR) {
          if (this.interrupted && this.#subshells.at(-1)?.sigintDefault === true && !this.state.traps.has("INT"))
            throw new Interrupt();
          continue;
        }
        if (error instanceof SyscallError && error.errno === ERRNO.ECHILD) return { status: 127, signal: undefined };
        throw error;
      }
    }
  }

  // ---- pipelines ----

  /** A stage this process can start without waiting: a literal command name found outside the shell. */
  #isExternalStage(command: Command): boolean {
    if (command.kind !== "simple" || command.words.length === 0) return false;
    const name = literalText(command.words[0]);
    if (
      name === undefined ||
      this.builtins.special.has(name) ||
      this.builtins.regular.has(name) ||
      this.state.functions.has(name) ||
      this.state.aliases.has(name)
    )
      return false;
    // A forked stage would look the name up in the child, leaving this shell's table as it was.
    return this.resolve(name, this.getVar("PATH"), false) !== undefined;
  }

  async #pipeline(commands: readonly Command[]): Promise<number> {
    const external = commands.map((command) => this.#isExternalStage(command));
    // One shell stage runs here; with job control every stage runs in its own process.
    const local = this.jobs !== undefined ? -1 : external.lastIndexOf(false);
    const pipes = commands.slice(1).map(() => this.sys.pipe2(O.O_CLOEXEC));
    const pids: (number | undefined)[] = [];
    let pgroup = 0;
    let localStatus = 0;
    let localSignal: number | undefined;
    try {
      for (let index = 0; index < commands.length; index += 1) {
        if (index === local) {
          pids.push(undefined);
          continue;
        }
        const moves = stageMoves(pipes, index);
        const command = commands[index] as Command;
        const pid = await this.withMoves(moves, async () =>
          external[index] === true
            ? this.#spawnStage(command as Simple, pgroup)
            : this.spawnShell(
                [{ andOr: { first: { bang: false, commands: [command] }, rest: [] }, async: false }],
                pgroup
              )
        );
        if (pid !== undefined && this.jobs !== undefined && pgroup === 0) pgroup = pid;
        pids.push(pid);
      }
      if (local !== -1) {
        const moves = stageMoves(pipes, local);
        for (const [index, [read, write]] of pipes.entries()) {
          if (index !== local - 1) this.#closeQuietly(read);
          if (index !== local) this.#closeQuietly(write);
        }
        try {
          localStatus = await this.subshell(() => this.runCommand(commands[local] as Command), moves, true);
        } catch (error) {
          // The stage died of SIGINT: as a forked stage would, it ends with the signal while the shell waits for the others.
          if (!(error instanceof Interrupt)) throw error;
          localSignal = SIG.SIGINT;
          localStatus = 128 + SIG.SIGINT;
        }
      }
    } finally {
      for (const [read, write] of pipes) {
        this.#closeQuietly(read);
        this.#closeQuietly(write);
      }
    }
    const spawned = pids.filter((pid): pid is number => pid !== undefined);
    if (this.jobs !== undefined) return this.jobs.foreground(spawned, commands.map(describe).join(" | "));
    const ends = pids.map((pid) =>
      pid === undefined ? { status: localStatus, signal: localSignal } : this.waitEnd(pid)
    );
    this.#cooperate(ends);
    return this.#pipelineStatus(ends.map((end) => end.status));
  }

  /** Expands and spawns one external stage of a pipeline without waiting for it. */
  async #spawnStage(command: Simple, pgroup: number): Promise<number | undefined> {
    this.lineno = command.line;
    return this.subshell(
      async () => {
        const argv = await this.expander.fields(command.words);
        const assignments = new Map<string, string>();
        for (const assignment of command.assignments)
          assignments.set(
            assignment.name,
            await this.#assignmentValue(assignment.name, assignment.value, assignment.append === true)
          );
        this.#trace([...[...assignments].map(([key, value]) => `${key}=${value}`), ...argv]);
        const name = argv[0];
        const path =
          name === undefined ? undefined : this.resolve(name, assignments.get("PATH") ?? this.getVar("PATH"), false);
        if (name === undefined || path === undefined) {
          if (name !== undefined) this.error(`${name}: not found`);
          return -1;
        }
        const pid = await this.withRedirects(command.redirects, async () => {
          const spawned = this.spawn(
            path,
            argv,
            this.environment(assignments),
            this.jobs === undefined ? {} : { pgroup }
          );
          if (typeof spawned === "string") {
            this.error(`${name}: ${spawned === "ENOENT" ? "not found" : "Permission denied"}`);
            return -1;
          }
          return spawned;
        });
        return pid;
      },
      [],
      false
    ).then((pid) => (pid < 0 ? undefined : pid));
  }

  #closeQuietly(fd: number): void {
    try {
      this.sys.close(fd);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
  }

  // ---- child shells ----

  /** Starts a child `sh` running `list` with a copy of this shell's state; returns its pid. */
  spawnShell(list: List, pgroup = 0, extra: { async?: boolean } = {}): number | undefined {
    const payload = JSON.stringify(serializeState(this, list, extra.async === true));
    const [read, write] = this.sys.pipe2(O.O_CLOEXEC);
    let pid: number | string;
    const target = this.sys.fcntl(read, F.F_DUPFD_CLOEXEC, 64);
    try {
      pid = this.#spawnShellProcess(read, target, extra.async === true, pgroup);
    } finally {
      this.sys.close(read);
      this.sys.close(target);
    }
    try {
      if (typeof pid === "string") {
        this.error(`cannot start a subshell: ${pid}`);
        return undefined;
      }
      writeAll(this.sys, write, encoder.encode(payload));
    } finally {
      this.sys.close(write);
    }
    return pid;
  }

  #spawnShellProcess(read: number, target: number, async: boolean, pgroup: number): number | string {
    try {
      let sigdefault = this.childDefaults();
      if (async && !this.state.options.monitor)
        sigdefault &= ~((1n << BigInt(SIG.SIGINT - 1)) | (1n << BigInt(SIG.SIGQUIT - 1)));
      return this.sys.nuriteo_spawn(AT.AT_FDCWD, SH_PATH, {
        argv: [this.bash ? "bash" : "sh", `--nuriteo-subshell=${target}`],
        envp: this.environment(),
        sigdefault,
        actions: [{ kind: "dup2", from: read, to: target }],
        ...(this.jobs === undefined ? {} : { pgroup })
      });
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      return `errno ${error.errno}`;
    }
  }

  /** `list &`. A plain external command is spawned directly; anything else runs in a child shell. */
  async background(andOr: AndOr): Promise<void> {
    const only =
      andOr.rest.length === 0 && !andOr.first.bang && andOr.first.commands.length === 1
        ? andOr.first.commands[0]
        : undefined;
    const interactiveJobs = this.jobs !== undefined;
    // An async list without job control reads /dev/null and ignores SIGINT and SIGQUIT.
    const stdin: { from: number; to: number }[] = [];
    let devnull: number | undefined;
    if (!interactiveJobs && !hasInputRedirect(only)) {
      devnull = this.sys.openat(AT.AT_FDCWD, "/dev/null", O.O_RDONLY | O.O_CLOEXEC, 0);
      stdin.push({ from: devnull, to: 0 });
    }
    try {
      await this.withMoves(stdin, async () => {
        let pid: number | undefined;
        if (only !== undefined && this.#isExternalStage(only)) {
          const ignore = interactiveJobs ? [] : [SIG.SIGINT, SIG.SIGQUIT];
          pid = await this.#withIgnored(ignore, () => this.#spawnStage(only as Simple, 0));
        } else pid = this.spawnShell([{ andOr, async: false }], 0, { async: true });
        if (pid === undefined) return 0;
        this.lastBg = pid;
        this.children.add(pid);
        this.jobs?.started([pid], describeAndOr(andOr));
        return 0;
      });
    } finally {
      if (devnull !== undefined) this.sys.close(devnull);
    }
  }

  async #withIgnored<T>(signals: readonly number[], run: () => Promise<T>): Promise<T> {
    const saved = signals.map(
      (signal) =>
        [
          signal,
          this.sys.rt_sigaction(
            signal,
            { sa_handler: SIG_IGN, sa_flags: 0n, sa_restorer: 0n, sa_mask: 0n },
            SIGSET_SIZE
          )
        ] as const
    );
    for (const signal of signals) this.#ignored.add(signal);
    try {
      return await run();
    } finally {
      for (const [signal, action] of saved) {
        this.sys.rt_sigaction(signal, action, SIGSET_SIZE);
        if (action.sa_handler !== SIG_IGN) this.#ignored.delete(signal);
      }
    }
  }

  // ---- subshells in this process ----

  /**
   * Runs `body` as a subshell in this process: state copied and restored, `moves` applied to the
   * descriptors, `exit` and signal deaths contained. `pipelineStage` makes a broken pipe end it
   * with 141 rather than the whole shell.
   */
  async subshell<T extends number>(
    body: () => Promise<T>,
    moves: readonly { from: number; to: number }[] = [],
    pipelineStage = false,
    substitution = false
  ): Promise<number> {
    const saved = this.state;
    const parentTraps = (saved.traps.get("INT") ?? "") !== "";
    const savedStatus = this.status;
    const savedLoop = this.loopDepth;
    const savedFunc = this.funcDepth;
    this.state = cloneState(saved, true);
    // dash resets a trapped SIGINT to its default action in a subshell; bash's subshell waits for its child as bash does.
    const sigintDefault =
      this.jobs === undefined && !this.bash && (parentTraps || this.#subshells.at(-1)?.sigintDefault === true);
    const enclosingTrap = parentTraps || this.#subshells.at(-1)?.enclosingTrap === true;
    const frame: SubshellFrame = {
      cwd: undefined,
      umask: undefined,
      fds: [],
      substitution,
      sigintDefault,
      held: false,
      enclosingTrap
    };
    this.#subshells.push(frame);
    const sigpipe = pipelineStage
      ? this.sys.rt_sigaction(
          SIG.SIGPIPE,
          { sa_handler: SIG_IGN, sa_flags: 0n, sa_restorer: 0n, sa_mask: 0n },
          SIGSET_SIZE
        )
      : undefined;
    let status: number;
    try {
      this.#applyMoves(moves, frame.fds);
      try {
        status = await body();
      } catch (signal) {
        // The subshell died of SIGINT; the enclosing shell's trap runs for it once it is back.
        if (signal instanceof Interrupt && parentTraps && this.jobs === undefined) {
          this.interrupted = false;
          status = 128 + SIG.SIGINT;
        } else status = this.#subshellEnd(signal);
      }
      if (frame.held && !parentTraps) this.interrupted = true;
      const exitTrap = this.state.traps.get("EXIT");
      if (exitTrap !== undefined && exitTrap !== "") {
        this.state.traps.delete("EXIT");
        this.status = status;
        try {
          await this.runSource(exitTrap);
        } catch (signal) {
          status = this.#subshellEnd(signal);
        }
      }
    } finally {
      this.#restore(frame.fds);
      if (frame.cwd !== undefined) {
        this.sys.fchdir(frame.cwd);
        this.sys.close(frame.cwd);
      }
      if (frame.umask !== undefined) this.sys.umask(frame.umask);
      if (sigpipe !== undefined) this.sys.rt_sigaction(SIG.SIGPIPE, sigpipe, SIGSET_SIZE);
      this.#subshells.pop();
      this.state = saved;
      this.loopDepth = savedLoop;
      this.funcDepth = savedFunc;
      this.status = savedStatus;
    }
    return status;
  }

  /** How an in-process subshell ended when its body threw. */
  #subshellEnd(signal: unknown): number {
    if (signal instanceof ExitSignal) return signal.status;
    if (signal instanceof ReturnSignal) return signal.status;
    if (signal instanceof BreakSignal || signal instanceof ContinueSignal) return 0;
    if (signal instanceof Killed) return 128 + signal.signal;
    if (signal instanceof ShellFatal) {
      this.error(signal.message);
      return signal.status;
    }
    throw signal;
  }

  /** Before `cd` or `umask` change process state inside a subshell, remembers what to restore. */
  beforeProcessChange(kind: "cwd" | "umask"): void {
    const frame = this.#subshells.at(-1);
    if (frame === undefined) return;
    if (kind === "cwd" && frame.cwd === undefined)
      frame.cwd = this.sys.openat(AT.AT_FDCWD, ".", O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
    if (kind === "umask" && frame.umask === undefined) {
      const mask = this.sys.umask(0);
      this.sys.umask(mask);
      frame.umask = mask;
    }
  }

  // ---- redirections ----

  /** Runs `body` with `redirects` applied, then undoes them. A failure is status 2 (fatal for special builtins). */
  async withRedirects(redirects: readonly Redirect[], body: () => Promise<number>, special = false): Promise<number> {
    if (redirects.length === 0) return body();
    const saved: Saved[] = [];
    try {
      try {
        await this.applyRedirects(redirects, saved);
      } catch (error) {
        if (!(error instanceof RedirectError)) throw error;
        this.error(error.message);
        if (special && !this.state.options.interactive) throw new ExitSignal(2);
        this.status = 2;
        return 2;
      }
      return await body();
    } finally {
      this.#restore(saved);
    }
  }

  async withMoves<T>(moves: readonly { from: number; to: number }[], body: () => Promise<T>): Promise<T> {
    const saved: Saved[] = [];
    try {
      this.#applyMoves(moves, saved);
      return await body();
    } finally {
      this.#restore(saved);
    }
  }

  /** `exec`'s redirections: permanent, except inside a subshell, which undoes them at its end. */
  async applyPermanent(redirects: readonly Redirect[]): Promise<void> {
    const frame = this.#subshells.at(-1);
    await this.applyRedirects(redirects, frame?.fds);
  }

  #applyMoves(moves: readonly { from: number; to: number }[], saved: Saved[] | undefined): void {
    for (const { from, to } of moves) {
      this.#save(to, saved);
      this.#dupTo(from, to);
    }
  }

  /** `dup2(from, to)`, which also clears close-on-exec when the two are the same descriptor. */
  #dupTo(from: number, to: number): void {
    if (from === to) this.sys.fcntl(to, F.F_SETFD, 0);
    else this.sys.dup3(from, to, 0);
  }

  #save(fd: number, saved: Saved[] | undefined): void {
    if (saved === undefined || saved.some((entry) => entry.fd === fd)) return;
    let copy: number | undefined;
    try {
      copy = this.sys.fcntl(fd, F.F_DUPFD_CLOEXEC, SAVED_FD_MIN);
    } catch (error) {
      if (!(error instanceof SyscallError) || error.errno !== ERRNO.EBADF) throw error;
    }
    saved.push({ fd, copy });
  }

  #restore(saved: Saved[]): void {
    for (const { fd, copy } of saved.reverse()) {
      if (copy === undefined) this.#closeQuietly(fd);
      else {
        this.sys.dup3(copy, fd, 0);
        this.sys.close(copy);
      }
    }
    saved.length = 0;
  }

  async applyRedirects(redirects: readonly Redirect[], saved: Saved[] | undefined): Promise<void> {
    for (const redirect of redirects) {
      const op = redirect.op;
      const input = op === "<" || op === "<&" || op === "<<" || op === "<<-" || op === "<<<" || op === "<>";
      const fd = redirect.fd ?? (input ? 0 : 1);
      if (op === "<<" || op === "<<-" || op === "<<<") {
        const body =
          op === "<<<"
            ? `${await this.expander.string(redirect.target)}\n`
            : redirect.heredoc?.expand === true
              ? await this.expander.quoted(redirect.target)
              : wordText(redirect.target);
        const source = this.#heredocFd(body);
        this.#save(fd, saved);
        this.#dupTo(source, fd);
        if (source !== fd) this.sys.close(source);
        continue;
      }
      const target = await this.expander.string(redirect.target);
      if (op === "<&" || op === ">&") {
        if (target === "-") {
          this.#save(fd, saved);
          this.#closeQuietly(fd);
          continue;
        }
        if (!/^\d+$/.test(target)) {
          if (this.bash && op === ">&" && redirect.fd === undefined) {
            await this.applyRedirects([{ fd: undefined, op: "&>", target: redirect.target }], saved);
            continue;
          }
          throw new ShellFatal("Syntax error: Bad fd number");
        }
        const from = Number(target);
        try {
          this.sys.fcntl(from, F.F_GETFD, 0);
        } catch (error) {
          if (error instanceof SyscallError) throw new RedirectError(`${target}: Bad file descriptor`);
          throw error;
        }
        this.#save(fd, saved);
        if (from !== fd) this.sys.dup3(from, fd, 0);
        continue;
      }
      let flags: number;
      switch (op) {
        case "<":
          flags = O.O_RDONLY;
          break;
        case "<>":
          flags = O.O_RDWR | O.O_CREAT;
          break;
        case ">>":
        case "&>>":
          flags = O.O_WRONLY | O.O_CREAT | O.O_APPEND;
          break;
        default:
          flags = O.O_WRONLY | O.O_CREAT | O.O_TRUNC;
          if (op !== ">|" && this.state.options.noclobber && this.#isRegularFile(target))
            throw new RedirectError(`cannot create ${target}: File exists`);
      }
      let opened: number;
      try {
        opened = this.sys.openat(AT.AT_FDCWD, target, flags | O.O_CLOEXEC, 0o666);
      } catch (error) {
        if (!(error instanceof SyscallError)) throw error;
        const text =
          error.errno === ERRNO.ENOENT ? (input ? "No such file" : "Directory nonexistent") : errnoText(error.errno);
        throw new RedirectError(`cannot ${input ? "open" : "create"} ${target}: ${text}`);
      }
      const targets = op === "&>" || op === "&>>" ? [1, 2] : [fd];
      for (const each of targets) {
        this.#save(each, saved);
        this.#dupTo(opened, each);
      }
      if (!targets.includes(opened)) this.sys.close(opened);
    }
  }

  #isRegularFile(path: string): boolean {
    try {
      return (this.sys.newfstatat(AT.AT_FDCWD, path, 0).st_mode & 0o170000) === 0o100000;
    } catch (error) {
      if (error instanceof SyscallError) return false;
      throw error;
    }
  }

  /** A readable descriptor holding `body`: a pipe when it fits, else an unlinked temporary file. */
  #heredocFd(body: string): number {
    const bytes = encoder.encode(body);
    if (bytes.byteLength <= 4096) {
      const [read, write] = this.sys.pipe2(O.O_CLOEXEC);
      writeAll(this.sys, write, bytes);
      this.sys.close(write);
      return read;
    }
    const temp = this.#tempFile();
    writeAll(this.sys, temp, bytes);
    this.sys.lseek(temp, 0, SEEK.SEEK_SET);
    return temp;
  }

  /** An unlinked, close-on-exec temporary file in /tmp. */
  #tempFile(): number {
    for (;;) {
      this.#tempCounter += 1;
      const path = `/tmp/.sh-${this.sys.getpid()}-${this.#tempCounter}`;
      try {
        const fd = this.sys.openat(AT.AT_FDCWD, path, O.O_RDWR | O.O_CREAT | O.O_EXCL | O.O_CLOEXEC, 0o600);
        this.sys.unlinkat(AT.AT_FDCWD, path, 0);
        return fd;
      } catch (error) {
        if (error instanceof SyscallError && error.errno === ERRNO.EEXIST) continue;
        throw error;
      }
    }
  }

  // ---- traps and signals ----

  /** Called by a signal handler between syscalls; the action runs at the next safe point. */
  pend(signal: number): void {
    this.#pending.add(signal);
  }

  async runTraps(): Promise<void> {
    if (this.#pending.size === 0) return;
    const pending = [...this.#pending];
    for (const signal of pending) {
      const action = this.state.traps.get(signalName(signal) ?? "");
      // A subshell's traps were reset: the signal is for the shell around it, once the subshell ends.
      if ((action === undefined || action === "") && this.#subshells.length > 0) continue;
      this.#pending.delete(signal);
      if (action === undefined || action === "") continue;
      const status = this.status;
      await this.runSource(action);
      this.status = status;
    }
  }

  /** The first signal whose trap waits to run, for `wait`'s 128+N. */
  get pendingTrap(): number | undefined {
    return this.#pending.values().next().value;
  }

  get hasPendingTraps(): boolean {
    return this.#pending.size > 0;
  }

  /** `trap ACTION SIG`. */
  setTrap(name: string, action: string | undefined): void {
    if (name === "EXIT") {
      if (action === undefined) this.state.traps.delete("EXIT");
      else this.state.traps.set("EXIT", action);
      return;
    }
    const signal = signalNumber(name) as number;
    // POSIX: a signal ignored on entry to a non-interactive shell cannot be trapped or reset. dash
    // records the trap and lists it; bash keeps listing it as ignored.
    if (this.#ignoredOnEntry.has(signal) && !this.state.options.interactive) {
      if (!this.bash && action !== undefined) this.state.traps.set(name, action);
      return;
    }
    if (action === undefined) {
      this.state.traps.delete(name);
      this.#ignored.delete(signal);
      if (signal === SIG.SIGINT && this.#interruptMode !== undefined) this.#catchInterrupt();
      else this.jobs?.resetSignal(signal) ?? this.context.signals.reset(signal);
    } else if (action === "") {
      this.state.traps.set(name, "");
      this.#ignored.add(signal);
      this.context.signals.ignore(signal);
    } else {
      this.state.traps.set(name, action);
      this.#ignored.delete(signal);
      this.context.signals.handle(signal, (taken) => {
        this.pend(taken);
        // In a subshell whose traps were reset, SIGINT ends the subshell (dash) or follows bash's wait rule.
        if (
          taken === SIG.SIGINT &&
          this.#subshells.length > 0 &&
          !this.state.traps.has("INT") &&
          this.jobs === undefined
        )
          this.interrupted = true;
      });
    }
  }

  /** `entry`: ignored when the shell started, so it stays ignored whatever `trap` says. */
  markIgnored(signal: number, entry = false): void {
    this.#ignored.add(signal);
    if (entry) this.#ignoredOnEntry.add(signal);
  }

  /** Signals ignored on entry, for a child shell to keep. */
  get ignoredOnEntry(): readonly number[] {
    return [...this.#ignoredOnEntry];
  }

  get interruptMode(): InterruptMode | undefined {
    return this.#interruptMode;
  }

  /** Runs the handlers of signals that came while the shell ran builtins only, which make no syscall that would. */
  pollSignals(): void {
    if (this.context.signals.pending) this.context.signals.deliver();
  }

  /**
   * dash's SIGINT for `sh -c` and scripts: caught, so a foreground child the shell is waiting for
   * finishes first, and the shell dies of the signal at its next step (`Interrupt`, which `finish`
   * turns into the death). A shell that started with SIGINT ignored keeps ignoring it.
   */
  deferInterrupts(mode: InterruptMode = this.bash ? "wce" : "defer"): void {
    if (this.#ignored.has(SIG.SIGINT)) return;
    this.#interruptMode = mode;
    this.#catchInterrupt();
  }

  #catchInterrupt(): void {
    this.context.signals.handle(SIG.SIGINT, () => {
      this.interrupted = true;
    });
  }

  /** Runs the EXIT trap once; the exit status stays the shell's unless the trap exits. */
  async runExitTrap(): Promise<void> {
    const action = this.state.traps.get("EXIT");
    if (action === undefined || action === "") return;
    this.state.traps.delete("EXIT");
    const status = this.status;
    try {
      await this.runSource(action);
      this.status = status;
    } catch (signal) {
      if (signal instanceof ExitSignal) this.status = signal.status;
      else if (signal instanceof ShellFatal) this.error(signal.message);
      else throw signal;
    }
  }

  #trace(words: readonly string[]): void {
    if (!this.state.options.xtrace || words.length === 0) return;
    const ps4 = this.getVar("PS4") ?? "+ ";
    this.writeErr(`${ps4}${words.join(" ")}\n`);
  }
}

/** Job control, installed by the interactive front end (`jobs.ts`). */
export interface JobControl {
  foreground(pids: readonly number[], text: string): Promise<number>;
  pidOf(spec: string): number | undefined;
  command(name: "jobs" | "fg" | "bg", args: readonly string[]): Promise<number>;
  started(pids: readonly number[], text: string): void;
  resetSignal(signal: number): void;
}

/** The interactive shell's command history: oldest first, as `history` numbers it. */
export interface CommandHistory {
  readonly entries: readonly string[];
  /** `history -c`: forgets the entries and empties the history file. */
  clear(): void;
}

class RedirectError extends Error {}

/** How a waited-for process ended: its `$?`, and the signal that killed it, if one did. */
export type ProcessEnd = { readonly status: number; readonly signal: number | undefined };

/** glibc's `strsignal` text for `signal`, as shells print a job's death. */
export function signalText(signal: number): string | undefined {
  return SIGNAL_TEXT[signal];
}

/** Loaded on the first `test`, then reused: a fresh `import()` per call costs a module resolution. */
let testEngine: Promise<typeof import("../coreutils/lib/test.ts")> | undefined;

/** glibc's `strsignal`, as dash prints a job's death. */
const SIGNAL_TEXT: Readonly<Record<number, string>> = {
  1: "Hangup",
  3: "Quit",
  4: "Illegal instruction",
  5: "Trace/breakpoint trap",
  6: "Aborted",
  7: "Bus error",
  8: "Floating point exception",
  9: "Killed",
  10: "User defined signal 1",
  11: "Segmentation fault",
  12: "User defined signal 2",
  14: "Alarm clock",
  15: "Terminated",
  16: "Stack fault",
  24: "CPU time limit exceeded",
  25: "File size limit exceeded",
  26: "Virtual timer expired",
  27: "Profiling timer expired",
  30: "Power failure",
  31: "Bad system call"
};

const ERRNO_TEXT: Readonly<Record<number, string>> = {
  [ERRNO.ENOENT]: "No such file or directory",
  [ERRNO.EACCES]: "Permission denied",
  [ERRNO.EISDIR]: "Is a directory",
  [ERRNO.ENOTDIR]: "Not a directory",
  [ERRNO.EEXIST]: "File exists",
  [ERRNO.EBADF]: "Bad file descriptor",
  [ERRNO.EROFS]: "Read-only file system",
  [ERRNO.ENOSPC]: "No space left on device"
};

export function errnoText(errno: number): string {
  return ERRNO_TEXT[errno] ?? `error ${errno}`;
}

export function writeAll(sys: Sys, fd: number, bytes: Uint8Array): void {
  let rest = bytes;
  while (rest.byteLength > 0) {
    try {
      rest = rest.subarray(sys.write(fd, rest));
    } catch (error) {
      if (error instanceof SyscallError && error.errno === ERRNO.EPIPE) throw new Killed(SIG.SIGPIPE);
      if (error instanceof SyscallError && error.errno === ERRNO.EINTR) continue;
      throw error;
    }
  }
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function wordText(word: Word): string {
  return word.map((part) => (part.kind === "text" ? part.text : "")).join("");
}

function hasInputRedirect(command: Command | undefined): boolean {
  if (command === undefined || command.kind === "function") return false;
  return command.redirects.some((redirect) => (redirect.fd ?? (redirect.op.startsWith("<") ? 0 : 1)) === 0);
}

function stageMoves(pipes: readonly (readonly [number, number])[], index: number): { from: number; to: number }[] {
  const moves: { from: number; to: number }[] = [];
  const input = pipes[index - 1];
  const output = pipes[index];
  if (input !== undefined) moves.push({ from: input[0], to: 0 });
  if (output !== undefined) moves.push({ from: output[1], to: 1 });
  return moves;
}

/** A field of `/etc/passwd` for the entry whose field `by` equals `key`. */
export function passwdField(sys: Sys, key: string, by: number, field: number): string | undefined {
  try {
    const { buf } = sys.nuriteo_readfile(AT.AT_FDCWD, "/etc/passwd", 0, 1 << 20);
    for (const line of decoder.decode(buf.slice()).split("\n")) {
      const fields = line.split(":");
      if (fields[by] === key) return fields[field];
    }
  } catch (error) {
    if (!(error instanceof SyscallError)) throw error;
  }
  return undefined;
}

/** A deep enough copy for a subshell: variables and options copied; non-ignored traps reset. */
export function cloneState(state: ShellState, subshell: boolean): ShellState {
  const traps = new Map(subshell ? [...state.traps].filter(([, action]) => action === "") : state.traps);
  return {
    vars: new Map([...state.vars].map(([name, variable]) => [name, { ...variable }])),
    functions: new Map(state.functions),
    aliases: new Map(state.aliases),
    positional: [...state.positional],
    options: { ...state.options },
    traps,
    locals: state.locals.map((frame) => new Map(frame))
  };
}

/** What a child shell needs to continue as this shell's subshell. */
export type Serialized = {
  readonly bash: boolean;
  readonly arg0: string;
  readonly scriptName: string;
  readonly pid: number;
  readonly lastBg: number | undefined;
  readonly status: number;
  readonly lineno: number;
  readonly vars: readonly (readonly [string, string | null, boolean, boolean])[];
  readonly functions: readonly (readonly [string, Compound])[];
  readonly aliases: readonly (readonly [string, string])[];
  readonly positional: readonly string[];
  readonly options: Record<OptionName, boolean>;
  readonly ignored: readonly string[];
  readonly ignoredOnEntry: readonly number[];
  /** The SIGINT rule the child shell keeps, if it is not at its default action. */
  readonly interrupts: InterruptMode | undefined;
  /** An async list without job control: the child shell ignores SIGINT and SIGQUIT. */
  readonly async: boolean;
  /** The interactive shell's history, so `history | grep x` lists it from a pipeline's subshell. */
  readonly history?: readonly string[];
  readonly run: List;
};

export function serializeState(shell: Shell, run: List, async = false): Serialized {
  const { state } = shell;
  const trapped = (state.traps.get("INT") ?? "") !== "";
  // dash's child keeps catching SIGINT unless this shell traps it (then it is at its default action); bash's always waits as bash does.
  const interrupts = shell.bash
    ? shell.interruptMode !== undefined || shell.jobs !== undefined
      ? "wce"
      : undefined
    : trapped
      ? undefined
      : shell.interruptMode;
  return {
    bash: shell.bash,
    arg0: shell.arg0,
    scriptName: shell.scriptName,
    pid: shell.pid,
    lastBg: shell.lastBg,
    status: shell.status,
    lineno: shell.lineno,
    vars: [...state.vars].map(
      ([name, variable]) => [name, variable.value ?? null, variable.exported, variable.readonly] as const
    ),
    functions: [...state.functions],
    aliases: [...state.aliases],
    positional: state.positional,
    options: { ...state.options, interactive: false, monitor: false },
    ignored: [...state.traps].filter(([, action]) => action === "").map(([name]) => name),
    ignoredOnEntry: shell.ignoredOnEntry,
    interrupts,
    async: async && !state.options.monitor,
    ...(shell.history === undefined ? {} : { history: shell.history.entries }),
    run
  };
}

/** Short text for a job listing. */
export function describe(command: Command): string {
  if (command.kind === "simple") return command.words.map((word) => literalText(word) ?? "...").join(" ");
  return command.kind === "function" ? `${command.name}()` : command.kind;
}

export function describeAndOr(andOr: AndOr): string {
  const pipeline = (p: Pipeline): string => `${p.bang ? "! " : ""}${p.commands.map(describe).join(" | ")}`;
  return [pipeline(andOr.first), ...andOr.rest.map(({ op, pipeline: p }) => `${op} ${pipeline(p)}`)].join(" ");
}

export function isName(text: string): boolean {
  return NAME.test(text);
}
