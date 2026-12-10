import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "plain", script: "env pwd" },
  { name: "physical-through-symlink", script: "cd dirlink && env pwd" },
  { name: "logical-through-symlink", script: "cd dirlink && env pwd -L" },
  { name: "physical-option", script: "cd dirlink && env pwd -P" },
  { name: "last-wins", script: "cd dirlink && env pwd -P -L && env pwd -L -P" },
  { name: "logical-bad-pwd", script: "cd dir && PWD=/nonexistent env pwd -L" },
  { name: "logical-relative-pwd", script: "cd dir && PWD=dir env pwd -L" },
  { name: "logical-dot-dot-pwd", script: "cd dir/sub && PWD=/tmp/../tmp env pwd -L" },
  { name: "logical-explicit-pwd", script: "cd dir && PWD=/tmp/t/u-pwd.logical-explicit-pwd/dirlink env pwd -L" },
  { name: "logical-explicit-pwd-physical", script: "cd dir && PWD=/tmp/t/u-pwd.logical-explicit-pwd-physical/dirlink env pwd" },
  { name: "extra-operand", script: "env pwd x; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "env pwd -z; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {
  "logical-through-symlink": "the kernel shell's cd sets PWD to the physical directory and does not export it; dash keeps the logical path (the shell rewrite owns cd)",
  "last-wins": "the kernel shell's cd sets PWD to the physical directory and does not export it; dash keeps the logical path (the shell rewrite owns cd)"
};
