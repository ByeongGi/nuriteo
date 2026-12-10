import type { UtilityTable } from "./registry.ts";

/** This group's utilities by name; each module loads on first use. */
export const TEXT_UTILITIES: UtilityTable = {
  cat: async () => (await import("./cat.ts")).default,
  echo: async () => (await import("./echo.ts")).default,
  printf: async () => (await import("./printf.ts")).default,
  test: async () => (await import("./test.ts")).default,
  "[": async () => (await import("./test.ts")).bracket,
  head: async () => (await import("./head.ts")).default,
  tail: async () => (await import("./tail.ts")).default,
  wc: async () => (await import("./wc.ts")).default,
  seq: async () => (await import("./seq.ts")).default,
  tr: async () => (await import("./tr.ts")).default,
  cut: async () => (await import("./cut.ts")).default,
  uniq: async () => (await import("./uniq.ts")).default,
  tee: async () => (await import("./tee.ts")).default,
  yes: async () => (await import("./yes.ts")).default,
  sort: async () => (await import("./sort.ts")).default
};
