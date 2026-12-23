import type { Case } from "../cases.ts";

const T = "/usr/bin/test";
const B = "'/usr/bin/['";

/** Runs `/usr/bin/test` on each argument list and prints its status, so one case covers many forms. */
function each(lists: readonly string[]): string {
  return lists.map((args) => `${T} ${args}; echo "${args.replaceAll('"', "'")} $?"`).join("; ");
}

export const CASES: readonly Case[] = [
  {
    name: "counts",
    script: each(["", "''", "x", "-n", "-z", "!", "-n ''", "-z ''", "'!' x", "'!' ''", "-a", "-o", "'('", "')'"])
  },
  {
    name: "strings",
    script: each([
      "a = a",
      "a = b",
      "a == a",
      "a != b",
      "a != a",
      "= = =",
      "'!' = a",
      "'(' = ')'",
      "')' = ')'",
      "-n -n",
      "-z -z",
      "'' = ''"
    ])
  },
  {
    name: "integers",
    script: each([
      "1 -eq 1",
      "1 -eq 01",
      "' 1' -eq 1",
      "'1 ' -eq 1",
      "+1 -eq 1",
      "-1 -lt 0",
      "1 -ne 2",
      "1 -ge 1",
      "1 -le 0",
      "2 -gt 1",
      "99999999999999999999 -gt 1",
      "-99999999999999999999 -lt -9",
      "2147483648 -gt 2147483647",
      "-0 -eq 0"
    ])
  },
  { name: "integer-length", script: each(["-l abc -eq 3", "1 -eq -l ab", "2 -lt -l abc -a x", "-l", "-l ''"]) },
  {
    name: "integer-invalid",
    script: `${T} 1 -eq a; echo $?; ${T} 1 -eq ''; echo $?; ${T} 1.5 -eq 1; echo $?; ${T} 0x10 -eq 16; echo $?; ${T} -t x; echo $?`,
    stderr: "exact"
  },
  {
    name: "files",
    script: each([
      "-f a.txt",
      "-f dir",
      "-d dir",
      "-d dirlink",
      "-e nowhere",
      "-e broken",
      "-s a.txt",
      "-s empty",
      "-L link",
      "-h link",
      "-L a.txt",
      "-L broken",
      "-h dirlink",
      "-r a.txt",
      "-w a.txt",
      "-x a.txt",
      "-x script.sh",
      "-x dir",
      "-w ro/locked.txt",
      "-w ro",
      "-r ro/locked.txt",
      "-f 'space name.txt'",
      "-e .hidden",
      "-f ''",
      "-e ''"
    ])
  },
  {
    name: "file-types",
    script: each([
      "-p a.txt",
      "-S a.txt",
      "-b a.txt",
      "-c /dev/null",
      "-c a.txt",
      "-u a.txt",
      "-g a.txt",
      "-k a.txt",
      "-k /tmp",
      "-O a.txt",
      "-G a.txt",
      "-N a.txt"
    ])
  },
  { name: "terminal", script: each(["-t 0", "-t 1", "-t", "-t 99", "-t 99999999999"]) },
  {
    name: "file-compare",
    script: each([
      "new.txt -nt old.txt",
      "old.txt -nt new.txt",
      "old.txt -ot new.txt",
      "a.txt -nt nowhere",
      "nowhere -nt a.txt",
      "nowhere -ot a.txt",
      "a.txt -ot nowhere",
      "a.txt -ef link",
      "a.txt -ef a.txt",
      "a.txt -ef b.txt",
      "nowhere -ef nowhere",
      "dir -ef dirlink"
    ])
  },
  {
    name: "logic",
    script: each([
      "x -a ''",
      "x -o ''",
      "'' -o ''",
      "x -a y -o ''",
      "'' -a y -o x",
      "'!' '' -a ''",
      "a = b -o c = c",
      "a = a -a '!' b = b",
      "-e a.txt -a '!' -d a.txt",
      "-n x -a -z ''",
      "-t 1 -o x",
      "'!' '!' x",
      "'!' '!' '!' x",
      "'!' -z ''"
    ])
  },
  {
    name: "parens",
    script: each([
      "'(' x ')'",
      "'(' '' ')'",
      "'!' '(' x ')'",
      "'!' '(' a = b ')'",
      "x -o '(' y ')'",
      "'(' -n ')'",
      "'(' '(' ')'",
      "'(' '!' ')'",
      "'(' x -a '' ')' -o x",
      "'(' x ')' -a '(' '' ')'"
    ])
  },
  {
    name: "syntax-errors",
    script: each([
      "x y",
      "x y z",
      "-n x y",
      "a = a b",
      "'(' x",
      "x ')'",
      "a -eq",
      "-z a = a",
      "a -foo b",
      "-q x",
      "'(' '!' '(' x ')' ')'",
      "-v PATH",
      "x -a",
      "'(' a b ')'",
      "'(' a = a",
      "'(' a = a ')' x",
      "-n -a -n",
      "-z -z -z",
      "'(' ')'",
      "a '(' b",
      "a =",
      "= a",
      "x -a -a",
      "'(' -f x ')' y",
      "a '<' b",
      "b '>' a",
      "a '<'",
      "'(' '(' x ')' ')'"
    ]),
    stderr: "exact"
  },
  { name: "unary-without-operand", script: each(["-f", "'!' -f", "-f -a", "-x ''", "-f -n"]) },
  { name: "help-is-a-string", script: `${T} --help; echo $?; ${T} --version; echo $?` },
  {
    name: "bracket",
    script: `${B} x ]; echo $?; ${B} ]; echo $?; ${B} -n ]; echo $?; ${B} a = a ]; echo $?; ${B} --help ]; echo $?; ${B} '(' x ')' ]; echo $?`
  },
  { name: "bracket-missing", script: `${B} x; echo $?; ${B}; echo $?; ${B} a = a; echo $?`, stderr: "exact" },
  { name: "bracket-help", script: `${B} --help >/dev/null; echo $?; ${B} --version >/dev/null; echo $?` },
  { name: "bracket-error", script: `${B} x y ]; echo $?`, stderr: "exact" },
  { name: "utf8-compare", script: each(["café = café", "é != e", "-l é -eq 2"]) }
];
