import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS, SYSCALL_NUMBERS } from "../../protocol/src/syscall-abi.ts";
import type { SpawnBlock, Sys } from "../../protocol/src/sys/index.ts";

const { access: ACCESS, at: AT, mode: MODE, open: O } = SYSCALL_FLAGS;
const ENOENT = 2;
const EACCES = 13;
const HEAD = 256;
const SPAWN = SYSCALL_NUMBERS.nuriteo_spawn;

/**
 * Where the built-in programs live. The kernel seeds `/` as root's and no host path can write
 * `/bin` or `/usr/bin` yet, so they sit in a directory the user owns. When the kernel seeds them,
 * this becomes `/usr/bin` and `STANDARD_PATHS` goes away.
 */
export const BIN = "/home/user/.local/bin";

export const NODE_PATH = `${BIN}/node`;
export const SH_PATH = `${BIN}/sh`;
export const ENV_PATH = `${BIN}/env`;

/** Paths programs name by convention, each served by a built-in until the kernel seeds it. */
export const STANDARD_PATHS: ReadonlyMap<string, string> = new Map([
  ["/bin/sh", SH_PATH],
  ["/usr/bin/sh", SH_PATH],
  ["/usr/bin/env", ENV_PATH],
  ["/bin/env", ENV_PATH],
  ["/usr/bin/node", NODE_PATH],
  ["/usr/local/bin/node", NODE_PATH]
]);

/** glibc's search path for `execvp` when `PATH` is unset. */
const DEFAULT_PATH = "/bin:/usr/bin";

function errnoOf(error: unknown): number | undefined {
  return error instanceof SyscallError ? error.errno : undefined;
}

function isExecutableFile(sys: Sys, path: string): number {
  try {
    if ((sys.newfstatat(AT.AT_FDCWD, path, 0).st_mode & MODE.S_IFMT) !== MODE.S_IFREG) return EACCES;
    sys.faccessat(AT.AT_FDCWD, path, ACCESS.X_OK);
    return 0;
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === undefined) throw error;
    return errno;
  }
}

/**
 * `execvp`'s lookup: a name with a slash is used as is; otherwise the first executable regular
 * file in `PATH` (empty entries mean the working directory). A standard path the kernel lacks
 * counts as found. Throws `ENOENT`, or `EACCES` when only non-executable matches exist.
 */
export function searchPath(sys: Sys, file: string, path: string | undefined): string {
  if (file === "") throw new SyscallError(SPAWN, ENOENT);
  if (file.includes("/")) return file;
  let denied = false;
  for (const dir of (path ?? DEFAULT_PATH).split(":")) {
    const candidate = `${dir === "" ? "." : dir.replace(/\/+$/, "")}/${file}`;
    const errno = isExecutableFile(sys, candidate);
    if (errno === 0) return candidate;
    if (errno === ENOENT && STANDARD_PATHS.has(candidate)) return candidate;
    if (errno === EACCES) denied = true;
  }
  throw new SyscallError(SPAWN, denied ? EACCES : ENOENT);
}

/** `#!interpreter [arg]` as the kernel reads it, or undefined. */
function shebang(sys: Sys, path: string): { readonly interpreter: string; readonly arg: string | undefined } | undefined {
  let head: Uint8Array;
  try {
    const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
    try {
      head = sys.read(fd, HEAD);
    } finally {
      sys.close(fd);
    }
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return undefined;
  }
  if (head[0] !== 0x23 || head[1] !== 0x21) return undefined;
  const end = head.indexOf(0x0a);
  const line = new TextDecoder().decode(head.subarray(2, end === -1 ? head.byteLength : end)).trim();
  const split = line.search(/[ \t]/);
  if (split === -1) return { interpreter: line, arg: undefined };
  const arg = line.slice(split).trim();
  return { interpreter: line.slice(0, split), arg: arg === "" ? undefined : arg };
}

/**
 * `nuriteo_spawn(AT_FDCWD, path, block)`, standing in for the kernel where it lacks a standard path:
 * a missing `/bin/sh` runs the built-in shell, and a script whose `#!` names a missing standard
 * interpreter runs under its built-in, with the argv the kernel would have built.
 */
export function spawnProgram(sys: Sys, path: string, block: SpawnBlock): number {
  try {
    return sys.nuriteo_spawn(AT.AT_FDCWD, path, block);
  } catch (error) {
    if (errnoOf(error) !== ENOENT) throw error;
    const standard = STANDARD_PATHS.get(path);
    if (standard !== undefined) return sys.nuriteo_spawn(AT.AT_FDCWD, standard, block);
    const script = shebang(sys, path);
    const builtin = script === undefined ? undefined : STANDARD_PATHS.get(script.interpreter);
    if (script === undefined || builtin === undefined) throw error;
    const argv = [script.interpreter, ...(script.arg === undefined ? [] : [script.arg]), path, ...block.argv.slice(1)];
    return sys.nuriteo_spawn(AT.AT_FDCWD, builtin, { ...block, argv });
  }
}
