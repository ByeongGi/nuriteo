import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "files", script: "cat a.txt b.txt" },
  { name: "stdin-dash", script: "cat a.txt - noeol.txt", stdin: "from stdin\n" },
  { name: "binary", script: "cat bin.dat" },
  { name: "missing", script: "cat a.txt nope b.txt; echo status $?", stderr: "exact" },
  { name: "directory", script: "cat dir; echo $?" },
  { name: "number", script: "cat -n a.txt noeol.txt" },
  { name: "number-nonblank-squeeze", script: "cat -bs", stdin: "a\n\n\n\nb\n\nc\n" },
  { name: "show-all", script: "cat -A tabs.txt crlf.txt" },
  { name: "show-nonprinting", script: "cat -v bin.dat" },
  { name: "show-ends-tabs", script: "cat -ET tabs.txt" },
  { name: "bad-option", script: "cat -z a.txt; echo $?", stderr: "exact" },
  { name: "bad-long-option", script: "cat --zzz a.txt; echo $?", stderr: "exact" }
];
