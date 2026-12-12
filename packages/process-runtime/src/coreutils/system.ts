import type { UtilityTable } from "./registry.ts";

/** This group's utilities by name; each module loads on first use. */
export const SYSTEM_UTILITIES: UtilityTable = {
  true: async () => (await import("./true-false.ts")).trueUtil,
  false: async () => (await import("./true-false.ts")).falseUtil,
  printenv: async () => (await import("./printenv.ts")).default,
  which: async () => (await import("./which.ts")).default,
  sleep: async () => (await import("./sleep.ts")).default,
  date: async () => (await import("./date.ts")).default,
  uname: async () => (await import("./uname.ts")).default,
  id: async () => (await import("./id.ts")).default,
  whoami: async () => (await import("./whoami.ts")).default,
  hostname: async () => (await import("./hostname.ts")).default,
  nproc: async () => (await import("./nproc.ts")).default,
  clear: async () => (await import("./clear.ts")).default,
  tput: async () => (await import("./tput.ts")).default,
  stty: async () => (await import("./stty.ts")).default,
  kill: async () => (await import("./kill.ts")).default,
  ps: async () => (await import("./ps.ts")).default,
  md5sum: async () => (await import("./sums.ts")).md5sum,
  sha1sum: async () => (await import("./sums.ts")).sha1sum,
  sha256sum: async () => (await import("./sums.ts")).sha256sum
};
