import fs from "node:fs";

import type { AsyncFileStore } from "../src/kernel-fs.ts";
import { hostFs } from "./host-fs.ts";

function identity(stats: fs.Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

/** The host filesystem in the helper's shape, for tests that do not need the kernel. */
export const hostFiles: AsyncFileStore = {
  stat: async (path) => hostFs.stat(path),
  lstat: async (path) => hostFs.lstat(path),
  readlink: async (path) => hostFs.readlink(path),
  readText: async (path) => hostFs.readText(path),
  async identity(path) {
    try {
      const stats = fs.statSync(path);
      return stats.isFile() ? identity(stats) : null;
    } catch {
      return null;
    }
  },
  async read(path) {
    try {
      const stats = fs.statSync(path);
      if (!stats.isFile()) return null;
      return { bytes: new Uint8Array(fs.readFileSync(path)), identity: identity(stats) };
    } catch {
      return null;
    }
  }
};
