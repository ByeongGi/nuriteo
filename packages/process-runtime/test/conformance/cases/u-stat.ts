import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  {
    name: "format-basic",
    script: "stat -c '%n %s %a %A %F %h' a.txt dir link broken bin.dat empty script.sh ro ro/locked.txt"
  },
  { name: "format-ids", script: "stat -c '%u %g' a.txt dir" },
  { name: "format-times", script: "stat -c '%y|%Y' a.txt old.txt new.txt dir" },
  { name: "format-atime", script: "stat -c '%x|%X' a.txt old.txt" },
  { name: "format-quoted-name", script: "stat -c '%N' a.txt link dirlink broken 'space name.txt'" },
  { name: "format-literal-and-percent", script: "stat -c 'size=%s%%%n' a.txt" },
  { name: "format-unknown-directive", script: "stat -c '%q-%s' a.txt" },
  { name: "format-trailing-percent", script: "stat -c 'x%' a.txt" },
  { name: "format-escape-not-interpreted", script: "stat -c '%n\\t%s' a.txt" },
  { name: "dereference", script: "stat -L -c '%n %F %s %a' link dirlink" },
  { name: "dereference-broken", script: "stat -L -c %F broken; echo status $?", stderr: "exact" },
  { name: "missing", script: "stat nope; echo status $?", stderr: "exact" },
  { name: "missing-format", script: "stat -c %s a.txt nope b.txt; echo status $?", stderr: "exact" },
  { name: "no-operand", script: "stat; echo status $?", stderr: "exact" },
  { name: "dev-null-type", script: "stat -c '%F' /dev/null" },
  { name: "format-long-option", script: "stat --format='%s %n' b.txt" },
  { name: "format-blocks", script: "stat -c '%b %B %s' a.txt bin.dat empty" },
  {
    name: "setuid-sticky",
    script:
      "chmod 4755 script.sh; chmod 1777 dir/empty; chmod 2755 dir/sub; stat -c '%a %A' script.sh dir/empty dir/sub"
  },
  { name: "format-type-modes", script: "chmod 0 a.txt; chmod 7777 b.txt; stat -c '%a %A' a.txt b.txt" },
  { name: "bad-option", script: "stat -z a.txt; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
