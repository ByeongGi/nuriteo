import type { Case } from "../cases.ts";

const E = "/usr/bin/echo";

export const CASES: readonly Case[] = [
  { name: "words", script: `${E} a  b 'c  d'` },
  { name: "empty", script: `${E}; ${E} ''; ${E} '' ''` },
  { name: "no-newline", script: `${E} -n a b; ${E} -n; ${E} x` },
  { name: "escapes-off-by-default", script: String.raw`${E} 'a\tb\n\c'` },
  { name: "escapes", script: String.raw`${E} -e 'a\tb\101\0101\x41\x\xg\c no' more` },
  { name: "escapes-all", script: String.raw`${E} -e '\\|\a|\b|\e|\f|\n|\r|\t|\v|\q|\1234|\x4142|\X41|\'` },
  { name: "escape-nul", script: String.raw`${E} -e '\0\00\0000\00000|\1|'` },
  { name: "stop", script: String.raw`${E} -e 'a\cb' c; ${E} done` },
  { name: "combined-flags", script: String.raw`${E} -neE 'x\ty'; ${E} -en -n 'b\n'; ${E} -ne 'a\n'` },
  { name: "last-flag-wins", script: String.raw`${E} -e -E '\t'; ${E} -E -e '\t'` },
  { name: "not-options", script: String.raw`${E} -nx a; ${E} -- a; ${E} - a; ${E} a -n; ${E} -e- x` },
  { name: "help-with-more", script: `${E} --help x; ${E} --version x` },
  { name: "help-status", script: `${E} --help >/dev/null; echo $?; ${E} --version >/dev/null; echo $?` },
  {
    name: "posix-correct",
    script: String.raw`POSIXLY_CORRECT=1 ${E} -n 'a\tb'; POSIXLY_CORRECT=1 ${E} -e 'a\tb'; POSIXLY_CORRECT=1 ${E} -ne x; POSIXLY_CORRECT=1 ${E} --help; POSIXLY_CORRECT=1 ${E} 'a\cb' c`
  },
  { name: "utf8", script: `${E} café ☃` }
];
