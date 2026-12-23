import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "same", script: "cmp a.txt a.txt; echo $?" },
  { name: "differ", script: "cmp a.txt b.txt; echo $?" },
  {
    name: "differ-later-line",
    script: "cmp lines.txt words.txt; echo $?; cat > c; cmp lines.txt c; echo $?",
    stdin: "line 1\nline 2\nlinE 3\n"
  },
  {
    name: "eof",
    script: "cat > short; cmp a.txt short; echo $?; cmp short a.txt; echo $?",
    stdin: "alpha\nbe",
    stderr: "exact"
  },
  { name: "eof-empty", script: "cmp empty a.txt; echo $?; cmp a.txt empty; echo $?", stderr: "exact" },
  { name: "both-empty", script: "cmp empty empty; echo $?" },
  {
    name: "silent",
    script: "cmp -s a.txt b.txt; echo $?; cmp -s a.txt a.txt; echo $?; cmp --quiet a.txt empty; echo $?"
  },
  { name: "silent-missing", script: "cmp -s a.txt nope; echo $?" },
  { name: "list", script: "cmp -l a.txt b.txt; echo $?" },
  { name: "list-eof", script: "cat > short; cmp -l a.txt short; echo $?", stdin: "alphA\n", stderr: "exact" },
  { name: "print-bytes", script: "cmp -b a.txt b.txt; echo $?; cmp -bl a.txt words.txt" },
  { name: "print-bytes-high", script: "cat > x; cmp -b bin.dat x; cmp -lb bin.dat x", stdin: "\u0000\u0001\u0003" },
  {
    name: "bytes-limit",
    script: "cat > c; cmp -n 3 a.txt c; echo $?; cmp -n 5 a.txt c; echo $?; cmp --bytes=4 a.txt c; echo $?",
    stdin: "alpXa\n"
  },
  {
    name: "ignore-initial",
    script: "cat > c; cmp -i 2 a.txt c; echo $?; cmp -i 1:2 a.txt c; echo $?; cmp --ignore-initial=3 a.txt c; echo $?",
    stdin: "xxpha\nbeta\ngamma\n"
  },
  {
    name: "skip-operands",
    script: "cat > c; cmp a.txt c 0 2; echo $?; cmp a.txt c 1; echo $?",
    stdin: "xxlpha\nbeta\ngamma\n"
  },
  { name: "skip-suffix", script: "cmp -i 1K bin.dat a.txt; echo $?; cmp -i 0x10 bin.dat bin.dat; echo $?" },
  { name: "binary", script: "cmp bin.dat a.txt; echo $?; cmp bin.dat bin.dat; echo $?" },
  { name: "stdin", script: "cmp a.txt -; echo $?; cmp - b.txt; echo $?", stdin: "alpha\nbeta\ngamma\n" },
  { name: "one-operand", script: "cmp a.txt; echo $?", stdin: "alpha\n", stderr: "exact" },
  { name: "missing", script: "cmp a.txt nope; echo $?", stderr: "exact" },
  { name: "no-operands", script: "cmp; echo $?", stderr: "exact" },
  { name: "too-many", script: "cmp a.txt b.txt 1 2 3; echo $?", stderr: "exact" },
  { name: "directory", script: "cmp dir a.txt; echo $?", stderr: "exact" },
  { name: "bad-option", script: "cmp -k a.txt b.txt; echo $?", stderr: "exact" },
  { name: "bad-skip", script: "cmp -i x a.txt b.txt; echo $?", stderr: "exact" },
  { name: "crlf", script: "cat > c; cmp crlf.txt c; echo $?", stdin: "dos\nline\n" },
  { name: "symlink", script: "cmp link a.txt; echo $?" },
  { name: "space-name", script: "cmp 'space name.txt' a.txt; echo $?" },
  { name: "verbose-long", script: "cmp --verbose --print-bytes a.txt b.txt | grep -c ." },
  { name: "help", script: "cmp --help >/dev/null; echo $?" }
];
