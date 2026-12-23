/** Pathname expansion (XCU 2.6.6) against the kernel's file system. */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../../protocol/src/sys/index.ts";
import { fnmatch, globUnescape, hasMagic } from "./pattern.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;

function entries(sys: Sys, dir: string): string[] {
  let fd: number;
  try {
    fd = sys.openat(AT.AT_FDCWD, dir === "" ? "." : dir, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  } catch (error) {
    if (error instanceof SyscallError) return [];
    throw error;
  }
  const names: string[] = [];
  try {
    for (let batch = sys.getdents64(fd, 65_536); batch.length > 0; batch = sys.getdents64(fd, 65_536))
      for (const entry of batch) names.push(entry.d_name);
  } finally {
    sys.close(fd);
  }
  return names;
}

function exists(sys: Sys, path: string, directory: boolean): boolean {
  try {
    const mode = sys.newfstatat(AT.AT_FDCWD, path, directory ? 0 : AT.AT_SYMLINK_NOFOLLOW).st_mode;
    return !directory || (mode & S_IFMT) === S_IFDIR;
  } catch (error) {
    if (error instanceof SyscallError) return false;
    throw error;
  }
}

/** The sorted paths `pattern` (quoted characters backslash-escaped) matches; empty when none. */
export function glob(sys: Sys, pattern: string, bangOnly = false): string[] {
  const absolute = pattern.startsWith("/");
  const components = pattern.split("/");
  if (absolute) components.shift();
  const trailingSlash = components.at(-1) === "";
  if (trailingSlash) components.pop();
  let paths = [absolute ? "/" : ""];
  let checked = true;
  for (const [index, component] of components.entries()) {
    const last = index === components.length - 1;
    const join = (base: string, name: string): string =>
      base === "" ? name : base.endsWith("/") ? `${base}${name}` : `${base}/${name}`;
    if (!hasMagic(component)) {
      const name = globUnescape(component);
      paths = paths.map((base) => join(base, name));
      checked = false;
      continue;
    }
    const next: string[] = [];
    for (const base of paths) {
      if (!checked && base !== "" && base !== "/" && !exists(sys, base, true)) continue;
      for (const name of entries(sys, base)) {
        if (!fnmatch(component, name, { period: true, bangOnly })) continue;
        const path = join(base, name);
        if ((!last || trailingSlash) && !exists(sys, path, true)) continue;
        next.push(path);
      }
    }
    paths = next;
    checked = true;
    if (paths.length === 0) return [];
  }
  if (!checked) paths = paths.filter((path) => exists(sys, path, trailingSlash));
  if (trailingSlash) paths = paths.map((path) => `${path}/`);
  return paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
