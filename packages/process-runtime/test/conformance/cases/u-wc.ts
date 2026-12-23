import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "default", script: "wc a.txt" },
  { name: "files-total", script: "wc a.txt b.txt lines.txt" },
  { name: "each-counter", script: "wc -l a.txt; wc -w b.txt; wc -c bin.dat; wc -m utf8.txt; wc -L tabs.txt" },
  { name: "counter-order", script: "wc -cmlwL b.txt; wc -Lc a.txt b.txt; wc -lw a.txt" },
  { name: "long-options", script: "wc --lines --words --bytes --chars --max-line-length a.txt; wc --li a.txt" },
  { name: "stdin", script: "wc", stdin: "one two\nthree\n" },
  { name: "stdin-single-counter", script: "wc -l", stdin: "a\nb\n" },
  { name: "stdin-dash", script: "wc - a.txt", stdin: "x y\n" },
  { name: "pipe", script: "seq 1 1000 | wc; seq 1 1000 | wc -l; printf 'a b' | wc -w" },
  { name: "binary", script: "wc bin.dat; wc -L bin.dat; wc -w bin.dat" },
  {
    name: "max-line",
    script: "wc -L tabs.txt crlf.txt noeol.txt utf8.txt b.txt; printf 'a\\tbc\\rxyz\\fabcd\\vq\\n' | wc -L"
  },
  { name: "words", script: "printf ' a  b\\tc\\nd\\v\\fe\\r f ' | wc -w; printf '\\0\\001 x' | wc -w" },
  { name: "empty", script: "wc empty; wc -c empty; printf '' | wc" },
  { name: "no-trailing-newline", script: "wc noeol.txt crlf.txt" },
  { name: "names", script: "wc 'space name.txt' .hidden link" },
  { name: "missing", script: "wc a.txt nope; echo status $?", stderr: "exact" },
  { name: "missing-only", script: "wc -c nope; echo status $?", stderr: "exact" },
  { name: "directory", script: "wc dir; echo status $?; wc -l a.txt dir; echo status $?", stderr: "exact" },
  { name: "widths", script: "wc -l a.txt b.txt; wc -c lines.txt bin.dat; wc empty empty; wc -w empty a.txt" },
  { name: "bad-option", script: "wc -k a.txt; echo $?; wc --total=only a.txt; echo $?", stderr: "exact" },
  { name: "large", script: "seq 1 100000 | wc; seq 1 100000 > big; wc big; wc -c big" }
];
