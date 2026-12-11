import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "ignore-all", script: "nproc --ignore 1000; nproc --all --ignore=999" },
  { name: "ignore-invalid", script: "nproc --ignore x; echo $?", stderr: "exact" },
  { name: "ignore-negative", script: "nproc --ignore -1; echo $?", stderr: "exact" },
  { name: "extra-operand", script: "nproc 2; echo $?", stderr: "exact" },
  { name: "bad-option", script: "nproc -x; echo $?", stderr: "exact" }
];
