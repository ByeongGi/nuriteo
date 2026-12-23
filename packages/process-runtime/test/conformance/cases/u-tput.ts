import type { Case } from "../cases.ts";

const T = "tput -T xterm-256color";
const CAPS = [
  "cols",
  "lines",
  "colors",
  "clear",
  "bold",
  "sgr0",
  "smso",
  "rmso",
  "el",
  "ed",
  "civis",
  "cnorm",
  "smcup",
  "rmcup",
  "smul",
  "rmul",
  "rev",
  "dim",
  "sitm",
  "ritm",
  "home",
  "cuu1",
  "cud1",
  "cuf1",
  "cub1",
  "sc",
  "rc",
  "it",
  "op",
  "bel",
  "cr",
  "ind",
  "smam",
  "rmam",
  "blink",
  "invis",
  "el1",
  "longname"
];

export const CASES: readonly Case[] = [
  ...CAPS.map((cap) => ({ name: `cap-${cap}`, script: `${T} ${cap}; echo " status $?"` })),
  { name: "setaf", script: `${T} setaf 1; ${T} setaf 9; ${T} setaf 100; ${T} setaf 255; ${T} setaf 0` },
  { name: "setab", script: `${T} setab 2; ${T} setab 15; ${T} setab 200` },
  { name: "setaf-xterm", script: "tput -T xterm setaf 3; tput -T xterm setab 5; tput -T xterm colors" },
  { name: "cup", script: `${T} cup 0 0; ${T} cup 5 10; ${T} cup 23 79` },
  {
    name: "cursor-moves",
    script: `${T} cuu 3; ${T} cud 2; ${T} cuf 4; ${T} cub 5; ${T} hpa 7; ${T} vpa 8; ${T} ech 2; ${T} dch 3; ${T} ich 4; ${T} il 2; ${T} dl 3`
  },
  { name: "cup-missing-args", script: `${T} cup 5; echo " status $?"` },
  { name: "clear-x", script: `tput -x -T xterm-256color clear` },
  { name: "from-term", script: "env TERM=xterm-256color tput bold" },
  { name: "columns-env", script: `env COLUMNS=100 LINES=40 ${T} cols; env COLUMNS=100 LINES=40 ${T} lines` },
  {
    name: "columns-env-without-T",
    script:
      "env TERM=xterm-256color COLUMNS=100 LINES=40 tput cols; env TERM=xterm-256color COLUMNS=100 LINES=40 tput lines"
  },
  { name: "boolean-caps", script: `${T} am; echo $?; ${T} hc; echo $?` },
  {
    name: "absent-string",
    script: `${T} flash; echo $?; tput -T dumb bold; echo $?; tput -T dumb cols; tput -T dumb colors; echo $?`
  },
  { name: "unknown-cap", script: `${T} nosuchcap; echo $?`, stderr: "exact" },
  { name: "no-term", script: "tput cols; echo $?", stderr: "exact" },
  { name: "unknown-term", script: "tput -T nosuchterm cols; echo $?", stderr: "exact" },
  { name: "no-cap", script: `${T}; echo $?` },
  { name: "bad-option", script: "tput -z; echo $?" }
];
