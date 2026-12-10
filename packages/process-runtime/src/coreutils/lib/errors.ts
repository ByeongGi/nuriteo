import { SyscallError } from "../../../../protocol/src/kernel-channel/index.ts";
import { ERRNO } from "../../../../protocol/src/syscall-abi.ts";

/** glibc's `strerror` for the errnos the kernel returns to file and process tools. */
const STRERROR: Readonly<Record<number, string>> = {
  [ERRNO.EPERM]: "Operation not permitted",
  [ERRNO.ENOENT]: "No such file or directory",
  [ERRNO.ESRCH]: "No such process",
  [ERRNO.EINTR]: "Interrupted system call",
  [ERRNO.EIO]: "Input/output error",
  [ERRNO.ENXIO]: "No such device or address",
  [ERRNO.E2BIG]: "Argument list too long",
  [ERRNO.ENOEXEC]: "Exec format error",
  [ERRNO.EBADF]: "Bad file descriptor",
  [ERRNO.ECHILD]: "No child processes",
  [ERRNO.EAGAIN]: "Resource temporarily unavailable",
  [ERRNO.ENOMEM]: "Cannot allocate memory",
  [ERRNO.EACCES]: "Permission denied",
  [ERRNO.EBUSY]: "Device or resource busy",
  [ERRNO.EEXIST]: "File exists",
  [ERRNO.EXDEV]: "Invalid cross-device link",
  [ERRNO.ENODEV]: "No such device",
  [ERRNO.ENOTDIR]: "Not a directory",
  [ERRNO.EISDIR]: "Is a directory",
  [ERRNO.EINVAL]: "Invalid argument",
  [ERRNO.EMFILE]: "Too many open files",
  [ERRNO.ENOTTY]: "Inappropriate ioctl for device",
  [ERRNO.EFBIG]: "File too large",
  [ERRNO.ENOSPC]: "No space left on device",
  [ERRNO.ESPIPE]: "Illegal seek",
  [ERRNO.EROFS]: "Read-only file system",
  [ERRNO.EMLINK]: "Too many links",
  [ERRNO.EPIPE]: "Broken pipe",
  [ERRNO.ERANGE]: "Numerical result out of range",
  [ERRNO.ENAMETOOLONG]: "File name too long",
  [ERRNO.ENOSYS]: "Function not implemented",
  [ERRNO.ENOTEMPTY]: "Directory not empty",
  [ERRNO.ELOOP]: "Too many levels of symbolic links",
  [ERRNO.EOPNOTSUPP]: "Operation not supported",
  [ERRNO.ENOTSOCK]: "Socket operation on non-socket"
};

export function errnoOf(error: unknown): number | undefined {
  return error instanceof SyscallError ? error.errno : undefined;
}

/** The errno's text; anything that is not a failed syscall is a bug and is rethrown. */
export function strerror(error: unknown): string {
  const errno = errnoOf(error);
  if (errno === undefined) throw error;
  return errnoMessage(errno);
}

/** glibc's text for `errno`. */
export function errnoMessage(errno: number): string {
  return STRERROR[errno] ?? `Unknown error ${errno}`;
}

/** Calls `run`; a failed syscall with errno in `expected` yields that errno instead of throwing. */
export function attempt<T>(run: () => T, ...expected: readonly number[]): T | { readonly errno: number } {
  try {
    return run();
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === undefined || (expected.length > 0 && !expected.includes(errno))) throw error;
    return { errno };
  }
}

/** A failure that ends the utility: its message (already printed or not) and exit status. */
export class UtilExit extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`exit ${status}`);
    this.status = status;
  }
}

const SAFE = /^[A-Za-z0-9_./@%+,:=-]+$/;

/** GNU's `quote`: always single-quoted, shell-escaped as `'\''`. Used in "cannot access 'x'". */
export function quote(name: string): string {
  return `'${name.replaceAll("'", "'\\''")}'`;
}

/** GNU's `quotef`: quoted only when the name holds a character a shell would treat specially. */
export function quotef(name: string): string {
  return name !== "" && SAFE.test(name) ? name : quote(name);
}
