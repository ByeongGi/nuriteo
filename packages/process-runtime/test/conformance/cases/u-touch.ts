import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "create", script: "touch x && stat -c '%s %a %F' x" },
  { name: "create-many", script: "touch x 'y z' && ls x 'y z'" },
  { name: "no-create", script: "touch -c nope; echo status $?; ls nope", stderr: "exact" },
  { name: "existing-keeps-data", script: "touch a.txt && cat a.txt" },
  { name: "date-iso", script: "touch -d '2020-05-06 07:08:09' a.txt && stat -c '%Y %y' a.txt" },
  { name: "date-iso-t", script: "touch -d 2020-05-06T07:08:09 a.txt && stat -c '%Y' a.txt" },
  { name: "date-iso-zulu", script: "touch -d 2020-05-06T07:08:09Z a.txt && stat -c '%Y' a.txt" },
  { name: "date-iso-offset", script: "touch -d '2020-05-06 07:08:09 +0200' a.txt && stat -c '%Y' a.txt" },
  { name: "date-iso-fraction", script: "touch -d '2020-05-06 07:08:09.25' a.txt && stat -c '%y' a.txt" },
  { name: "date-only", script: "touch -d 2020-05-06 a.txt && stat -c '%Y' a.txt" },
  { name: "date-epoch", script: "touch -d @1000000000 a.txt && stat -c '%Y %y' a.txt" },
  { name: "date-epoch-zero", script: "touch -d @0 a.txt && stat -c '%Y' a.txt" },
  { name: "date-epoch-negative", script: "touch -d @-86400 a.txt && stat -c '%Y' a.txt" },
  { name: "date-epoch-fraction", script: "touch -d @1.5 a.txt && stat -c '%y' a.txt" },
  { name: "date-invalid", script: "touch -d 'not a date' a.txt; echo status $?", stderr: "exact" },
  { name: "date-creates", script: "touch -d @86400 x && stat -c '%Y %s' x" },
  { name: "stamp-full", script: "touch -t 202001020304.05 a.txt && stat -c '%Y' a.txt" },
  { name: "stamp-no-seconds", script: "touch -t 202001020304 a.txt && stat -c '%Y' a.txt" },
  {
    name: "stamp-two-digit-year",
    script: "touch -t 9901020304 a.txt && touch -t 6801020304 b.txt && stat -c '%Y' a.txt b.txt"
  },
  { name: "stamp-invalid", script: "touch -t 2020 a.txt; echo status $?", stderr: "exact" },
  { name: "stamp-invalid-month", script: "touch -t 202013020304 a.txt; echo status $?", stderr: "exact" },
  { name: "reference", script: "touch -r old.txt a.txt && stat -c '%Y %X' a.txt" },
  { name: "reference-missing", script: "touch -r nope a.txt; echo status $?", stderr: "exact" },
  { name: "access-only", script: "touch -a -d @1000 a.txt && stat -c '%X %Y' a.txt" },
  { name: "modify-only", script: "touch -m -d @1000 a.txt && stat -c '%X %Y' a.txt" },
  { name: "reference-modify-only", script: "touch -m -r new.txt a.txt && stat -c '%X %Y' a.txt" },
  { name: "dir", script: "touch -d @5000 dir && stat -c '%Y' dir" },
  { name: "symlink-follows", script: "touch -d @5000 link && stat -c '%Y' a.txt" },
  { name: "broken-symlink-creates", script: "touch broken && stat -c '%F' nowhere" },
  { name: "readonly-dir", script: "touch ro/x; echo status $?", stderr: "exact" },
  { name: "missing-dir", script: "touch nope/x; echo status $?", stderr: "exact" },
  { name: "readonly-file-owner", script: "chmod 444 a.txt && touch -d @7 a.txt && stat -c '%Y' a.txt" },
  { name: "no-operand", script: "touch; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "touch -z x; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
