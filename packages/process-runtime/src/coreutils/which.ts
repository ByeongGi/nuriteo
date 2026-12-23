import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../../protocol/src/sys/index.ts";
import { errnoOf } from "./lib/errors.ts";
import { utility } from "./lib/util.ts";

const { access: ACCESS, at: AT, mode: MODE } = SYSCALL_FLAGS;

/** Debian's test: an executable regular file, following symlinks. */
function executable(sys: Sys, path: string): boolean {
  try {
    if ((sys.newfstatat(AT.AT_FDCWD, path, 0).st_mode & MODE.S_IFMT) !== MODE.S_IFREG) return false;
    sys.faccessat(AT.AT_FDCWD, path, ACCESS.X_OK);
    return true;
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return false;
  }
}

export default utility({
  name: "which",
  usage: "[-a] COMMAND...",
  summary:
    "Print the path of each COMMAND that a shell would run, searching PATH; an empty PATH entry means the current directory. Exits 1 when any COMMAND is not found.",
  usageStatus: 2,
  options: [{ key: "a", short: "a", help: "print all matching pathnames of each argument" }],
  main(run) {
    const all = run.options.has("a");
    const dirs = (run.env["PATH"] ?? "").split(":").map((dir) => (dir === "" ? "." : dir));
    let missing = run.operands.length === 0;
    for (const name of run.operands) {
      const candidates = name.includes("/") ? [name] : dirs.map((dir) => `${dir}/${name}`);
      let found = false;
      for (const candidate of candidates) {
        if (!executable(run.sys, candidate)) continue;
        run.out.text(`${candidate}\n`);
        found = true;
        if (!all) break;
      }
      if (!found) missing = true;
    }
    return missing ? 1 : 0;
  }
});
