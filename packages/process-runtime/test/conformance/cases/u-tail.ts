import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "default", script: "tail lines.txt" },
  { name: "lines", script: "tail -n 3 lines.txt; tail -n2 a.txt; tail --lines=1 b.txt; tail -n -2 lines.txt" },
  {
    name: "from-start",
    script: "tail -n +19 lines.txt; tail -n +0 a.txt; tail -n +1 b.txt; tail -n +99 a.txt; echo status $?"
  },
  { name: "digits", script: "tail -3 lines.txt; tail -1 a.txt b.txt" },
  {
    name: "obsolete",
    script: "tail +19 lines.txt; tail +2c a.txt; tail -2c a.txt; tail -3l lines.txt; tail +2 -",
    stdin: "s1\ns2\ns3\n"
  },
  { name: "bytes", script: "tail -c 3 a.txt; tail -c +3 b.txt; tail -c -2 a.txt; tail -c 0 a.txt; tail -c 5 bin.dat" },
  { name: "suffixes", script: "tail -c 1b bin.dat | wc -c; tail -n 1kB lines.txt | wc -l; tail -c 1K a.txt" },
  { name: "zero", script: "tail -n 0 lines.txt; echo status $?" },
  { name: "no-trailing-newline", script: "tail -n 1 noeol.txt; echo; tail -n 2 noeol.txt; echo; tail -c 3 noeol.txt" },
  { name: "headers", script: "tail -n 1 a.txt b.txt noeol.txt; echo; tail -q -n1 a.txt b.txt; tail -v -n1 a.txt" },
  {
    name: "stdin-pipe",
    script: "seq 1 50 | tail -n 3; seq 1 50 | tail -c 6; seq 1 50 | tail -n +48; seq 1 5 | tail -n 0"
  },
  { name: "stdin-file", script: "tail -n 2", stdin: "a\nb\nc\nd\n" },
  { name: "stdin-noeol", script: "tail -n 1", stdin: "a\nb\nc" },
  { name: "stdin-dash-header", script: "tail -n 1 - a.txt", stdin: "in\nlast\n" },
  { name: "pipe-large", script: "seq 1 200000 | tail -n 2; seq 1 200000 | tail -c 7; seq 1 200000 | tail -n +199999" },
  { name: "crlf", script: "tail -n 1 crlf.txt" },
  { name: "binary", script: "tail -c 256 bin.dat; tail -n 1 bin.dat" },
  { name: "empty", script: "tail empty; tail -c 5 empty; tail -n +2 empty; echo status $?" },
  { name: "zero-terminated", script: "printf 'a\\0b\\0c' | tail -z -n 1; printf 'a\\0b\\0' | tail -z -n 1" },
  { name: "names", script: "tail -n1 'space name.txt' .hidden link" },
  { name: "missing", script: "tail nope; echo status $?; tail -n 1 nope a.txt; echo status $?", stderr: "exact" },
  { name: "directory", script: "tail dir; echo status $?" },
  {
    name: "bad-count",
    script: "tail -n x a.txt; echo $?; tail -c 1x a.txt; echo $?; tail -n 99999999999999999999999 a.txt; echo $?",
    stderr: "exact"
  },
  { name: "bad-seconds", script: "tail -s x a.txt; echo $?", stderr: "exact" },
  { name: "bad-pid", script: "tail --pid=x a.txt; echo $?", stderr: "exact" },
  { name: "bad-follow", script: "tail --follow=bogus a.txt; echo $?" },
  { name: "follow-pipe-ends", script: "seq 1 3 | tail -f -n 1; echo status $?" },
  { name: "follow-pid-dead", script: "tail -f --pid=999999 -s 0.1 -n 1 a.txt; echo status $?" },
  { name: "bad-option", script: "tail -k a.txt; echo $?", stderr: "exact" },
  { name: "last-option-wins", script: "tail -c 2 -n 1 a.txt; tail -n 1 -c 2 a.txt" },
  {
    name: "long-line-blocks",
    script:
      "head -c 70000 /dev/zero | tr '\\0' x > big; echo end >> big; tail -n 1 big; tail -c 4 big; tail -n 2 big | wc -c"
  }
];
