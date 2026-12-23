import type { Program } from "../runner.ts";
import { FILES_UTILITIES } from "./files.ts";
import { SEARCH_UTILITIES } from "./search.ts";
import { SYSTEM_UTILITIES } from "./system.ts";
import { TEXT_UTILITIES } from "./text.ts";

/** A utility's module, loaded on first use so a worker pays only for the programs it runs. */
export type UtilityTable = Readonly<Record<string, () => Promise<Program>>>;

export const UTILITIES: UtilityTable = {
  ...FILES_UTILITIES,
  ...SEARCH_UTILITIES,
  ...TEXT_UTILITIES,
  ...SYSTEM_UTILITIES
};

/** Where each utility is installed: both directories, as a merged-/usr Debian resolves either. */
export const UTILITY_DIRS = ["/usr/bin", "/bin"] as const;

const loaded = new Map<string, Program>();

/** The program for `name`, loading its module if this process has not yet. */
export async function loadUtility(name: string): Promise<Program | undefined> {
  const ready = loaded.get(name);
  if (ready !== undefined) return ready;
  const load = UTILITIES[name];
  if (load === undefined) return undefined;
  const program = await load();
  loaded.set(name, program);
  return program;
}

/** The program of `name` if its module is already loaded; lets a caller skip an await. */
export function loadedUtility(name: string): Program | undefined {
  return loaded.get(name);
}

/** Every utility at each of its paths, each a program that loads its module when it starts. */
export function utilityPrograms(): Map<string, Program> {
  const programs = new Map<string, Program>();
  for (const name of Object.keys(UTILITIES)) {
    const program: Program = async (context) => ((await loadUtility(name)) as Program)(context);
    for (const dir of UTILITY_DIRS) programs.set(`${dir}/${name}`, program);
  }
  return programs;
}
