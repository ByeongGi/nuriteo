export const ERRNO = Object.freeze({
  EINTR: 4,
  EIO: 5,
  E2BIG: 7,
  EAGAIN: 11,
  EFAULT: 14,
  EINVAL: 22,
  ENOSYS: 38
});

export class SyscallError extends Error {
  readonly errno: number;
  readonly nr: number;

  constructor(nr: number, errno: number, message = `syscall ${nr} failed with errno ${errno}`) {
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

export class FrameError extends Error {
  readonly errno: number;

  constructor(errno: number, message: string) {
    super(message);
    this.name = "FrameError";
    this.errno = errno;
  }
}
