import fs from "node:fs";

import type { SyncFs } from "../src/fs.ts";

/** The host filesystem as the resolver sees a kernel's: missing or unreachable paths are null. */
export const hostFs: SyncFs = {
  stat(path) {
    try {
      return fs.statSync(path).isDirectory() ? "directory" : "file";
    } catch {
      return null;
    }
  },
  lstat(path) {
    try {
      const stats = fs.lstatSync(path);
      return stats.isSymbolicLink() ? "symlink" : stats.isDirectory() ? "directory" : "file";
    } catch {
      return null;
    }
  },
  readlink(path) {
    try {
      return fs.readlinkSync(path);
    } catch {
      return null;
    }
  },
  readText(path) {
    try {
      return fs.readFileSync(path, "utf8");
    } catch (error) {
      const { code, errno } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR" || code === undefined) return null;
      return { code, errno: Math.abs(errno ?? 0) };
    }
  }
};
