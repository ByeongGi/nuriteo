import { NODE_PATH, systemPrograms } from "../../process-runtime/src/index.ts";
import type { Program, Programs } from "../../process-runtime/src/index.ts";
import { PROGRAMS } from "../../process-runtime/test/programs.ts";

/** Every program the test runner entry registers, by the path its placeholder is installed at; `env` can exec into any of them. */
export function testPrograms(node: Program): Programs {
  return systemPrograms(new Map([...PROGRAMS, [NODE_PATH, node]]));
}

export const PROGRAM_PATHS: readonly string[] = [...PROGRAMS.keys(), NODE_PATH];
