import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "default", script: "uname" },
  { name: "kernel-name", script: "uname -s; uname --kernel-name" },
  { name: "nodename", script: "uname -n; uname --nodename" },
  { name: "os", script: "uname -o; uname --operating-system" },
  { name: "canonical-order", script: "uname -o -n -s" },
  { name: "cluster", script: "uname -sno" },
  { name: "processor-platform", script: "uname -p -i; uname --processor --hardware-platform" },
  { name: "extra-operand", script: "uname foo; echo $?", stderr: "exact" },
  { name: "bad-option", script: "uname -z; echo $?", stderr: "exact" }
];
