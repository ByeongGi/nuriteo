import { SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";
import type { SpawnAction } from "../../../../protocol/src/sys/index.ts";
import { waitStatus } from "../../../../protocol/src/sys/index.ts";
import { searchPath } from "../../exec.ts";
import { errnoOf } from "./errors.ts";
import type { Run } from "./util.ts";

const { at: AT } = SYSCALL_FLAGS;

/** How a command started by `find -exec` or `xargs` ended. */
export type Outcome =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "signaled"; readonly signal: number }
  /** It never ran: `execvp` failed with this errno (ENOENT for 127, anything else for 126). */
  | { readonly kind: "failed"; readonly errno: number };

/** Starts `argv` with the caller's environment after flushing stdout: the child's pid, or how it failed to start. */
export function spawnCommand(
  run: Run,
  argv: readonly string[],
  actions: readonly SpawnAction[] = []
): number | Outcome {
  run.out.flush();
  const { sys } = run;
  try {
    const path = searchPath(sys, argv[0] ?? "", run.env["PATH"]);
    return sys.nuriteo_spawn(AT.AT_FDCWD, path, {
      argv,
      envp: Object.entries(run.env).map(([name, value]) => `${name}=${value}`),
      actions
    });
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === undefined) throw error;
    return { kind: "failed", errno };
  }
}

/** A `wait4` status word as an outcome. */
export function outcomeOf(wstatus: number | null): Outcome {
  if (wstatus === null) throw new Error("wait4 returned no status");
  const status = waitStatus(wstatus);
  if (status.kind === "exited") return { kind: "exited", code: status.code };
  if (status.kind === "signaled") return { kind: "signaled", signal: status.signal };
  throw new Error(`wait4 reported ${status.kind}`);
}

/** Runs `argv`, waits for it, and reports how it ended. */
export function runCommand(run: Run, argv: readonly string[], actions: readonly SpawnAction[] = []): Outcome {
  const pid = spawnCommand(run, argv, actions);
  if (typeof pid !== "number") return pid;
  return outcomeOf(run.sys.wait4(pid, 0).wstatus);
}
