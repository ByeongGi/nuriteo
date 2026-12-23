import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "symbolic", script: "ln -s a.txt l && stat -c '%F %N' l && cat l" },
  { name: "symbolic-dangling", script: "ln -s nowhere-else l && stat -c '%N' l" },
  { name: "hard", script: "ln a.txt h && stat -c '%h %s' a.txt h && cat h" },
  { name: "hard-exists", script: "ln a.txt b.txt; echo status $?", stderr: "exact" },
  { name: "symbolic-exists", script: "ln -s a.txt b.txt; echo status $?", stderr: "exact" },
  { name: "force", script: "ln -f a.txt b.txt && cat b.txt && stat -c %h a.txt" },
  { name: "force-symbolic", script: "ln -sf b.txt link && cat link" },
  { name: "into-dir", script: "ln -s a.txt dir && stat -c '%N' dir/a.txt" },
  { name: "many-into-dir", script: "ln a.txt b.txt dir/empty && ls dir/empty" },
  { name: "through-dirlink", script: "ln -sf dir/x.js dirlink && ls -A dir" },
  { name: "no-dereference", script: "ln -sfn dir/sub dirlink && stat -c '%N' dirlink && ls dir" },
  { name: "no-target-directory", script: "ln -sT a.txt dir/empty; echo status $?", stderr: "exact" },
  { name: "target-directory", script: "ln -t dir/empty a.txt b.txt && ls dir/empty" },
  { name: "verbose", script: "ln -sv a.txt l && ln -v a.txt h" },
  {
    name: "relative",
    script: "ln -sr dir/sub/deep.txt r && ln -sr a.txt dir/sub/r && stat -c '%N' r dir/sub/r && cat dir/sub/r"
  },
  { name: "relative-into-dir", script: "ln -sr a.txt dir/sub && stat -c '%N' dir/sub/a.txt" },
  { name: "hard-dir", script: "ln dir h; echo status $?", stderr: "exact" },
  { name: "hard-missing", script: "ln nope h; echo status $?", stderr: "exact" },
  { name: "hard-symlink", script: "ln link h && stat -c '%F' h" },
  { name: "single-operand", script: "cd dir && ln -s ../a.txt && stat -c '%N' a.txt" },
  { name: "missing-operand", script: "ln; echo status $?", stderr: "exact" },
  { name: "same-file", script: "ln -f a.txt a.txt; echo status $?", stderr: "exact" },
  { name: "readonly-dir", script: "ln -s a.txt ro/l; echo status $?", stderr: "exact" },
  { name: "into-readonly-dir", script: "ln -s a.txt ro; echo status $?; ln a.txt ro; echo status $?", stderr: "exact" },
  { name: "force-onto-dir", script: "ln -sfT a.txt dir/empty; echo status $?", stderr: "exact" },
  { name: "many-target-file", script: "ln a.txt b.txt empty; echo status $?", stderr: "exact" },
  { name: "many-target-not-dir", script: "ln a.txt b.txt c; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "ln -z a b; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
