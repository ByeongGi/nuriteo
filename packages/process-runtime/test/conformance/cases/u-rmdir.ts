import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "empty", script: "rmdir dir/empty && ls dir" },
  { name: "not-empty", script: "rmdir dir; echo status $?", stderr: "exact" },
  { name: "ignore-non-empty", script: "rmdir --ignore-fail-on-non-empty dir dir/empty; echo status $?; ls dir" },
  { name: "missing", script: "rmdir nope; echo status $?", stderr: "exact" },
  { name: "file", script: "rmdir a.txt; echo status $?", stderr: "exact" },
  { name: "symlink-to-dir", script: "rmdir dirlink; echo status $?", stderr: "exact" },
  { name: "parents", script: "mkdir -p a/b/c && rmdir -p a/b/c && ls a; echo status $?" },
  { name: "parents-verbose", script: "mkdir -p a/b/c && rmdir -pv a/b/c" },
  { name: "parents-stops-at-non-empty", script: "rmdir -p dir/empty; echo status $?; ls -d dir", stderr: "exact" },
  { name: "parents-ignore", script: "rmdir -p --ignore-fail-on-non-empty dir/empty; echo status $?; ls dir" },
  { name: "parents-trailing-slash", script: "mkdir -p a/b && rmdir -p a/b/; echo status $?; ls a" },
  { name: "verbose", script: "rmdir -v dir/empty" },
  { name: "dot", script: "cd dir/empty && rmdir .; echo status $?", stderr: "exact" },
  {
    name: "readonly-parent",
    script: "mkdir -p t/u && chmod 555 t && rmdir t/u; echo status $?; chmod 755 t",
    stderr: "exact"
  },
  { name: "no-operand", script: "rmdir; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "rmdir -z x; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
