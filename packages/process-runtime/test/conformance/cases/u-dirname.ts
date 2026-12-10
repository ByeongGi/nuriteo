import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "simple", script: "dirname /usr/lib/libc.so" },
  { name: "no-slash", script: "dirname file.txt" },
  { name: "root", script: "dirname /; dirname //; dirname ///" },
  { name: "trailing-slashes", script: "dirname //a//b//" },
  { name: "relative", script: "dirname a/ b/c c/d/" },
  { name: "top-level", script: "dirname /a; dirname //a" },
  { name: "empty", script: "dirname ''" },
  { name: "dot", script: "dirname . .. ./x" },
  { name: "zero", script: "dirname -z a/b c" },
  { name: "missing-operand", script: "dirname; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "dirname -q a; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
