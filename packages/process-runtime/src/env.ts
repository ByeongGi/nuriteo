import { ERRNO, SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";
import { waitStatus } from "../../protocol/src/sys/index.ts";
import { UsageError } from "./coreutils/lib/args.ts";
import { errnoOf, quote, strerror } from "./coreutils/lib/errors.ts";
import { utility } from "./coreutils/lib/util.ts";
import type { Run } from "./coreutils/lib/util.ts";
import { searchPath } from "./exec.ts";
import type { Program, Programs } from "./runner.ts";

const { at: AT } = SYSCALL_FLAGS;

/** coreutils' statuses: 125 for env's own failure, 126 found but not runnable, 127 not found. */
const FAILED = 125;
const NOT_EXECUTABLE = 126;
const NOT_FOUND = 127;
const SIGNALED = 128;

const SPACE = " \t\n\v\f\r";
const ESCAPES: Readonly<Record<string, string>> = {
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  '"': '"',
  "'": "'",
  $: "$",
  "#": "#"
};

/**
 * `-S STRING` as GNU env splits it, so that `#!/usr/bin/env -S node --flag` works: whitespace
 * separates words; single quotes keep everything but `\\` and `\'`; double quotes and bare words
 * take backslash escapes, where `\_` is a space inside quotes and a separator outside, and `\c`
 * ends the string; `#` starting a word begins a comment; `${NAME}` expands from the environment.
 */
export function splitString(text: string, env: Readonly<Record<string, string>>): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  const fail = (message: string): never => {
    throw new UsageError(message, false);
  };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] as string;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else if (char === "\\" && (text[at + 1] === "\\" || text[at + 1] === "'")) word += text[(at += 1)] as string;
      else word += char;
      continue;
    }
    if (quote === undefined && SPACE.includes(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
      continue;
    }
    if (quote === undefined && char === "#" && word === undefined) break;
    if (char === "'" || char === '"') {
      if (quote === char) quote = undefined;
      else if (quote === undefined) {
        quote = char;
        word ??= "";
      } else word = (word ?? "") + char;
      continue;
    }
    if (char === "$") {
      const close = text.indexOf("}", at);
      const name = text[at + 1] === "{" && close !== -1 ? text.slice(at + 2, close) : "";
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
        fail(`only \${VARNAME} expansion is supported, error at: ${text.slice(at)}`);
      word = (word ?? "") + (env[name] ?? "");
      at = close;
      continue;
    }
    if (char === "\\") {
      const next = text[(at += 1)];
      if (next === "c" && quote === undefined) break;
      if (next === "_") {
        if (quote === '"') word = `${word ?? ""} `;
        else {
          if (word !== undefined) words.push(word);
          word = undefined;
        }
        continue;
      }
      const escaped = next === undefined ? undefined : ESCAPES[next];
      if (escaped === undefined) fail(`invalid sequence '\\${next ?? ""}' in -S`);
      word = (word ?? "") + escaped;
      continue;
    }
    word = (word ?? "") + char;
  }
  if (quote !== undefined) fail("no terminating quote in -S string");
  if (word !== undefined) words.push(word);
  return words;
}

/** The environment and command `env`'s arguments describe. */
function request(run: Run): { readonly env: Record<string, string>; readonly command: readonly string[] } {
  const { options } = run;
  let operands = run.operands;
  let env: Record<string, string> = { ...run.env };
  if (options.has("i") || operands[0] === "-") env = {};
  if (operands[0] === "-") operands = operands.slice(1);
  for (const name of options.values("u")) {
    if (name === "" || name.includes("=")) run.fail(`cannot unset ${quote(name)}: Invalid argument`, FAILED);
    delete env[name];
  }
  let at = 0;
  for (; at < operands.length; at += 1) {
    const arg = operands[at] as string;
    const eq = arg.indexOf("=");
    if (eq <= 0) break;
    env[arg.slice(0, eq)] = arg.slice(eq + 1);
  }
  return { env, command: operands.slice(at) };
}

/** A registered program to run in this process, or a spawned child. */
type Target =
  | { readonly kind: "program"; readonly program: Program; readonly path: string }
  | { readonly kind: "child"; readonly pid: number };

/** Resolves `command[0]` as `execvp` would; throws the lookup's or the spawn's `SyscallError`. */
function start(
  sys: Sys,
  programs: Programs,
  command: readonly string[],
  envp: readonly string[],
  path: string | undefined
): Target {
  const found = searchPath(sys, command[0] ?? "", path);
  const program = programs.get(found);
  if (program !== undefined) return { kind: "program", program, path: found };
  return { kind: "child", pid: sys.nuriteo_spawn(AT.AT_FDCWD, found, { argv: command, envp }) };
}

/**
 * `env [OPTION]... [-] [NAME=VALUE]... [COMMAND [ARG]...]`. With no command it prints the
 * environment. A command the registry has runs in this process, as an exec would: same pid and
 * descriptors, new argv and environment. Anything else is spawned, and env ends as it ended.
 */
export function envProgram(programs: () => Programs): Program {
  let environment: Readonly<Record<string, string>> = {};
  const program = utility({
    name: "env",
    usage: "[OPTION]... [-] [NAME=VALUE]... [COMMAND [ARG]...]",
    summary:
      "Set each NAME to VALUE in the environment and run COMMAND; with no COMMAND, print the resulting environment.",
    usageStatus: FAILED,
    stopAtOperand: true,
    split: { key: "S", words: (value) => splitString(value, environment) },
    options: [
      {
        key: "i",
        short: "i",
        long: "ignore-environment",
        help: "start with an empty environment (a lone - operand does the same)"
      },
      { key: "0", short: "0", long: "null", help: "end each output line with NUL, not newline" },
      {
        key: "u",
        short: "u",
        long: "unset",
        arg: "required",
        value: "NAME",
        help: "remove variable from the environment"
      },
      { key: "C", short: "C", long: "chdir", arg: "required", value: "DIR", help: "change working directory to DIR" },
      {
        key: "S",
        short: "S",
        long: "split-string",
        arg: "required",
        value: "S",
        help: "process and split S into separate arguments; used to pass multiple arguments on shebang lines"
      }
    ],
    main(run) {
      const { sys, options } = run;
      const { env, command } = request(run);
      const [file] = command;
      if (file === undefined) {
        if (options.has("C")) run.usage("must specify command with --chdir (-C)");
        const end = options.has("0") ? "\0" : "\n";
        run.out.text(
          Object.entries(env)
            .map(([name, value]) => `${name}=${value}${end}`)
            .join("")
        );
        return 0;
      }
      if (options.has("0")) run.usage("cannot specify --null (-0) with command");
      const dir = options.value("C");
      if (dir !== undefined) {
        try {
          sys.chdir(dir);
        } catch (error) {
          run.fail(`cannot change directory to ${quote(dir)}: ${strerror(error)}`, FAILED);
        }
      }
      const envp = Object.entries(env).map(([name, value]) => `${name}=${value}`);
      let target: Target;
      try {
        target = start(sys, programs(), command, envp, env["PATH"]);
      } catch (error) {
        const errno = errnoOf(error);
        run.error(`${quote(file)}: ${strerror(error)}`);
        return errno === ERRNO.ENOENT ? NOT_FOUND : NOT_EXECUTABLE;
      }
      run.out.flush();
      const { context } = run;
      if (target.kind === "program")
        return target.program({
          ...context,
          argv: command,
          env,
          image: { ...context.image, path: target.path, argv: command, envp }
        });
      const { wstatus } = sys.wait4(target.pid, 0);
      if (wstatus === null) throw new Error(`wait4 ${target.pid} returned no status`);
      const status = waitStatus(wstatus);
      if (status.kind === "exited") return status.code;
      if (status.kind !== "signaled") throw new Error(`env's child reported ${status.kind}`);
      context.signals.reset(status.signal);
      sys.kill(sys.getpid(), status.signal);
      return SIGNALED + status.signal;
    }
  });
  return (context) => {
    environment = context.env;
    return program(context);
  };
}
