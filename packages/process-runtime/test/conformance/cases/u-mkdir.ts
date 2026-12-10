import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "one", script: "mkdir x && stat -c '%F %a' x" },
  { name: "many", script: "mkdir x y 'z w' && ls -d x y 'z w'" },
  { name: "exists", script: "mkdir dir; echo status $?", stderr: "exact" },
  { name: "exists-file", script: "mkdir a.txt; echo status $?", stderr: "exact" },
  { name: "missing-parent", script: "mkdir nope/x; echo status $?", stderr: "exact" },
  { name: "parents", script: "mkdir -p a/b/c && ls -R a && stat -c '%a' a a/b a/b/c" },
  { name: "parents-existing", script: "mkdir -p dir dir/sub; echo status $?" },
  { name: "parents-trailing-slash", script: "mkdir -p x/y/ && ls -R x" },
  { name: "parents-through-file", script: "mkdir -p a.txt/x; echo status $?", stderr: "exact" },
  { name: "parents-through-symlink", script: "mkdir -p dirlink/new && ls dir" },
  { name: "parents-dot-dot", script: "mkdir -p x/../y/./z && ls -R x y" },
  { name: "mode-octal", script: "mkdir -m 700 x && stat -c '%a' x" },
  { name: "mode-symbolic", script: "mkdir -m u=rwx,g=rx,o= x && stat -c '%a' x" },
  { name: "mode-relative", script: "mkdir -m a+w x && stat -c '%a' x" },
  { name: "mode-minus", script: "mkdir -m go-rx x && stat -c '%a' x" },
  { name: "mode-sticky", script: "mkdir -m 1777 x && stat -c '%a' x" },
  { name: "mode-parents", script: "mkdir -p -m 700 a/b && stat -c '%a %n' a a/b" },
  { name: "mode-invalid", script: "mkdir -m 999 x; echo status $?", stderr: "exact" },
  { name: "verbose", script: "mkdir -v x y" },
  { name: "verbose-parents", script: "mkdir -pv a/b/c dir/sub/d" },
  { name: "readonly-parent", script: "mkdir ro/x; echo status $?", stderr: "exact" },
  { name: "no-operand", script: "mkdir; echo status $?", stderr: "exact" },
  { name: "dangling-symlink", script: "mkdir broken; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "mkdir -z x; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
