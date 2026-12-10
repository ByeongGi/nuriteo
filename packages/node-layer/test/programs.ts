import { NODE_PATH } from "../../process-runtime/src/index.ts";
import type { Program, Programs } from "../../process-runtime/src/index.ts";
import { PROGRAMS } from "../../process-runtime/test/programs.ts";

/** Every program the test runner entry registers, by the path its placeholder is installed at. */
export function testPrograms(node: Program): Programs {
  return new Map([...PROGRAMS, [NODE_PATH, node]]);
}

export const PROGRAM_PATHS: readonly string[] = [...PROGRAMS.keys(), NODE_PATH];
