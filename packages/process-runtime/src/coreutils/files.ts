import type { UtilityTable } from "./registry.ts";

/** This group's utilities by name; each module loads on first use. */
export const FILES_UTILITIES: UtilityTable = {
  basename: async () => (await import("./basename.ts")).default,
  chmod: async () => (await import("./chmod.ts")).default,
  dirname: async () => (await import("./dirname.ts")).default,
  ls: async () => (await import("./ls.ts")).default,
  ln: async () => (await import("./ln.ts")).default,
  mkdir: async () => (await import("./mkdir.ts")).default,
  pwd: async () => (await import("./pwd.ts")).default,
  readlink: async () => (await import("./readlink.ts")).default,
  realpath: async () => (await import("./realpath.ts")).default,
  stat: async () => (await import("./stat.ts")).default,
  rmdir: async () => (await import("./rmdir.ts")).default,
  touch: async () => (await import("./touch.ts")).default
};
