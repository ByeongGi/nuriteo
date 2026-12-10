import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS, SYSCALL_NUMBERS } from "../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";

const { access: ACCESS, at: AT, mode: MODE } = SYSCALL_FLAGS;
const ENOENT = 2;
const EACCES = 13;
const SPAWN = SYSCALL_NUMBERS.nuriteo_spawn;

/** Where the built-in programs live; the kernel seeds `/bin` and `/usr/bin` and installs a placeholder at each. */
export const BIN = "/bin";

export const NODE_PATH = `${BIN}/node`;
export const SH_PATH = `${BIN}/sh`;
export const BASH_PATH = `${BIN}/bash`;
export const ENV_PATH = "/usr/bin/env";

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
 * file in `PATH` (empty entries mean the working directory). Throws `ENOENT`, or `EACCES` when
 * only non-executable matches exist.
 */
export function searchPath(sys: Sys, file: string, path: string | undefined): string {
  if (file === "") throw new SyscallError(SPAWN, ENOENT);
  if (file.includes("/")) return file;
  let denied = false;
  for (const dir of (path ?? DEFAULT_PATH).split(":")) {
    const candidate = `${dir === "" ? "." : dir.replace(/\/+$/, "")}/${file}`;
    const errno = isExecutableFile(sys, candidate);
    if (errno === 0) return candidate;
    if (errno === EACCES) denied = true;
  }
  throw new SyscallError(SPAWN, denied ? EACCES : ENOENT);
}
