import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "one", script: "printenv HOME" },
  { name: "several", script: "printenv HOME TZ LC_ALL" },
  { name: "unset", script: "printenv NOPE; echo $?" },
  { name: "some-unset", script: "printenv HOME NOPE TZ; echo $?" },
  { name: "all", script: "env -i A=1 B='two words' printenv" },
  { name: "all-null", script: "env -i A=1 B=2 printenv -0" },
  { name: "named-null", script: "printenv -0 HOME TZ" },
  { name: "null-long", script: "printenv --null TZ" },
  { name: "empty-value", script: "env E= printenv E; echo $?" },
  { name: "name-with-equals", script: "env A=1 printenv A=1; echo $?" },
  { name: "empty-env", script: "env -i printenv; echo $?" },
  { name: "bad-option", script: "printenv -x; echo $?", stderr: "exact" }
];
