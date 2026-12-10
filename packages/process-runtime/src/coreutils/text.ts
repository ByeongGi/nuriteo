import type { UtilityTable } from "./registry.ts";

/** This group's utilities by name; each module loads on first use. */
export const TEXT_UTILITIES: UtilityTable = {
  cat: async () => (await import("./cat.ts")).default,
  echo: async () => (await import("./echo.ts")).default,
  printf: async () => (await import("./printf.ts")).default,
  test: async () => (await import("./test.ts")).default,
  "[": async () => (await import("./test.ts")).bracket
};
