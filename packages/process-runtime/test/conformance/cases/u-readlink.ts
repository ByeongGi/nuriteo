import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "symlink", script: "readlink link dirlink broken" },
  { name: "not-symlink", script: "readlink a.txt; echo status $?" },
  { name: "missing", script: "readlink nope; echo status $?" },
  { name: "verbose-not-symlink", script: "readlink -v a.txt; echo status $?", stderr: "exact" },
  { name: "no-newline", script: "readlink -n link; echo status $?" },
  { name: "no-newline-many", script: "readlink -n link dirlink; echo status $?", stderr: "exact" },
  { name: "canonicalize", script: "readlink -f link dirlink/sub broken a.txt" },
  { name: "canonicalize-missing-parent", script: "readlink -f nope/x; echo status $?" },
  { name: "canonicalize-existing", script: "readlink -e link broken nope; echo status $?" },
  { name: "canonicalize-missing", script: "readlink -m nope/x/../y broken/z" },
  { name: "canonicalize-relative-dot", script: "cd dir && readlink -f ../dirlink/./sub/" },
  { name: "chain", script: "ln -s link l2 && readlink l2 && readlink -f l2" },
  {
    name: "loop",
    script: "ln -s l1 l2 && ln -s l2 l1 && readlink -f l1; echo status $?; readlink -m l1/x; echo status $?"
  },
  { name: "no-operand", script: "readlink; echo status $?", stderr: "exact" },
  { name: "zero", script: "readlink -z link a.txt" },
  { name: "bad-option", script: "readlink -y link; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
