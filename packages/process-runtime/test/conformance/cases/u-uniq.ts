import type { Case } from "../cases.ts";

const INPUT = "a\na\nb\nA\na\nc c\nc  c\n";

export const CASES: readonly Case[] = [
  { name: "default", script: "uniq", stdin: INPUT },
  { name: "count", script: "uniq -c; uniq -c words.txt", stdin: INPUT },
  { name: "repeated", script: "uniq -d; uniq -cd words.txt", stdin: INPUT },
  {
    name: "all-repeated",
    script:
      "uniq -D; uniq --all-repeated=separate words.txt; uniq --all-repeated=prepend words.txt; uniq --all-repeated=none words.txt",
    stdin: INPUT
  },
  { name: "unique", script: "uniq -u; uniq -du words.txt; echo end", stdin: INPUT },
  { name: "ignore-case", script: "uniq -i; uniq -ic", stdin: INPUT },
  { name: "skip-fields", script: "uniq -f 1; uniq -f 5", stdin: INPUT },
  { name: "skip-chars", script: "uniq -s 1; uniq -s 10", stdin: INPUT },
  { name: "check-chars", script: "uniq -w 1; uniq --skip-chars=1 -w 1; uniq -w 0", stdin: INPUT },
  { name: "fields-then-chars", script: "uniq -f 1 -s 1 -c", stdin: "x ab\ny cb\nz cc\nw dc\n" },
  {
    name: "group",
    script: "uniq --group; uniq --group=both words.txt; uniq --group=prepend words.txt; uniq --group=append words.txt",
    stdin: INPUT
  },
  { name: "zero-terminated", script: "uniq -z; printf 'a\\0a\\0b' | uniq -z", stdin: INPUT },
  { name: "no-trailing-newline", script: "uniq", stdin: "a\na" },
  { name: "no-trailing-newline-differs", script: "uniq -c", stdin: "a\nb\nb" },
  { name: "crlf", script: "uniq crlf.txt; printf 'a\\r\\na\\n' | uniq -c" },
  { name: "output-file", script: "uniq words.txt out; cat out; uniq - out2 < a.txt; cat out2" },
  { name: "binary", script: "uniq bin.dat" },
  { name: "empty", script: "uniq empty; uniq -c < empty; echo status $?" },
  { name: "missing", script: "uniq nope; echo $?", stderr: "exact" },
  { name: "output-directory", script: "uniq a.txt dir; echo $?", stderr: "exact" },
  {
    name: "errors",
    script:
      "uniq -c -D a.txt; echo $?; uniq -f x a.txt; echo $?; uniq -s x a.txt; echo $?; uniq -w x a.txt; echo $?; uniq a b c; echo $?; uniq --group -c a.txt; echo $?; uniq --all-repeated=bogus a.txt; echo $?",
    stderr: "exact"
  },
  { name: "bad-option", script: "uniq -k a.txt; echo $?", stderr: "exact" },
  { name: "large", script: "seq 1 20000 | tr 0-9 aaaaabbbbb | uniq -c | tail -n 3" }
];
