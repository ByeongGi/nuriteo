import { utilityPrograms } from "./coreutils/registry.ts";
import { envProgram } from "./env.ts";
import { BASH_PATH, ENV_PATH, SH_PATH } from "./exec.ts";
import type { Programs } from "./runner.ts";
import { shProgram } from "./shell/main.ts";

/** `extra`, then the core utilities, the shells and `env`; `env` and `exec` run any program of the returned registry in place. */
export function systemPrograms(extra: Programs): Programs {
  const registry = (): Programs => programs;
  const programs: Programs = new Map([
    ...extra,
    ...utilityPrograms(),
    [SH_PATH, shProgram(registry, false)],
    [BASH_PATH, shProgram(registry, true)],
    [ENV_PATH, envProgram(registry)]
  ]);
  return programs;
}
