import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { ERRNO } from "../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";
import { waitStatus } from "../../protocol/src/sys/index.ts";
import { searchPath, spawnProgram, STANDARD_PATHS } from "./exec.ts";
import type { Program, ProgramContext, Programs } from "./runner.ts";

/** coreutils' statuses: 125 for env's own failure, 126 found but not runnable, 127 not found. */
const FAILED = 125;
const NOT_EXECUTABLE = 126;
const NOT_FOUND = 127;
const SIGNALED = 128;

const ERRNO_TEXT: Readonly<Record<number, string>> = {
  [ERRNO.ENOENT]: "No such file or directory",
  [ERRNO.EACCES]: "Permission denied",
  [ERRNO.ENOEXEC]: "Exec format error"
};

const encoder = new TextEncoder();

function writeAll(sys: Sys, fd: number, text: string): void {
  let bytes = encoder.encode(text);
  while (bytes.byteLength > 0) bytes = bytes.subarray(sys.write(fd, bytes));
}

type Request = { readonly env: Readonly<Record<string, string>>; readonly command: readonly string[] };

function request(argv: readonly string[], inherited: Readonly<Record<string, string>>): Request | string {
  let env: Record<string, string> = { ...inherited };
  let at = 1;
  for (; at < argv.length; at += 1) {
    const arg = argv[at] ?? "";
    if (arg === "-i" || arg === "-") env = {};
    else if (arg === "--") {
      at += 1;
      break;
    } else if (arg.startsWith("-")) return `invalid option ${arg}`;
    else break;
  }
  for (; at < argv.length; at += 1) {
    const arg = argv[at] ?? "";
    const eq = arg.indexOf("=");
    if (eq <= 0) break;
    env[arg.slice(0, eq)] = arg.slice(eq + 1);
  }
  return { env, command: argv.slice(at) };
}

/**
 * `env [-i] [NAME=VALUE]... [command [args...]]`. With no command it prints the environment.
 * A command the registry has runs in this process, as an exec would: same pid and descriptors,
 * new argv and environment. Anything else is spawned, and env ends as it ended.
 */
export function envProgram(programs: () => Programs): Program {
  return (context: ProgramContext) => {
    const { sys } = context;
    const parsed = request(context.argv, context.env);
    if (typeof parsed === "string") {
      writeAll(sys, 2, `env: ${parsed}\n`);
      return FAILED;
    }
    const { env, command } = parsed;
    const [file] = command;
    if (file === undefined) {
      writeAll(sys, 1, Object.entries(env).map(([name, value]) => `${name}=${value}\n`).join(""));
      return 0;
    }
    const envp = Object.entries(env).map(([name, value]) => `${name}=${value}`);
    let target: Target;
    try {
      target = start(sys, programs(), command, envp, env["PATH"]);
    } catch (error) {
      const text = error instanceof SyscallError ? ERRNO_TEXT[error.errno] : undefined;
      if (text === undefined) throw error;
      writeAll(sys, 2, `env: '${file}': ${text}\n`);
      return (error as SyscallError).errno === ERRNO.ENOENT ? NOT_FOUND : NOT_EXECUTABLE;
    }
    if (target.kind === "program") return target.program({ ...context, argv: command, env, image: { ...context.image, path: target.path, argv: command, envp } });
    const { wstatus } = sys.wait4(target.pid, 0);
    if (wstatus === null) throw new Error(`wait4 ${target.pid} returned no status`);
    const status = waitStatus(wstatus);
    if (status.kind === "exited") return status.code;
    if (status.kind !== "signaled") throw new Error(`env's child reported ${status.kind}`);
    context.signals.reset(status.signal);
    sys.kill(sys.getpid(), status.signal);
    return SIGNALED + status.signal;
  };
}

/** A registered program to run in this process, or a spawned child. */
type Target = { readonly kind: "program"; readonly program: Program; readonly path: string } | { readonly kind: "child"; readonly pid: number };

/** Resolves `command[0]` as `execvp` would; throws the lookup's or the spawn's `SyscallError`. */
function start(sys: Sys, programs: Programs, command: readonly string[], envp: readonly string[], path: string | undefined): Target {
  const found = searchPath(sys, command[0] ?? "", path);
  const image = STANDARD_PATHS.get(found) ?? found;
  const program = programs.get(image);
  if (program !== undefined) return { kind: "program", program, path: image };
  return { kind: "child", pid: spawnProgram(sys, found, { argv: command, envp }) };
}
