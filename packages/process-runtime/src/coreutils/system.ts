import type { UtilityTable } from "./registry.ts";

/** This group's utilities by name; each module loads on first use. */
export const SYSTEM_UTILITIES: UtilityTable = {
  true: async () => (await import("./true-false.ts")).trueUtil,
  false: async () => (await import("./true-false.ts")).falseUtil,
  md5sum: async () => (await import("./sums.ts")).md5sum,
  sha1sum: async () => (await import("./sums.ts")).sha1sum,
  sha256sum: async () => (await import("./sums.ts")).sha256sum
};
