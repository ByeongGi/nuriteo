import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "rename", script: "mv a.txt c.txt && cat c.txt && ls a.txt; echo status $?" },
  { name: "into-dir", script: "mv a.txt dir && ls dir" },
  { name: "into-dir-slash", script: "mv a.txt b.txt dir/empty/ && ls dir/empty" },
  { name: "rename-dir", script: "mv dir newdir && ls newdir" },
  { name: "dir-into-dir", script: "mv dir/sub dir/empty && ls -R dir/empty" },
  { name: "overwrite", script: "mv a.txt b.txt && cat b.txt" },
  { name: "overwrite-readonly-file", script: "chmod 444 b.txt && mv a.txt b.txt && cat b.txt" },
  { name: "no-clobber", script: "mv -n a.txt b.txt; echo status $?; cat b.txt a.txt" },
  { name: "force", script: "mv -f a.txt b.txt && cat b.txt" },
  { name: "verbose", script: "mv -v a.txt c.txt && mv -v b.txt c.txt dir/empty" },
  { name: "into-self", script: "mv dir dir/sub; echo status $?", stderr: "exact" },
  { name: "missing", script: "mv nope x; echo status $?", stderr: "exact" },
  { name: "missing-dest", script: "mv a.txt; echo status $?", stderr: "exact" },
  { name: "same-file", script: "mv a.txt a.txt; echo status $?", stderr: "exact" },
  { name: "many-target-not-dir", script: "mv a.txt b.txt c; echo status $?", stderr: "exact" },
  { name: "dir-onto-file", script: "mv dir/sub a.txt; echo status $?", stderr: "exact" },
  { name: "file-onto-dir-T", script: "mv -T a.txt dir/empty; echo status $?", stderr: "exact" },
  { name: "dir-onto-empty-dir-T", script: "mv -T dir/sub dir/empty && ls dir dir/empty" },
  { name: "dir-onto-nonempty-dir-T", script: "mv -T dir/empty dir/sub; echo status $?", stderr: "exact" },
  { name: "target-directory", script: "mv -t dir/empty a.txt b.txt && ls dir/empty" },
  { name: "symlink", script: "mv link x && stat -c '%F %N' x && cat x" },
  { name: "dirlink-trailing-slash", script: "mv dirlink/ x; echo status $?; ls -d x dirlink dir" },
  { name: "broken-symlink", script: "mv broken x && stat -c '%N' x" },
  { name: "readonly-source-dir", script: "mv ro/locked.txt x; echo status $?", stderr: "exact" },
  { name: "readonly-dest-dir", script: "mv a.txt ro; echo status $?", stderr: "exact" },
  { name: "keeps-mtime", script: "mv old.txt x && stat -c '%Y %a' x" },
  { name: "dir-onto-existing-dir-name", script: "mkdir -p t/sub && mv dir/sub t; echo status $?", stderr: "exact" },
  {
    name: "dir-replaces-empty-dir",
    script: "mkdir -p t/sub && mv t/sub dir/empty/ && mkdir t/sub && mv t/sub dir/empty; ls -R dir/empty"
  },
  { name: "no-operands", script: "mv; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "mv -z a b; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
