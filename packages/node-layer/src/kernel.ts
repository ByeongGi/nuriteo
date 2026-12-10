import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { AsyncSys, Path, Sys } from "../../protocol/src/sys/index.ts";

const { open: O, at: AT } = SYSCALL_FLAGS;
/** One frame's worth; the sys wrapper clamps larger requests to the slot's room. */
export const READ_CHUNK = 1 << 20;
/**
 * The first guess for a whole-file read. The transport copies the full requested output length
 * back on every call (kernel-channel copyOutputs), so asking for a frame's worth costs a 1 MiB
 * copy even for a 300-byte file.
 */
export const FIRST_READ = 64 * 1024;

/** One process's view of the kernel: blocking calls on `sync`, the event loop's wait on `park`. */
export type Kernel = {
  readonly sys: Sys;
  readonly park: AsyncSys;
};

function joined(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/**
 * A whole file in one nuriteo_readfile round trip when it fits a frame. A short result means EOF
 * only when it reaches st_size; a larger file, or one whose size the kernel reports as 0 (procfs),
 * continues with pread64 from where the first read stopped.
 */
export function readWholeFile(sys: Sys, path: Path): Uint8Array {
  const first = sys.nuriteo_readfile(AT.AT_FDCWD, path, 0, FIRST_READ);
  const size = first.statbuf.st_size;
  if (first.buf.byteLength === 0 || (size > 0 && first.buf.byteLength >= size)) return first.buf;
  const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
  try {
    const parts = [first.buf];
    for (let offset = first.buf.byteLength; ; ) {
      const part = sys.pread64(fd, size > offset ? Math.min(size - offset, READ_CHUNK) : FIRST_READ, offset);
      if (part.byteLength === 0) break;
      parts.push(part);
      offset += part.byteLength;
    }
    return joined(parts);
  } finally {
    sys.close(fd);
  }
}
