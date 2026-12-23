import type { Case } from "../cases.ts";

const P = "/usr/bin/printf";
/** A backslash and u, spelled apart so no tool reads them as one escape. */
const U = `${"\\"}u`;

export const CASES: readonly Case[] = [
  { name: "integers", script: String.raw`${P} '%d|%i|%o|%u|%x|%X\n' 42 -42 8 -1 255 255` },
  {
    name: "integer-flags",
    script: String.raw`${P} '%#o %#x %#X %+d % d %05d %-05d|%.3d|%5.3d|%-8.3x|%.0d|%#.0o|\n' 8 255 255 5 5 42 42 7 7 255 0 0`
  },
  { name: "integer-forms", script: String.raw`${P} '%d %d %d %d %d %d\n' 0x1F 010 -0x10 +5 ' 12' "'a"` },
  { name: "char-constant-extra", script: String.raw`${P} '%d\n' "'ab"; echo $?`, stderr: "exact" },
  { name: "char-constant-alone", script: String.raw`${P} '%d %f\n' "'" '"'; echo $?`, stderr: "exact" },
  { name: "not-numeric", script: String.raw`${P} '%d|%d|%d\n' abc 12abc '12 '; echo $?`, stderr: "exact" },
  { name: "not-numeric-2", script: String.raw`${P} '%i|%d|%x|%d\n' 1.5 - 0x 08; echo $?`, stderr: "exact" },
  {
    name: "integer-range",
    script: String.raw`${P} '%d %d %u %u %o\n' 99999999999999999999 -9223372036854775809 18446744073709551616 -18446744073709551615 0777777777777777777777777; echo $?`,
    stderr: "exact"
  },
  { name: "integer-limits", script: String.raw`${P} '%d %d %x %o\n' -9223372036854775808 9223372036854775807 -1 -1` },
  { name: "empty-number", script: String.raw`${P} '%d|%f|%s|\n' '' ''; echo $?` },
  { name: "floats", script: String.raw`${P} '%f|%e|%E|%g|%G|%F\n' 3.14159 31415.9 0.000123 1e-5 1e20 2.5` },
  { name: "float-long-double", script: String.raw`${P} '%.20f %.30f %.40f\n' 0.1 0.1 0.3` },
  { name: "float-exponent-precision", script: String.raw`${P} '%.40e\n' 1e-300` },
  { name: "float-huge", script: String.raw`${P} '%f\n' 1e400` },
  { name: "float-max", script: String.raw`${P} '%g %e\n' 1e4932 1.18973149535723176508575932662800702e4932` },
  { name: "float-range", script: String.raw`${P} '%f %e %e\n' 1e5000 1.2e4932 3e-4966; echo $?`, stderr: "exact" },
  { name: "float-subnormal", script: String.raw`${P} '%a\n' 1e-4940; echo $?`, stderr: "exact" },
  { name: "float-rounding", script: String.raw`${P} '%.0f %.0f %.0f %.0e %#.0e %#.0f\n' 0.5 1.5 2.5 12345 12345 3` },
  {
    name: "float-g",
    script: String.raw`${P} '%g %g %g %g %#g %#.3g %.3g %.10g %.0g %.1g %#.0g %g\n' 100000 1000000 0.0001 0.00001 1 1 2.5e-5 1234567.891 5 15 5 0.000123456789`
  },
  { name: "float-forms", script: String.raw`${P} '%f|%f|%f|%f|%f|%f|%f\n' 0x10 0x1.8p1 .5 5. -.5e-1 "'a" ' 1.5'` },
  {
    name: "float-special",
    script: String.raw`${P} '%f %f %e %E %f %f|%5f|%-6f|%06f\n' infinity -INF inf inf -nan NaN inf inf inf`
  },
  {
    name: "float-bad",
    script: String.raw`${P} '%f|%f|%f|%f|%f|%f\n' abc 1.5x nanx 1e 1e+ .; echo $?`,
    stderr: "exact"
  },
  { name: "float-hex", script: String.raw`${P} '%a %A %a %a %a %.3a %.0a %#a %20a|\n' 1 0.1 0 -0 3 0.1 1.5 1 1` },
  {
    name: "float-flags",
    script: String.raw`${P} '%-08.3f|%+.3e|%08.2f|% f|%+g|%010.3e|%#x\n' 3.14159 0 -3.14159 1 2 -1234.5 0`
  },
  { name: "float-length-modifiers", script: String.raw`${P} '%ld %hd %lld %Lf %jd %zd %hhd %td\n' 1 2 3 4.5 6 7 8 9` },
  { name: "q-modifier-is-conversion", script: String.raw`${P} '%qd\n' 3` },
  { name: "strings", script: String.raw`${P} '%10.3s|%-5s|%s|%.0s|%5s|\n' abcdef ab '' gone x` },
  { name: "chars", script: String.raw`${P} '%c%c|%5c|%-3c|\n' hello '' x y` },
  { name: "char-missing", script: String.raw`${P} '%d%c\n' 5` },
  {
    name: "star",
    script: String.raw`${P} '%*d|%-*d|%.*f|%*.*s|%-*s|%.*d|%*d|\n' 5 1 4 2 2 3.14159 6 2 abc -3 x -3 7 -4 7`
  },
  { name: "star-bad", script: String.raw`${P} '%*d|%.*d\n' x 5 1.5 5; echo $?`, stderr: "exact" },
  { name: "star-zero-pad", script: String.raw`${P} '%0*d\n' 5 3` },
  { name: "reuse", script: String.raw`${P} '%s %s\n' a b c` },
  { name: "reuse-numbers", script: String.raw`${P} '%d %d\n' 1 2 3` },
  { name: "missing-args", script: String.raw`${P} '%s|%d|%s|%f\n'` },
  { name: "no-conversions-excess", script: String.raw`${P} 'plain\n' a b; echo $?`, stderr: "exact" },
  { name: "percent-excess", script: String.raw`${P} '%%\n' a; echo $?`, stderr: "exact" },
  { name: "percent", script: String.raw`${P} '%%%s%%\n' x` },
  { name: "escapes", script: String.raw`${P} 'a\tb\\c\"d\101\0101\x41\e|\a\b\f\r\v|\q\?|\x4142|\777|\400\n'` },
  { name: "escape-nul", script: String.raw`${P} '\0\00\000\0000|'` },
  { name: "escape-backslash-end", script: String.raw`${P} 'a\'` },
  { name: "escape-hex-missing", script: String.raw`${P} 'ab\xg\n'; echo $?`, stderr: "exact" },
  { name: "escape-hex-missing-end", script: String.raw`${P} '\x41\x4G\x\n'; echo $?`, stderr: "exact" },
  {
    name: "escape-unicode",
    script: String.raw`${P} '${U}00e9|${U}0024|${U}0040|${U}0060|${U}00a0|${U}FFFF|\U0001F600|\U0010FFFF|\U00110000\n'`
  },
  { name: "escape-unicode-invalid", script: String.raw`${P} 'x${U}0041\n'; echo $?`, stderr: "exact" },
  { name: "escape-unicode-surrogate", script: String.raw`${P} 'x\U0000dfff\n'; echo $?`, stderr: "exact" },
  { name: "escape-unicode-short", script: String.raw`${P} 'x${U}12g\n'; echo $?`, stderr: "exact" },
  { name: "stop-format", script: String.raw`${P} 'x\c y %s' z; echo; ${P} 'A\c%s' x` },
  {
    name: "b-escapes",
    script: String.raw`${P} '%b|\n' '\0101\101\x41\e\q' '\1\12\123\1234' '\0777\0400' '\8\9\0a' 'a\'`
  },
  { name: "b-nul", script: String.raw`${P} '%b|' '\0\00\000\0000\00000'` },
  { name: "b-stop", script: String.raw`${P} '%b|\n' 'a\cb' more; ${P} 'a%bc\n' 'x\cy'; ${P} '%s %b %s\n' a 'b\c' c d` },
  { name: "b-hex-missing", script: String.raw`${P} '%b|%b\n' '\x41\x4G\x' b; echo $?`, stderr: "exact" },
  { name: "b-unicode", script: String.raw`${P} '%b|%b\n' '${U}00e9' '${U}0041'; echo $?`, stderr: "exact" },
  {
    name: "q",
    script: String.raw`${P} '%q\n' 'a b' "it's" '' 'a$b' '~a' 'a~' '#a' 'a#' -a 'a=b' a,b '!' '*' "a'b\"c" '{a}' a@b % '^' 'a\b'`
  },
  {
    name: "q-more",
    script: String.raw`${P} '%q\n' "it's \$x" "it's!" "a b'c" "'" "''" ' ' 'a|b' 'a&b' 'a;b' 'a<b' 'a(b' 'a?b' 'a[b' 'a]b' 'a}b' 'a:b' 'a+b' '=a' '@a' ':a' '+a' ',a' 'a"b' 'a$'`
  },
  {
    name: "q-unprintable",
    script: String.raw`${P} '%q\n' "$PATH" "a	b" 'x
' "$HOME"`
  },
  {
    name: "invalid-conversion",
    script: String.raw`${P} 'ab%zc'; echo " $?"; ${P} 'ab%5'; echo " $?"; ${P} '%'; echo " $?"`,
    stderr: "exact"
  },
  {
    name: "invalid-flags",
    script: String.raw`${P} 'x%#s|'; echo " $?"; ${P} '%.3c'; echo " $?"; ${P} '%#d'; echo " $?"; ${P} "%'s"; echo " $?"; ${P} '%5b'; echo " $?"; ${P} '%-q'; echo " $?"; ${P} '%5%'; echo " $?"; ${P} '%z\n' 1; echo " $?"`,
    stderr: "exact"
  },
  {
    name: "valid-flags",
    script: String.raw`${P} "%+u|% u|%+x|%'d|%Id|%'f|%I d|%+s|% c|\n" 2 3 255 1234567 5 1234.5 5 s c`
  },
  { name: "missing-operand", script: `${P}; echo $?`, stderr: "exact" },
  { name: "double-dash", script: String.raw`${P} -- '%s\n' x; ${P} --; echo $?` },
  { name: "option-like-format", script: String.raw`${P} -v x; echo " $?"; ${P} --help x; echo " $?"`, stderr: "exact" },
  { name: "help-version-status", script: `${P} --help >/dev/null; echo $?; ${P} --version >/dev/null; echo $?` },
  { name: "args-utf8", script: String.raw`${P} '%s|%c|%.1s|%d\n' café é é "'é"; echo $?`, stderr: "exact" }
];
