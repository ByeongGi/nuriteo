import { ERRNO, SYSCALL_NUMBERS } from "../syscall-abi.ts";

export { ERRNO };

const ERRNO_NAMES: ReadonlyMap<number, string> = new Map(Object.entries(ERRNO).map(([name, value]) => [value, name]));
const SYSCALL_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(SYSCALL_NUMBERS).map(([name, nr]) => [nr, name])
);

function syscallName(nr: number): string {
  return SYSCALL_NAMES.get(nr) ?? `syscall ${nr}`;
}

function errnoName(errno: number): string {
  return ERRNO_NAMES.get(errno) ?? "errno";
}

export class SyscallError extends Error {
  readonly errno: number;
  readonly nr: number;

  constructor(nr: number, errno: number, message = `${syscallName(nr)} failed: ${errnoName(errno)} (${errno})`) {
    super(message);
    this.name = "SyscallError";
    this.nr = nr;
    this.errno = errno;
  }
}

export class KernelDiedError extends SyscallError {
  constructor(nr: number) {
    super(nr, ERRNO.EIO, `kernel died during syscall ${nr}`);
    this.name = "KernelDiedError";
  }
}

/**
 * The kernel closed this channel: its task's process exited or was killed, or the host released
 * the client. The kernel lives on; only this task is gone.
 */
export class ChannelClosedError extends SyscallError {
  constructor(nr: number) {
    super(nr, ERRNO.ESRCH, `the kernel closed this channel during syscall ${nr}: its task is gone`);
    this.name = "ChannelClosedError";
  }
}

export class FrameError extends Error {
  readonly errno: number;

  constructor(errno: number, message: string) {
    super(message);
    this.name = "FrameError";
    this.errno = errno;
  }
}
