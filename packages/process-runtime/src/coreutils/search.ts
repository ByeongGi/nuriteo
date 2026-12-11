import type { UtilityTable } from "./registry.ts";

/** This group's utilities by name; each module loads on first use. */
export const SEARCH_UTILITIES: UtilityTable = {
  grep: async () => (await import("./grep.ts")).default,
  sed: async () => (await import("./sed.ts")).default,
  find: async () => (await import("./find.ts")).default,
  xargs: async () => (await import("./xargs.ts")).default,
  cmp: async () => (await import("./cmp.ts")).default,
  diff: async () => (await import("./diff.ts")).default
};
