import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "uid", script: "id -u; id -ur; id --user" },
  { name: "gid", script: "id -g; id -gr; id --group" },
  { name: "groups", script: "id -G; id --groups" },
  { name: "root", script: "id root" },
  { name: "root-numeric", script: "id 0" },
  { name: "nobody", script: "id nobody" },
  { name: "root-fields", script: "id -u root; id -un root; id -g root; id -gn root; id -G root; id -Gn root" },
  { name: "nobody-names", script: "id -nG nobody; id --name --group nobody" },
  { name: "no-such-user", script: "id nosuchuser; echo $?", stderr: "exact" },
  { name: "name-alone", script: "id -n; echo $?", stderr: "exact" },
  { name: "real-alone", script: "id -r root; echo $?", stderr: "exact" },
  { name: "two-choices", script: "id -u -g; echo $?", stderr: "exact" },
  { name: "extra-operand", script: "id root nobody; echo $?" },
  { name: "bad-option", script: "id -x; echo $?", stderr: "exact" }
];
