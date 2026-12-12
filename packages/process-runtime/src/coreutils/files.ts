import type { UtilityTable } from "./registry.ts";

/** This group's utilities by name; each module loads on first use. */
export const FILES_UTILITIES: UtilityTable = {
  basename: async () => (await import("./basename.ts")).default,
  chmod: async () => (await import("./chmod.ts")).default,
  cp: async () => (await import("./cp.ts")).default,
  df: async () => (await import("./df.ts")).default,
  dirname: async () => (await import("./dirname.ts")).default,
  du: async () => (await import("./du.ts")).default,
  gunzip: async () => (await import("./gzip.ts")).gunzipProgram,
  gzip: async () => (await import("./gzip.ts")).default,
  ln: async () => (await import("./ln.ts")).default,
  ls: async () => (await import("./ls.ts")).default,
  mkdir: async () => (await import("./mkdir.ts")).default,
  mktemp: async () => (await import("./mktemp.ts")).default,
  mv: async () => (await import("./mv.ts")).default,
  pwd: async () => (await import("./pwd.ts")).default,
  readlink: async () => (await import("./readlink.ts")).default,
  realpath: async () => (await import("./realpath.ts")).default,
  rm: async () => (await import("./rm.ts")).default,
  rmdir: async () => (await import("./rmdir.ts")).default,
  stat: async () => (await import("./stat.ts")).default,
  tar: async () => (await import("./tar.ts")).default,
  touch: async () => (await import("./touch.ts")).default,
  zcat: async () => (await import("./gzip.ts")).zcatProgram
};
