/**
 * `sh` and `bash`: `sh [-abCefimnuvx] [-o name]... [-c command [name [arg...]] | -s [arg...] | file [arg...]]`.
 * Also the entry of a child shell (`--nuriteo-subshell=FD`), which reads the state and the syntax
 * tree its parent shell sent and runs it as that shell's subshell.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Program, ProgramContext, Programs } from "../runner.ts";
import { Killed } from "../runner.ts";
import type { List } from "./ast.ts";
import { applyOptions, builtinTable } from "./builtins.ts";
import { Incomplete, Parser, ShellSyntaxError } from "./parser.ts";
import { ExitSignal, Interrupt, OPTION_NAMES, Shell, ShellFatal } from "./shell.ts";
import type { OptionName, Serialized, ShellState, Variable } from "./shell.ts";
import { signalName, signalNumber } from "./signals.ts";

const { at: AT, signal: SIG } = SYSCALL_FLAGS;
const decoder = new TextDecoder();
const SIG_IGN = 1n;

function initialState(env: Readonly<Record<string, string>>): ShellState {
  const vars = new Map<string, Variable>();
  for (const [name, value] of Object.entries(env))
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) vars.set(name, { value, exported: true, readonly: false });
  const options = Object.fromEntries(OPTION_NAMES.map((name) => [name, false])) as Record<OptionName, boolean>;
  return { vars, functions: new Map(), aliases: new Map(), positional: [], options, traps: new Map(), locals: [] };
}

function defaults(shell: Shell): void {
  const vars = shell.state.vars;
  const set = (name: string, value: string): void => {
    if (!vars.has(name)) vars.set(name, { value, exported: false, readonly: false });
  };
  vars.set("IFS", { value: " \t\n", exported: false, readonly: false });
  set("PS1", shell.sys.geteuid() === 0 ? "# " : "$ ");
  set("PS2", "> ");
  set("PS4", "+ ");
  vars.set("OPTIND", { value: "1", exported: vars.get("OPTIND")?.exported ?? false, readonly: false });
  vars.set("PPID", { value: String(shell.sys.getppid()), exported: false, readonly: false });
  const pwd = vars.get("PWD")?.value;
  let valid = false;
  if (pwd !== undefined && pwd.startsWith("/")) {
    try {
      const a = shell.sys.newfstatat(AT.AT_FDCWD, pwd, 0);
      const b = shell.sys.newfstatat(AT.AT_FDCWD, ".", 0);
      valid = a.st_ino === b.st_ino && a.st_dev === b.st_dev;
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
  }
  vars.set("PWD", { value: valid ? (pwd as string) : shell.sys.getcwd(4096), exported: true, readonly: false });
}

/** Signals ignored when the shell started stay ignored for its children (`nohup sh -c ...`). */
function noteIgnored(shell: Shell): void {
  for (const signal of [SIG.SIGHUP, SIG.SIGINT, SIG.SIGQUIT, SIG.SIGTERM]) {
    const action = shell.sys.rt_sigaction(signal, null, 8);
    if (action.sa_handler !== SIG_IGN) continue;
    shell.markIgnored(signal, true);
    // bash lists a signal it inherited ignored as trapped with ''.
    if (shell.bash) shell.state.traps.set(signalName(signal) as string, "");
  }
}

/** Runs `source` one complete command at a time; a non-interactive shell stops at the first fatal error. */
export async function runTopLevel(shell: Shell, source: string): Promise<number> {
  const parser = new Parser(source, { bash: shell.bash, aliases: shell.state.aliases });
  for (;;) {
    let list: List | undefined;
    try {
      list = parser.next();
    } catch (error) {
      if (!(error instanceof ShellSyntaxError)) throw error;
      shell.lineno = error.line;
      shell.error(error instanceof Incomplete && /Unterminated/.test(error.message) ? error.message : error.message);
      throw new ExitSignal(2);
    }
    if (list === undefined) return shell.status;
    if (shell.options.noexec) continue;
    try {
      await shell.runList(list);
    } catch (error) {
      if (error instanceof ShellFatal) {
        shell.error(error.message);
        throw new ExitSignal(error.status);
      }
      throw error;
    }
  }
}

/** Ends the shell: the EXIT trap (unless `exec` replaced it), then the status. */
async function finish(shell: Shell, run: () => Promise<number>): Promise<number> {
  let status: number;
  try {
    status = await run();
  } catch (error) {
    if (error instanceof ExitSignal) status = error.status;
    else if (error instanceof Killed) throw error;
    else if (error instanceof ShellFatal) {
      shell.error(error.message);
      status = error.status;
    } else if (error instanceof Interrupt) throw new Killed(SIG.SIGINT);
    else throw error;
  }
  // A SIGINT the shell held while it waited for a child: now it dies of it, as dash does.
  if (shell.interrupted) throw new Killed(SIG.SIGINT);
  if (shell.execed) return status;
  shell.status = status;
  try {
    await shell.runExitTrap();
  } catch (error) {
    if (!(error instanceof Killed)) throw error;
  }
  return shell.status;
}

function readAllFd(context: ProgramContext, fd: number): string {
  const chunks: Uint8Array[] = [];
  for (let chunk = context.sys.read(fd, 65_536); chunk.byteLength > 0; chunk = context.sys.read(fd, 65_536))
    chunks.push(chunk.slice());
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return decoder.decode(out);
}

async function childShell(context: ProgramContext, programs: () => Programs, fd: number): Promise<number> {
  const payload = JSON.parse(readAllFd(context, fd)) as Serialized;
  context.sys.close(fd);
  const vars = new Map<string, Variable>(
    payload.vars.map(([name, value, exported, readonly]) => [name, { value: value ?? undefined, exported, readonly }])
  );
  const state: ShellState = {
    vars,
    functions: new Map(payload.functions),
    aliases: new Map(payload.aliases),
    positional: [...payload.positional],
    options: payload.options,
    traps: new Map(payload.ignored.map((name) => [name, ""])),
    locals: []
  };
  const shell = new Shell({
    context,
    programs,
    builtins: builtinTable(payload.bash),
    state,
    arg0: payload.arg0,
    scriptName: payload.scriptName,
    bash: payload.bash,
    pid: payload.pid,
    ...(payload.lastBg === undefined ? {} : { lastBg: payload.lastBg })
  });
  shell.status = payload.status;
  shell.lineno = payload.lineno;
  if (payload.history !== undefined) {
    // A copy: `history -c` in a subshell forgets nothing in the shell that started it, as in bash.
    const entries = [...payload.history];
    shell.history = { entries, clear: () => entries.splice(0) };
  }
  for (const name of payload.ignored) {
    const signal = signalNumber(name);
    if (signal !== undefined && signal > 0) shell.markIgnored(signal);
  }
  for (const signal of payload.ignoredOnEntry) shell.markIgnored(signal, true);
  if (payload.async) {
    // An async list without job control ignores SIGINT and SIGQUIT. dash's children inherit that;
    // bash puts them back to their default action for the commands the list runs.
    for (const signal of [SIG.SIGINT, SIG.SIGQUIT]) {
      context.signals.ignore(signal);
      if (!payload.bash) shell.markIgnored(signal);
    }
  }
  if (payload.interrupts !== undefined && !payload.async) shell.deferInterrupts(payload.interrupts);
  return finish(shell, () => shell.runList(payload.run));
}

type Invocation = {
  readonly kind: "command" | "file" | "stdin";
  readonly source?: string;
  readonly arg0: string;
  readonly scriptName: string;
  readonly positional: string[];
  readonly interactive: boolean;
};

export function shProgram(programs: () => Programs, bash: boolean): Program {
  return async (context) => {
    const subshell = context.argv[1]?.match(/^--nuriteo-subshell=(\d+)$/);
    if (subshell !== undefined && subshell !== null) return childShell(context, programs, Number(subshell[1]));
    const self = bash ? "bash" : "sh";
    const name = context.argv[0] ?? self;
    const state = initialState(context.env);
    const shell = new Shell({
      context,
      programs,
      builtins: builtinTable(bash),
      state,
      arg0: name,
      scriptName: name,
      bash,
      pid: context.sys.getpid()
    });
    defaults(shell);
    noteIgnored(shell);
    const args = context.argv.slice(1);
    let command = false;
    let readStdin = false;
    let forceInteractive = false;
    let at = 0;
    try {
      for (; at < args.length; at += 1) {
        const arg = args[at] as string;
        if (arg === "--" || arg === "-") {
          at += 1;
          break;
        }
        if (bash && arg.startsWith("--")) {
          if (arg === "--norc" || arg === "--noprofile" || arg === "--posix") continue;
          shell.writeErr(`${self}: ${arg}: invalid option\n`);
          return 2;
        }
        if (!/^[-+]./.test(arg)) break;
        const on = arg.startsWith("-");
        for (const letter of arg.slice(1)) {
          if (on && letter === "c") command = true;
          else if (on && letter === "s") readStdin = true;
          else if (on && letter === "i") forceInteractive = true;
          else if (bash && letter === "l") continue;
          else if (letter === "o") {
            at += 1;
            applyOptions(shell, [`${arg[0]}o`, args[at] ?? ""]);
          } else applyOptions(shell, [`${arg[0]}${letter}`]);
        }
      }
    } catch (error) {
      if (error instanceof ShellFatal) {
        shell.writeErr(`${self}: ${error.message.replace(/^set: /, "")}\n`);
        return 2;
      }
      throw error;
    }
    const rest = args.slice(at);
    let invocation: Invocation;
    if (command) {
      const [source, arg0 = name, ...positional] = rest;
      if (source === undefined) {
        shell.writeErr(`${self}: -c requires an argument\n`);
        return 2;
      }
      invocation = { kind: "command", source, arg0, scriptName: arg0, positional, interactive: forceInteractive };
    } else if (!readStdin && rest.length > 0) {
      const [file = "", ...positional] = rest;
      let source: string;
      try {
        source = decoder.decode(
          context.sys.nuriteo_readfile(AT.AT_FDCWD, searchScript(shell, file), 0, 1 << 26).buf.slice()
        );
      } catch (error) {
        if (!(error instanceof SyscallError)) throw error;
        shell.writeErr(
          `${self}: 0: cannot open ${file}: ${error.errno === ERRNO.ENOENT ? "No such file" : error.errno === ERRNO.EISDIR ? "Is a directory" : "Permission denied"}\n`
        );
        return bash && error.errno === ERRNO.ENOENT ? 127 : 2;
      }
      invocation = { kind: "file", source, arg0: file, scriptName: file, positional, interactive: forceInteractive };
    } else {
      const tty = isatty(context, 0) && isatty(context, 2);
      invocation = {
        kind: "stdin",
        arg0: name,
        scriptName: name,
        positional: rest,
        interactive: forceInteractive || tty
      };
    }
    shell.arg0 = invocation.arg0;
    shell.scriptName = invocation.scriptName;
    shell.state.positional = invocation.positional;
    if (invocation.interactive) {
      shell.options.interactive = true;
      if (invocation.kind === "stdin" && !shell.options.monitor && isatty(context, 0)) shell.options.monitor = true;
      const { interactive } = await import("./interactive.ts");
      return interactive(shell, invocation.source);
    }
    // dash catches SIGINT in `sh -c` and scripts but not when it reads commands from stdin; bash
    // waits for its child in every non-interactive shell, and ignores SIGQUIT itself (not for its children).
    if (bash || invocation.kind !== "stdin") shell.deferInterrupts();
    if (bash && !shell.ignoredOnEntry.includes(SIG.SIGQUIT)) context.signals.ignore(SIG.SIGQUIT);
    return finish(shell, () => runTopLevel(shell, invocation.source ?? readAllFd(context, 0)));
  };
}

function searchScript(shell: Shell, file: string): string {
  if (file.includes("/")) return file;
  try {
    shell.sys.newfstatat(AT.AT_FDCWD, file, 0);
    return file;
  } catch (error) {
    if (!(error instanceof SyscallError)) throw error;
  }
  return shell.resolve(file) ?? file;
}

function isatty(context: ProgramContext, fd: number): boolean {
  try {
    context.sys.ioctl(fd, "TCGETS");
    return true;
  } catch (error) {
    if (error instanceof SyscallError) return false;
    throw error;
  }
}
