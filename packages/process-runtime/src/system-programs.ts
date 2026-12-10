import { utilityPrograms } from "./coreutils/registry.ts";
import { envProgram } from "./env.ts";
import { ENV_PATH, SH_PATH } from "./exec.ts";
import type { Programs } from "./runner.ts";
import { sh } from "./sh.ts";

/** `extra`, then the core utilities, the shell and `env`; `env` execs into any program of the returned registry. */
export function systemPrograms(extra: Programs): Programs {
  const programs: Programs = new Map([...extra, ...utilityPrograms(), [SH_PATH, sh], [ENV_PATH, envProgram(() => programs)]]);
  return programs;
}
