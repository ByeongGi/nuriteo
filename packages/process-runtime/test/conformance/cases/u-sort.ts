import type { Case } from "../cases.ts";

const S = "b 2\na 10\nB 1\na 2\n c 3\n\na\n";
const HUMAN = "1.5K\n2M\n100\n-1G\n0\n1k\nabc\n-2K\n1.5\n";
const MONTHS = "Feb\njan\nxyz\nDEC\n  mar\nmay\n";
const VERSIONS =
  "a-1.10\na-1.9\na-1.2~rc1\na-1.2\n.hid\nb\na\nfile.tar.gz\nfile-2.tar.gz\nfile-10.tar.gz\n..\n.\nv1.0.0\nv1.0.0-beta\n";
const GENERAL = "3\n-1\n1e3\nnan\n-inf\nx\n0x10\n2.5\ninf\n-0\n";

export const CASES: readonly Case[] = [
  { name: "default", script: "sort", stdin: S },
  { name: "reverse", script: "sort -r", stdin: S },
  { name: "fold", script: "sort -f; sort -f words.txt", stdin: S },
  { name: "key-numeric", script: "sort -k2n; sort -k2,2n -k1,1", stdin: S },
  { name: "key-text", script: "sort -k2; sort -k1.2; sort -k 2b,2; sort -k3", stdin: S },
  {
    name: "separator",
    script: "sort -t, -k2,2n csv.txt; sort -t, -k3 csv.txt; sort -t: -k2,2 -s",
    stdin: "x:b\ny:a\nz:b\nw:a\n"
  },
  { name: "separator-space", script: "sort -t ' ' -k2,2n; sort -k2,2 -t ' ' -s", stdin: S },
  { name: "blanks", script: "sort -b -k1,1; sort -b", stdin: S },
  { name: "unique", script: "sort -u words.txt; sort -u -f; sort -uf words.txt", stdin: S },
  { name: "stable", script: "sort -s -f; sort -s -k1,1 words.txt", stdin: S },
  { name: "numeric", script: "sort -n; sort -n words.txt; sort -nr words.txt", stdin: S },
  {
    name: "numeric-forms",
    script: "sort -n",
    stdin: "10\n9\n-3\n-0\n0\n007\n1.50\n1.5\n-1.5\n.5\n-.5\n+4\n 2\nabc\n1e3\n"
  },
  { name: "human", script: "sort -h; sort -hr", stdin: HUMAN },
  { name: "month", script: "sort -M; sort -Mr", stdin: MONTHS },
  { name: "version", script: "sort -V; sort --version-sort -r", stdin: VERSIONS },
  { name: "general", script: "sort -g; sort -n", stdin: GENERAL },
  { name: "dictionary", script: "sort -d; sort -df", stdin: "b-c\na_b\n.a\n!z\nA b\n" },
  { name: "ignore-nonprinting", script: "sort -i < bin.dat | head -c 20; sort -i", stdin: "\x01b\na\nc\n" },
  { name: "key-reverse-mixed", script: "sort -k1,1r -k2n", stdin: S },
  {
    name: "key-char-positions",
    script: "sort -k1.2,1.3; sort -k2.1b,2.2n -t ' '",
    stdin: "zab 1\nyba 2\nxaa 10\nwcc  3\n"
  },
  { name: "key-global-inheritance", script: "sort -r -k2,2; sort -n -k2,2 -k1,1; sort -f -k1,1 -k2,2r", stdin: S },
  {
    name: "check",
    script: "sort -c a.txt; echo $?; sort -c b.txt; echo $?; sort -c -u words.txt; echo $?",
    stderr: "exact"
  },
  {
    name: "check-quiet",
    script:
      "sort -C b.txt; echo $?; sort -C a.txt; echo $?; printf 'a\\na\\n' | sort -Cu; echo $?; sort --check=quiet b.txt; echo $?"
  },
  { name: "check-stdin", script: "sort -c; echo $?", stdin: "a\nc\nb\n", stderr: "exact" },
  { name: "output-file", script: "sort -o out words.txt; cat out; sort -o words.txt words.txt; cat words.txt" },
  { name: "merge", script: "sort -m a.txt b.txt; sort -m words.txt words.txt | head -n 4" },
  { name: "multiple-files", script: "sort a.txt b.txt - noeol.txt", stdin: "zz\n" },
  { name: "zero-terminated", script: "sort -z; printf 'b\\0a\\0c' | sort -z", stdin: S },
  { name: "no-trailing-newline", script: "sort noeol.txt; sort", stdin: "b\na" },
  { name: "crlf", script: "sort crlf.txt" },
  { name: "binary", script: "sort bin.dat; sort -r utf8.txt" },
  { name: "empty", script: "sort empty; sort -u empty; echo status $?; sort", stdin: "" },
  { name: "empty-lines", script: "sort -u; sort -n", stdin: "\n\nb\n\na\n" },
  { name: "names", script: "sort 'space name.txt' .hidden link" },
  { name: "missing", script: "sort nope; echo $?; sort a.txt nope; echo $?", stderr: "exact" },
  { name: "directory", script: "sort dir; echo $?" },
  {
    name: "key-errors",
    script:
      "sort -k0 a.txt; echo $?; sort -k1.0 a.txt; echo $?; sort -kx a.txt; echo $?; sort -k1x a.txt; echo $?; sort -k1,x a.txt; echo $?",
    stderr: "exact"
  },
  { name: "end-char-zero", script: "sort -k1,1.0", stdin: S },
  {
    name: "option-errors",
    script: "sort -t ab a.txt; echo $?; sort -n -g a.txt; echo $?; sort -c a.txt b.txt; echo $?",
    stderr: "exact"
  },
  { name: "bad-option", script: "sort -j a.txt; echo $?", stderr: "exact" },
  { name: "output-unwritable", script: "sort -o ro/new a.txt; echo $?" },
  {
    name: "large",
    script: "seq 1 50000 | sort | head -n 3; seq 1 50000 | sort -nr | head -n 2; seq 1 50000 | sort -u | wc -l"
  }
];
