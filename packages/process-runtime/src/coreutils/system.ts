import type { UtilityTable } from "./registry.ts";

/** This group's utilities by name; each module loads on first use. */
export const SYSTEM_UTILITIES: UtilityTable = {
  true: async () => (await import("./true-false.ts")).trueUtil,
  false: async () => (await import("./true-false.ts")).falseUtil
};
