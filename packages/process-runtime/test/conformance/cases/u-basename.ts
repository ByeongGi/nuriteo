import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "simple", script: "basename /usr/lib/libc.so" },
  { name: "trailing-slashes", script: "basename /a/b//" },
  { name: "root", script: "basename /; basename //; basename ///" },
  { name: "empty", script: "basename ''; echo status $?" },
  { name: "no-slash", script: "basename file.txt" },
  { name: "suffix", script: "basename /a/file.txt .txt" },
  { name: "suffix-whole-name", script: "basename .txt .txt" },
  { name: "suffix-not-matching", script: "basename file.txt .c" },
  { name: "suffix-after-slash-strip", script: "basename dir/file.txt/ .txt" },
  { name: "multiple", script: "basename -a x/y z/w/ /" },
  { name: "suffix-option", script: "basename -s .txt a.txt dir/b.txt c.js" },
  { name: "suffix-long", script: "basename --suffix=.js dir/x.js" },
  { name: "zero", script: "basename -z a/b c/d" },
  { name: "zero-multiple", script: "basename -az a/b c/d" },
  { name: "spaces", script: "basename 'dir/space name.txt' ' name.txt'" },
  { name: "missing-operand", script: "basename; echo status $?", stderr: "exact" },
  { name: "extra-operand", script: "basename a b c; echo status $?", stderr: "exact" },
  { name: "dash-operand", script: "basename -- -x" },
  { name: "bad-option", script: "basename -q a; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
