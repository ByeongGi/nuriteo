import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "default", script: "head lines.txt" },
  { name: "lines", script: "head -n 3 lines.txt; head -n3 a.txt; head --lines=2 b.txt; head --li 1 a.txt" },
  { name: "digits", script: "head -2 lines.txt; head -1 a.txt b.txt" },
  { name: "obsolete-suffix", script: "head -5c lines.txt; echo; head -2l a.txt" },
  { name: "zero", script: "head -n 0 lines.txt; head -c 0 a.txt; echo status $?" },
  {
    name: "all-but-lines",
    script: "head -n -18 lines.txt; head -n -1 noeol.txt; echo; head -n -0 a.txt; head -n -99 a.txt"
  },
  { name: "all-but-bytes", script: "head -c -3 a.txt; echo; head -c -999 a.txt; head -c -0 noeol.txt" },
  { name: "bytes", script: "head -c 3 lines.txt; echo; head -c 5 bin.dat; head --bytes=4 utf8.txt" },
  {
    name: "suffixes",
    script:
      "head -n 1kB lines.txt | wc -l; head -n 1KiB lines.txt | wc -l; head -c 1b bin.dat | wc -c; head -c 2MB a.txt; head -n +2 lines.txt"
  },
  {
    name: "headers",
    script: "head -n 1 a.txt b.txt noeol.txt; head -q -n1 a.txt b.txt; head -v -n1 a.txt; head -qv -n1 a.txt b.txt"
  },
  { name: "stdin", script: "head -n 2", stdin: "x\ny\nz\n" },
  { name: "stdin-dash-header", script: "head -n 1 - a.txt", stdin: "in\nmore\n" },
  { name: "no-trailing-newline", script: "head -n 5 noeol.txt; echo; head -n 1 noeol.txt" },
  { name: "crlf", script: "head -n 1 crlf.txt" },
  { name: "binary", script: "head -c 256 bin.dat; head -n 1 bin.dat" },
  { name: "empty", script: "head empty; head -n -1 empty; head -c -1 empty; echo status $?" },
  { name: "zero-terminated", script: "head -z -n 1 a.txt; printf 'a\\0b\\0c' | head -z -n 2" },
  { name: "names", script: "head -n1 'space name.txt' .hidden link" },
  { name: "missing", script: "head nope a.txt; echo status $?", stderr: "exact" },
  { name: "directory", script: "head dir; echo status $?", stderr: "exact" },
  { name: "directory-among", script: "head -n1 a.txt dir b.txt; echo status $?", stderr: "exact" },
  { name: "broken-link", script: "head broken; echo status $?", stderr: "exact" },
  {
    name: "bad-count",
    script: "head -n x a.txt; echo $?; head -c 1x a.txt; echo $?; head -n 99999999999999999999999 a.txt; echo $?",
    stderr: "exact"
  },
  { name: "bad-option", script: "head -k a.txt; echo $?", stderr: "exact" },
  { name: "last-option-wins", script: "head -c 2 -n 1 a.txt; head -n 1 -c 2 a.txt; echo" },
  { name: "pipe-large", script: "seq 1 100000 | head -n 3; seq 1 100000 | head -c 10" },
  { name: "seek-back", script: "head -n 1 >/dev/null < lines.txt; head -c 3 < lines.txt" }
];
