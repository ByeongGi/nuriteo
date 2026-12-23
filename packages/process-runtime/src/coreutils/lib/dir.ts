import { SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../../../protocol/src/sys/index.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

/** `d_type` values: what a directory entry names, when the file system says. */
export const DT = { UNKNOWN: 0, FIFO: 1, CHR: 2, DIR: 4, BLK: 6, REG: 8, LNK: 10, SOCK: 12 } as const;

export type DirEntry = { readonly name: string; readonly type: number };

/** The entries of `path` other than `.` and `..`, in the order the kernel returns them (unsorted, as GNU tools read them). */
export function readDir(sys: Sys, path: string): DirEntry[] {
  const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  const entries: DirEntry[] = [];
  try {
    for (let batch = sys.getdents64(fd, 65_536); batch.length > 0; batch = sys.getdents64(fd, 65_536)) {
      for (const entry of batch)
        if (entry.d_name !== "." && entry.d_name !== "..") entries.push({ name: entry.d_name, type: entry.d_type });
    }
  } finally {
    sys.close(fd);
  }
  return entries;
}

/** `dir/name`, without doubling a trailing slash. */
export function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}
