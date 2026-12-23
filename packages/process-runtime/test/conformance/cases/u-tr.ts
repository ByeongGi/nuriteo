import type { Case } from "../cases.ts";

const TEXT = "Hello, World! 123 aaa\n\tbb  zz\n";

export const CASES: readonly Case[] = [
  { name: "ranges", script: "tr a-z A-Z", stdin: TEXT },
  { name: "delete", script: "tr -d a-z", stdin: TEXT },
  { name: "squeeze", script: "tr -s a; tr -s a-z < a.txt; tr -s ' '", stdin: "a  aab   c\n" },
  { name: "delete-squeeze", script: "tr -ds a l < b.txt; tr -ds l o", stdin: TEXT },
  { name: "complement", script: "tr -c a-z _; echo; tr -cd a-z < b.txt; echo; tr -C a-z _ < a.txt", stdin: TEXT },
  { name: "complement-squeeze", script: "tr -cs '[:alpha:]' '\\n'", stdin: TEXT },
  { name: "short-set2", script: "tr abc x; tr a xyz < a.txt", stdin: TEXT },
  { name: "truncate", script: "tr -t abc xy; tr -t a-z AB < a.txt", stdin: TEXT },
  {
    name: "classes",
    script:
      "tr '[:lower:]' '[:upper:]'; tr '[:upper:]' '[:lower:]' < b.txt; tr '[:lower:][:upper:]' '[:upper:][:lower:]' < a.txt; tr '[:upper:]' a-z < a.txt",
    stdin: TEXT
  },
  {
    name: "delete-classes",
    script:
      "tr -d '[:space:]' < b.txt; echo; tr -d '[:punct:]' < bin.dat; tr -d '[:alpha:]' < bin.dat; tr -d '[:alnum:]' < bin.dat; tr -d '[:cntrl:]' < bin.dat; tr -d '[:print:]' < bin.dat; tr -d '[:graph:]' < bin.dat; tr -d '[:blank:]' < bin.dat; tr -d '[:xdigit:]' < bin.dat"
  },
  { name: "class-to-byte", script: "tr '[:digit:]' '#'; tr '[:lower:]' x < a.txt", stdin: TEXT },
  {
    name: "repeat",
    script:
      "tr a-c '[x*]' < a.txt; tr a-e 'x[y*2]z' < a.txt; tr a-e '[x*0]' < a.txt; tr a-e '[x*010]' < a.txt; tr -c '[:alpha:]' '[x*]' < a.txt"
  },
  {
    name: "escapes",
    script: "tr '\\101-\\132' a-z; tr '\\n' ' ' < a.txt; echo; tr '\\t\\\\' 'TB'",
    stdin: "ABC\ta\\b\n"
  },
  { name: "nul-and-high-bytes", script: "tr '\\0\\377' 'NY' < bin.dat; tr -d '\\200-\\377' < bin.dat" },
  { name: "binary-identity", script: "tr a a < bin.dat; tr -d '' < bin.dat" },
  { name: "rot13", script: "tr 'A-Za-z' 'N-ZA-Mn-za-m'", stdin: TEXT },
  {
    name: "literal-dash-bracket",
    script: "tr 'a\\-z' '123'; tr 'a-' x < a.txt; tr 'a[' x < a.txt; tr '[a-c]' xyzw < a.txt",
    stdin: "a-z\n"
  },
  { name: "equivalence", script: "tr '[=a=]' X; tr -d '[=l=]'", stdin: TEXT },
  { name: "newlines", script: "tr l '\\n\\n'", stdin: TEXT },
  { name: "crlf", script: "tr -d '\\r' < crlf.txt" },
  { name: "utf8-bytes", script: "tr -d '\\200-\\377' < utf8.txt; tr 'é' 'xy' < utf8.txt" },
  { name: "unknown-escape", script: "tr '\\q' x", stdin: "q\\q\n" },
  { name: "backslash-end", script: "tr abc '\\'", stdin: TEXT, stderr: "exact" },
  { name: "octal-ambiguous", script: "tr '\\400' x", stdin: " 0\n", stderr: "exact" },
  { name: "empty-input", script: "tr a b < empty; echo status $?" },
  {
    name: "errors",
    script:
      "tr z-a x; echo $?; tr '[:foo:]' x; echo $?; tr a ''; echo $?; tr '[a*]' x; echo $?; tr a-z '[:upper:]'; echo $?; tr '[:digit:]' '[:alpha:]'; echo $?",
    stderr: "exact"
  },
  {
    name: "operand-errors",
    script:
      "tr; echo $?; tr a; echo $?; tr -d; echo $?; tr -d a b; echo $?; tr -s; echo $?; tr -ds a; echo $?; tr a b c; echo $?",
    stderr: "exact"
  },
  { name: "bad-option", script: "tr -x a b; echo $?", stderr: "exact" },
  { name: "large", script: "seq 1 50000 | tr 0-9 a-j | tail -n 2; seq 1 50000 | tr -d '\\n' | wc -c" }
];
