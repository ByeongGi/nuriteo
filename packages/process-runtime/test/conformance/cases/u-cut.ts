import type { Case } from "../cases.ts";

const COLON = "a:b:c\nd:e\nnodelim\n:x:\n";

export const CASES: readonly Case[] = [
  {
    name: "fields",
    script: "cut -d: -f2; cut -d, -f1,3 csv.txt; cut -d, -f2- csv.txt; cut -d, -f-2 csv.txt",
    stdin: COLON
  },
  { name: "fields-tab-default", script: "cut -f2 tabs.txt; cut -f1,3 tabs.txt; cut -f1 a.txt" },
  { name: "only-delimited", script: "cut -d: -s -f2", stdin: COLON },
  { name: "complement-fields", script: "cut -d: --complement -f2", stdin: COLON },
  {
    name: "output-delimiter",
    script:
      "cut -d: -f1,3 --output-delimiter=XX; cut -d, -f1,2 --output-delimiter=' | ' csv.txt; cut -d, -f1 --output-delimiter='' csv.txt",
    stdin: COLON
  },
  {
    name: "chars",
    script:
      "cut -c2-4 a.txt; cut -b1,3 a.txt; cut -c-2,5- b.txt; cut -c3,1 a.txt; cut -c1-3,2-4 a.txt; cut -c 10- b.txt"
  },
  { name: "complement-chars", script: "cut --complement -c2 a.txt; cut --complement -b1-3 b.txt" },
  {
    name: "chars-output-delimiter",
    script:
      "cut -c 1 --output-delimiter=, a.txt; cut -c 1,3 --output-delimiter=, a.txt; cut -c1-2,4-5 --output-delimiter=: a.txt"
  },
  { name: "repeated-fields", script: "cut -f 1,1 -d:; cut -d: -f3,1", stdin: COLON },
  { name: "nul-delimiter", script: "cut -f2 -d ''", stdin: COLON },
  { name: "zero-terminated", script: "cut -z -c1 a.txt; printf 'ab\\0cd\\0' | cut -z -c2" },
  { name: "no-trailing-newline", script: "cut -c1-3 noeol.txt; cut -d' ' -f2 noeol.txt" },
  { name: "crlf", script: "cut -c1-3 crlf.txt; cut -c4- crlf.txt" },
  { name: "bytes-of-utf8", script: "cut -b1-4 utf8.txt; cut -c4 utf8.txt" },
  { name: "binary", script: "cut -b1-5 bin.dat; cut -c3 bin.dat" },
  { name: "empty", script: "cut -c1 empty; cut -f1 empty; echo status $?" },
  { name: "names", script: "cut -c1 'space name.txt' .hidden link" },
  { name: "ignored-n", script: "cut -n -b1 a.txt" },
  { name: "missing", script: "cut -c 1- nope a.txt; echo status $?", stderr: "exact" },
  { name: "directory", script: "cut -c1 dir; echo status $?" },
  {
    name: "list-errors",
    script:
      "cut a.txt; echo $?; cut -c0 a.txt; echo $?; cut -c2-1 a.txt; echo $?; cut -f0 a.txt; echo $?; cut -c x a.txt; echo $?; cut -f x a.txt; echo $?; cut -c - a.txt; echo $?",
    stderr: "exact"
  },
  {
    name: "option-errors",
    script:
      "cut -f1 -c1 a.txt; echo $?; cut -d ab -f1 a.txt; echo $?; cut -s -c1 a.txt; echo $?; cut -d: -c1 a.txt; echo $?; cut -b 1-1000000000000000000000 a.txt; echo $?",
    stderr: "exact"
  },
  { name: "bad-option", script: "cut -k1 a.txt; echo $?", stderr: "exact" },
  { name: "large", script: "seq 1 30000 | cut -c1-2 | tail -n 2; seq 1 30000 | tr 0 : | cut -d: -f2 | tail -n 1" }
];
