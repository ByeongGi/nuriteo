import type { UtilityTable } from "./registry.ts";

/** This group's utilities by name; each module loads on first use. */
export const TEXT_UTILITIES: UtilityTable = {
  cat: async () => (await import("./cat.ts")).default
};
