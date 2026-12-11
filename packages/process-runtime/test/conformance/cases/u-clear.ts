import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "xterm-256color", script: "clear -T xterm-256color" },
  { name: "keep-scrollback", script: "clear -x -T xterm-256color" },
  { name: "from-term", script: "env TERM=xterm-256color clear" },
  { name: "xterm", script: "clear -T xterm" },
  { name: "dumb", script: "clear -T dumb; echo $?" },
  { name: "no-term", script: "clear; echo $?", stderr: "exact" },
  { name: "unknown-term", script: "clear -T nosuchterm; echo $?", stderr: "exact" },
  { name: "extra-operand", script: "clear -T xterm foo; echo $?" },
  { name: "bad-option", script: "clear -z; echo $?" }
];
