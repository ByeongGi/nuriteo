import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "file", script: "rm a.txt && ls a.txt; echo status $?" },
  { name: "many", script: "rm a.txt b.txt 'space name.txt' && ls" },
  { name: "missing", script: "rm nope; echo status $?", stderr: "exact" },
  { name: "missing-mixed", script: "rm a.txt nope b.txt; echo status $?; ls a.txt b.txt", stderr: "exact" },
  { name: "force-missing", script: "rm -f nope; echo status $?" },
  { name: "force-no-operand", script: "rm -f; echo status $?" },
  { name: "no-operand", script: "rm; echo status $?", stderr: "exact" },
  { name: "dir", script: "rm dir; echo status $?", stderr: "exact" },
  { name: "dir-d-empty", script: "rm -d dir/empty && ls dir" },
  { name: "dir-d-nonempty", script: "rm -d dir; echo status $?", stderr: "exact" },
  { name: "recursive", script: "rm -r dir && ls" },
  { name: "recursive-R", script: "rm -R dir/sub dir/empty && ls -A dir" },
  { name: "recursive-force-missing", script: "rm -rf nope dir; echo status $?; ls" },
  { name: "verbose", script: "rm -v a.txt b.txt" },
  { name: "verbose-recursive-chain", script: "mkdir -p t/u/v && rm -rv t" },
  { name: "verbose-dir-d", script: "rm -dv dir/empty" },
  { name: "symlink", script: "rm link dirlink broken && ls -A && cat a.txt" },
  { name: "symlink-dir-trailing-slash", script: "rm -r dirlink/; echo status $?", stderr: "exact" },
  { name: "readonly-file", script: "chmod 444 a.txt && rm a.txt; echo status $?; ls a.txt", stderr: "exact" },
  { name: "readonly-dir-entry", script: "rm ro/locked.txt; echo status $?", stderr: "exact" },
  { name: "readonly-dir-recursive", script: "rm -rf ro; echo status $?; ls ro", stderr: "exact" },
  { name: "root", script: "rm -rf /; echo status $?", stderr: "exact" },
  { name: "dot", script: "rm -rf .; echo status $?; ls a.txt", stderr: "exact" },
  { name: "dot-dot", script: "cd dir && rm -r ..; echo status $?", stderr: "exact" },
  { name: "dot-slash-dot", script: "rm -r dir/.; echo status $?", stderr: "exact" },
  { name: "dir-dot-trailing", script: "rm -r dir/sub/..; echo status $?", stderr: "exact" },
  { name: "end-of-options", script: "mkdir t && cd t && cp ../a.txt ./-x && rm -- -x && ls -A" },
  { name: "dash-file", script: "mkdir t && cd t && cp ../a.txt ./-x && rm -x; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "rm -z a; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
