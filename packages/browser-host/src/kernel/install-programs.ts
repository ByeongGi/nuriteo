import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { AsyncSys } from "../../../protocol/src/sys/index.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const EEXIST = 17;

/**
 * The bytes of a built-in's placeholder: no `#!`, ELF, or wasm magic, so the kernel resolves it as
 * a `script` image by its own path and the host picks the program.
 */
export const PROGRAM_PLACEHOLDER = new TextEncoder().encode("nuriteo built-in program\n");

async function makeDirectories(sys: AsyncSys, path: string): Promise<void> {
  const parts = path.split("/").filter((part) => part !== "");
  for (let depth = 1; depth < parts.length; depth += 1) {
    try {
      await sys.mkdirat(AT.AT_FDCWD, `/${parts.slice(0, depth).join("/")}`, 0o755);
    } catch (error) {
      if (!(error instanceof SyscallError && error.errno === EEXIST)) throw error;
    }
  }
}

/** Writes an executable placeholder at each path, through the syscalls of a host-driven process. */
export async function installPrograms(sys: AsyncSys, paths: Iterable<string>): Promise<void> {
  for (const path of paths) {
    await makeDirectories(sys, path);
    const fd = await sys.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o755);
    try {
      await sys.write(fd, PROGRAM_PLACEHOLDER);
    } finally {
      await sys.close(fd);
    }
  }
}
