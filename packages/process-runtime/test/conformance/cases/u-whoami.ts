import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "extra-operand", script: "whoami extra; echo $?", stderr: "exact" },
  { name: "bad-option", script: "whoami -x; echo $?", stderr: "exact" }
];
