import type { Case } from "../cases.ts";

/**
 * GNU find lists a directory in the order getdents returns it, which differs between the kernel
 * (byte order) and Linux tmpfs (reverse creation order). Cases that list several entries of one
 * directory therefore count them (`grep -c`) or pick one out (`grep -x`), or use a directory with
 * one entry (`dir/sub` holds two, `ro` one).
 */
export const CASES: readonly Case[] = [
  { name: "single-file", script: "find a.txt" },
  { name: "single-dir", script: "find ro" },
  { name: "count-all", script: "find . | grep -c ." },
  { name: "count-dir", script: "find dir | grep -c ." },
  {
    name: "has-paths",
    script: "find . | grep -c -x -e ./dir/sub/deep.txt -e ./.hidden -e './space name.txt' -e . -e ./dirlink"
  },
  { name: "no-dot-prefix", script: "find dir | grep -x -e dir -e dir/sub/z.js" },
  { name: "trailing-slash", script: "find dir/ -name z.js; find ro/" },
  { name: "name", script: "find . -name '*.json'; find . -name 'deep*'" },
  { name: "name-dotfiles", script: "find . -name '.*'| grep -c .; find dir -name '*dot'" },
  { name: "name-bracket", script: "find . -name '[xy].js'" },
  { name: "name-escape", script: "find . -name 'a\\.txt'" },
  { name: "iname", script: "find . -iname 'A.TXT'" },
  { name: "path", script: "find . -path './dir/sub/*' -name '*.txt'; find . -path '*sub*' | grep -c ." },
  { name: "ipath", script: "find . -ipath './DIR/SUB/DEEP.TXT'; find . -wholename './dir/x.js'" },
  { name: "type-f", script: "find . -type f | grep -c .; find dir -type f -name '*.js' | grep -c ." },
  { name: "type-d", script: "find . -type d | grep -c .; find dir/sub -type d" },
  { name: "type-l", script: "find . -type l | grep -c .; find . -type l -name 'dir*'" },
  { name: "type-list", script: "find . -maxdepth 1 -type l,d | grep -c ." },
  { name: "type-bad", script: "find . -type q; echo $?", stderr: "exact" },
  {
    name: "maxdepth",
    script: "find . -maxdepth 0; find dir -maxdepth 1 | grep -c .; find . -maxdepth 1 -name deep.txt"
  },
  {
    name: "mindepth",
    script:
      "find dir -mindepth 2 | grep -c sub/; find dir/sub -mindepth 1 -name z.js; find dir -mindepth 1 -maxdepth 1 | grep -c sub"
  },
  { name: "depth", script: "find dir/sub -depth -name sub; find ro -depth" },
  { name: "empty", script: "find . -empty; find . -empty -type f" },
  {
    name: "size",
    script:
      "find . -maxdepth 1 -size 0 -type f; find . -size +10 -type f -name '*.txt'; find . -name 'lines.txt' -size -2"
  },
  {
    name: "size-units",
    script:
      "find . -type f -size 17c | grep -c .; find . -type f -size -1k -name a.txt; find . -size +100c -size -300c -type f; find bin.dat -size 1k"
  },
  { name: "newer", script: "find . -maxdepth 1 -newer a.txt -type f; find . -maxdepth 1 ! -newer old.txt -type f" },
  {
    name: "mtime",
    script: "find old.txt new.txt a.txt -mtime +100; find . -maxdepth 1 -mtime -1 | grep -c .; find a.txt -mmin +5"
  },
  {
    name: "perm",
    script:
      "find . -perm 755 -type f; find . -perm -444 -name a.txt; find ro -perm /222; find ro -perm -u=r -type f; find . -perm u=rwx,g=rx,o=rx -type f"
  },
  {
    name: "user",
    script: "find a.txt -uid 1000; find a.txt -user 1000; find a.txt -gid 1000 -group 1000; find a.txt -user 0; echo $?"
  },
  { name: "links", script: "find a.txt -links 1; find dir/sub -links 2" },
  {
    name: "not",
    script:
      "find dir/sub ! -name '*.js' | grep -c .; find dir/sub -not -type d -name 'z*'; find dir/sub ! -type d ! -name '*.js'"
  },
  {
    name: "and-or",
    script:
      "find dir/sub -name '*.js' -o -name '*.txt' | grep -c .; find dir/sub -type f -a -name 'z*'; find dir/sub -type f -and -name 'd*'; find dir/sub -name z.js -or -name nothing"
  },
  {
    name: "or-print",
    script:
      "find dir/sub -name '*.js' -print -o -name '*.txt' -print | grep -c .; find dir/sub -type d -print -o -name z.js -print | grep -c ."
  },
  { name: "precedence", script: "find dir/sub -name z.js -o -name deep.txt -print" },
  {
    name: "parens",
    script:
      "find dir/sub \\( -name '*.js' -o -name '*.txt' \\) -print | grep -c .; find dir/sub ! \\( -name '*.js' -o -type d \\)"
  },
  { name: "comma", script: "find dir/sub/z.js -print , -print" },
  { name: "true-false", script: "find a.txt -true; find a.txt -false; echo $?" },
  { name: "print0", script: "find dir/sub -name z.js -print0 | cat -A; echo" },
  {
    name: "prune",
    script:
      "find dir -name sub -prune -o -type f -print | grep -c .; find dir -path dir/sub -prune -o -name '*.js' -print"
  },
  { name: "prune-print", script: "find dir -name sub -prune" },
  { name: "quit", script: "find dir/sub -name '*.js' -quit; find a.txt -print -quit -print" },
  { name: "exec", script: "find dir/sub -name z.js -exec cat {} \\;" },
  { name: "exec-embedded", script: "find dir/sub -name z.js -exec sed -n 1F './{}' \\;" },
  { name: "exec-status", script: "find a.txt b.txt -exec grep -q alpha {} \\; -print" },
  { name: "exec-plus", script: "find dir/sub -type f -exec grep -c e {} + | grep -c :" },
  {
    name: "exec-plus-args",
    script: "find a.txt -exec grep -c a b.txt {} + ; find a.txt b.txt -exec grep -H alpha {} +"
  },
  { name: "exec-plus-fail", script: "find a.txt -exec false {} +; echo $?" },
  { name: "exec-not-found", script: "find a.txt -exec nosuchcmd {} \\; ; echo $?" },
  { name: "exec-missing-terminator", script: "find a.txt -exec cat {}; echo $?", stderr: "exact" },
  {
    name: "execdir",
    script:
      "find dir/sub -name z.js -execdir sed -n 1F {} \\;; find dir/sub -name deep.txt -execdir cat {} \\;; find dir/sub -name z.js -execdir sed -n 1F {} +"
  },
  {
    name: "ok",
    script: "find dir/sub -name z.js -ok cat {} \\;; find dir/sub -name z.js -ok cat {} \\;",
    stdin: "y\nn\n"
  },
  { name: "delete", script: "find dir -name '*.js' -delete; find dir | grep -c js; find dir/sub" },
  {
    name: "delete-dir",
    script:
      "find dir/empty -delete; find dir -name empty | grep -c .; find dir/sub -delete; find dir -name sub; echo $?"
  },
  { name: "delete-nonempty", script: "find dir -maxdepth 0 -delete; echo $?" },
  { name: "printf-basic", script: "find dir/sub -name z.js -printf '%p|%f|%h|%P|%H|%d|%s|%m|%y\\n'" },
  { name: "printf-more", script: "find link -printf '%y %Y %l %M\\n'; find ro -printf '%M %m %U %G %n\\n' -prune" },
  { name: "printf-time", script: "find a.txt -printf '%t|%T@|%TY-%Tm-%Td %TH:%TM:%TS|%TF %TT|%Tk\\n'" },
  { name: "printf-width", script: "find a.txt -printf '[%10p][%-8s][%5d]\\n'" },
  { name: "printf-escapes", script: "find a.txt -printf 'a\\tb\\\\c%%\\0' | cat -A; echo" },
  { name: "follow-L", script: "find -L dirlink -name z.js; find -L . -type l; find -L . -name 'dirlink' -type d" },
  { name: "follow-H", script: "find -H dirlink -name z.js; find -H link -type f; find link -type l" },
  { name: "follow-P", script: "find -P dirlink; find dirlink -name z.js" },
  { name: "broken-symlink", script: "find -L broken; echo $?; find broken -type l" },
  { name: "xtype", script: "find . -maxdepth 1 -xtype l; find . -maxdepth 1 -xtype d -name 'dir*' | grep -c ." },
  { name: "readable", script: "find ro -writable; find ro/locked.txt -readable; find script.sh -executable" },
  { name: "missing-start", script: "find nope; echo $?", stderr: "exact" },
  { name: "missing-and-present", script: "find nope a.txt; echo $?", stderr: "exact" },
  { name: "unknown-predicate", script: "find . -foo; echo $?", stderr: "exact" },
  { name: "missing-argument", script: "find . -name; echo $?", stderr: "exact" },
  { name: "paths-after-expression", script: "find -name a.txt dir; echo $?", stderr: "exact" },
  { name: "bad-operator", script: "find . -o -print; echo $?" },
  { name: "unbalanced-paren", script: "find . \\( -print; echo $?" },
  { name: "no-path", script: "find -maxdepth 1 -name a.txt" },
  { name: "dot-start", script: "find . -maxdepth 0 -printf '%p %P %f\\n'" },
  { name: "space-name", script: "find . -name 'space*' -exec cat {} \\;" },
  { name: "maxdepth-bad", script: "find . -maxdepth x; echo $?", stderr: "exact" },
  { name: "help", script: "find --help >/dev/null; echo $?" },
  { name: "order", script: "find dir/sub; find dir -maxdepth 1" }
];

export const DEVIATIONS = {
  order:
    "directory order: the kernel's getdents64 returns names in byte order, Linux tmpfs in reverse creation order, and GNU find does not sort; the same entries appear"
};
