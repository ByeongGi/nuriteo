import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "default", script: "yes | head -n 3" },
  { name: "strings", script: "yes a b | head -n 2; yes '' | head -n 2; yes -- -n | head -n 1" },
  { name: "volume", script: "yes | head -c 200000 | wc -c; yes abc | head -n 50000 | tail -n 1" },
  { name: "sigpipe-status", script: "yes | head -n 1 > /dev/null; echo done" },
  { name: "help-version", script: "yes --help > /dev/null; echo $?; yes --version > /dev/null; echo $?" },
  { name: "bad-option", script: "yes -x | head -n 1; echo $?", stderr: "exact" }
];
