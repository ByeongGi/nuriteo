import type { Case } from "../cases.ts";

/**
 * dash's builtin printf, test and [ (the shell runs them in-process through the dash dialect of
 * lib/printf.ts and lib/test.ts). These pass only once the new shell lands.
 */
export const CASES: readonly Case[] = [
  {
    name: "printf-integers",
    script: String.raw`printf '%d|%i|%o|%u|%x|%X|%#o %#x %+d % d %05d %-05d|%.3d\n' 42 -42 8 -1 255 255 8 255 5 5 42 42 7`
  },
  { name: "printf-forms", script: String.raw`printf '%d %d %d %d %d %d %d\n' 0x1F 010 -0x10 +5 ' 12' "'a" "'"` },
  {
    name: "printf-not-numeric",
    script: String.raw`printf '%d|%d|%d|%f\n' abc 12abc '12 ' 1.5x; echo $?`,
    stderr: "exact"
  },
  {
    name: "printf-range",
    script: String.raw`printf '%d %u\n' 99999999999999999999 18446744073709551616; echo $?`,
    stderr: "exact"
  },
  {
    name: "printf-double",
    script: String.raw`printf '%.20f %.40e %f %a %A\n' 0.1 1e-300 1e400 1 0.1; echo $?`,
    stderr: "exact"
  },
  {
    name: "printf-strings",
    script: String.raw`printf '%10.3s|%-5s|%c%c|%5c|%03c|%.3c|%#s|%05s|\n' abcdef ab hello '' x z w a c`
  },
  { name: "printf-star", script: String.raw`printf '%*d|%-*d|%.*f|%*.*s|\n' 5 1 4 2 2 3.14159 6 2 abc` },
  { name: "printf-reuse", script: String.raw`printf '%s %s\n' a b c; printf 'plain\n' a; printf '%s|%d|%c|\n'` },
  { name: "printf-escapes", script: String.raw`printf 'a\tb\\c\101\0101\e|\q|\x41|\c|\"|\%s\n' x` },
  {
    name: "printf-b",
    script: String.raw`printf '%b|%5b|%-5b|%.2b|\n' '\0101\101\x41\e\q' ab cd efg; printf '%s %b %s\n' a 'b\c' c`
  },
  {
    name: "printf-invalid",
    script: String.raw`printf 'ab%zc'; echo " $?"; printf 'ab%5'; echo " $?"; printf '%q\n' x; echo " $?"; printf "%'d"; echo " $?"`,
    stderr: "exact"
  },
  {
    name: "printf-options",
    script: `printf -- '%s\\n' x; printf -v x; echo " $?"; printf --help; echo " $?"; printf; echo " $?"`,
    stderr: "exact"
  },
  {
    name: "test-strings",
    script: `test a = a; echo $?; test a == a; echo $?; test a '<' b; echo $?; test b '>' a; echo $?; test ! ! ! x; echo $?`,
    stderr: "exact"
  },
  {
    name: "test-integers",
    script: `test '1 ' -eq 1; echo $?; test 1 -eq a; echo $?; test 99999999999999999999 -gt 1; echo $?`,
    stderr: "exact"
  },
  {
    name: "test-files",
    script: `test -f a.txt; echo $?; test -L link; echo $?; test a.txt -nt nowhere; echo $?; test new.txt -nt old.txt; echo $?; test -N a.txt; echo $?`,
    stderr: "exact"
  },
  {
    name: "test-syntax",
    script: `test x y; echo $?; test '(' x; echo $?; test a -eq; echo $?; test -l abc -eq 3; echo $?`,
    stderr: "exact"
  },
  { name: "bracket", script: `[ x ]; echo $?; [ x; echo $?; [ a = a ]; echo $?; [ --help; echo $?`, stderr: "exact" }
];
