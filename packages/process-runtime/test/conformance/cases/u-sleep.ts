import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "zero", script: "sleep 0; echo $?" },
  { name: "fraction", script: "sleep 0.01; echo $?" },
  { name: "leading-dot", script: "sleep .01; echo $?" },
  { name: "suffixes", script: "sleep 0.001s 0m 0h 0d; echo $?" },
  { name: "exponent", script: "sleep 1e-3; echo $?" },
  { name: "summed", script: "sleep 0.005 0.005; echo $?" },
  { name: "missing-operand", script: "sleep; echo $?", stderr: "exact" },
  { name: "invalid", script: "sleep x; echo $?", stderr: "exact" },
  { name: "invalid-suffix", script: "sleep 1y; echo $?", stderr: "exact" },
  { name: "invalid-second-operand", script: "sleep 0 abc 0q; echo $?", stderr: "exact" },
  { name: "negative-as-option", script: "sleep -1; echo $?", stderr: "exact" },
  { name: "negative", script: "sleep -- -1; echo $?", stderr: "exact" },
  { name: "empty", script: "sleep ''; echo $?", stderr: "exact" },
  { name: "bad-option", script: "sleep --zzz; echo $?", stderr: "exact" }
];
