import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "plain", script: "ls" },
  { name: "all", script: "ls -a" },
  { name: "almost-all", script: "ls -A" },
  { name: "one-per-line", script: "ls -1 dir" },
  { name: "operands-files-then-dirs", script: "ls b.txt dir a.txt dir/sub" },
  { name: "single-dir-no-header", script: "ls dir/sub" },
  { name: "empty-dir", script: "ls -A dir/empty; echo status $?" },
  { name: "recursive", script: "ls -R" },
  { name: "recursive-all", script: "ls -RA dir" },
  { name: "directory", script: "ls -d dir dirlink . ro" },
  { name: "directory-default", script: "ls -d" },
  { name: "long-numeric", script: "ls -n" },
  { name: "long-numeric-all-dir", script: "ls -na dir" },
  { name: "long-dir-itself", script: "ls -nd dir ro dir/empty" },
  { name: "long-symlinks", script: "ls -n link dirlink broken" },
  { name: "symlink-dir-operand", script: "ls dirlink" },
  { name: "symlink-dir-operand-long", script: "ls -n dirlink" },
  { name: "long-human", script: "ls -nh dir bin.dat" },
  { name: "long-recursive", script: "ls -nR dir" },
  { name: "time-sort", script: "ls -t" },
  { name: "time-sort-reverse", script: "ls -tr old.txt new.txt a.txt" },
  { name: "time-sort-long", script: "ls -nt old.txt new.txt b.txt" },
  { name: "size-sort", script: "ls -S" },
  { name: "size-sort-long", script: "ls -nS dir" },
  { name: "size-then-time", script: "ls -S -t old.txt new.txt bin.dat" },
  { name: "time-then-size", script: "ls -t -S old.txt new.txt bin.dat" },
  { name: "reverse", script: "ls -r" },
  { name: "reverse-recursive", script: "ls -rR dir" },
  { name: "classify", script: "ls -F" },
  { name: "classify-long", script: "ls -nF link dirlink broken script.sh dir" },
  { name: "classify-dir-operand", script: "ls -F dir" },
  { name: "size", script: "ls -s dir" },
  { name: "size-human", script: "ls -sh bin.dat a.txt dir" },
  { name: "size-one", script: "ls -s1 a.txt empty" },
  { name: "size-long", script: "ls -sn a.txt empty" },
  { name: "spaces-not-tty", script: "ls -1 'space name.txt' a.txt" },
  { name: "dotfile-operand", script: "ls .hidden dir/.dot" },
  { name: "missing", script: "ls nope; echo status $?", stderr: "exact" },
  { name: "missing-mixed", script: "ls a.txt nope dir; echo status $?", stderr: "exact" },
  { name: "broken-symlink-operand", script: "ls broken; echo status $?" },
  { name: "read-only-dir", script: "ls -n ro" },
  { name: "color-always", script: "TERM=xterm ls --color=always" },
  { name: "color-always-classify", script: "TERM=xterm ls --color=always -F dir" },
  { name: "color-always-long", script: "TERM=xterm ls --color=always -n link dirlink broken script.sh empty dir" },
  { name: "color-bare", script: "TERM=xterm ls --color dir" },
  { name: "color-never", script: "TERM=xterm ls --color=never dir" },
  { name: "color-auto-not-tty", script: "TERM=xterm ls --color=auto dir" },
  { name: "color-no-term", script: "ls --color=always dir" },
  { name: "color-ls-colors-env", script: "LS_COLORS='di=01;35:*.js=33' ls --color=always dir" },
  { name: "color-always-recursive", script: "TERM=xterm ls --color=always -R dir ro" },
  { name: "color-classify-long-links", script: "TERM=xterm ls --color=always -nF dirlink link broken" },
  {
    name: "color-ls-colors-orphan",
    script: "LS_COLORS='or=31:mi=05:ln=target' ls --color=always -n link broken dirlink"
  },
  { name: "color-bad", script: "ls --color=sometimes; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "ls -z; echo status $?", stderr: "exact" },
  { name: "bad-long-option", script: "ls --zzz; echo status $?", stderr: "exact" },
  { name: "file-operand-long", script: "ls -n a.txt 'space name.txt' empty bin.dat" },
  { name: "long-total-recursive-empty", script: "ls -n dir/empty" },
  { name: "dir-trailing-slash", script: "ls dirlink/" },
  { name: "dot-dot", script: "ls -d .. ." },
  { name: "columns-width-40", script: "ls -C -w 40" },
  { name: "columns-width-30-dir", script: "ls -C -w 30 dir" },
  { name: "columns-width-wide", script: "ls -C -w 200" },
  { name: "columns-width-zero", script: "ls -C -w 0" },
  { name: "columns-narrow", script: "ls -C -w 5 dir" },
  { name: "across-width-40", script: "ls -x -w 40" },
  { name: "columns-size-classify", script: "ls -C -w 50 -sF dir" },
  { name: "columns-all", script: "ls -Ca -w 60" },
  { name: "columns-color", script: "TERM=xterm ls -C -w 50 --color=always" },
  { name: "columns-reverse", script: "ls -Cr -w 50" },
  {
    name: "columns-shell-escape",
    script: "touch \"it's\" 'a$b' '#c' 'd~' && ls -C -w 50 --quoting-style=shell-escape"
  },
  { name: "one-shell-escape", script: "touch \"it's\" 'a$b' '#c' 'd~' && ls --quoting-style=shell-escape" },
  { name: "shell-escape-always", script: "ls --quoting-style=shell-escape-always dir" },
  {
    name: "shell-escape-utf8",
    script:
      "ls --quoting-style=shell-escape utf8.txt && touch 'caf\u00e9' && ls --quoting-style=shell-escape -C -w 40 'caf\u00e9' a.txt"
  },
  { name: "long-shell-escape", script: "ls -n --quoting-style=shell-escape a.txt 'space name.txt' link" },
  { name: "quoting-bad", script: "ls --quoting-style=bogus; echo status $?" },
  {
    name: "quoting-styles",
    script:
      "touch \"it's\" 'a$b' 'caf\u00e9' 'x\\y' 'q\"r' && ls --quoting-style=c && ls --quoting-style=escape && ls --quoting-style=shell && ls --quoting-style=shell-always && ls --quoting-style=literal"
  },
  { name: "width-bad", script: "ls -w x; echo status $?", stderr: "exact" },
  { name: "long-overrides-columns", script: "ls -C -l -n dir/sub && ls -n -C -w 40 dir/sub" },
  { name: "recursive-dot-operand", script: "cd dir && ls -R ." },
  {
    name: "unreadable-dir",
    script: "chmod 000 dir/empty; ls dir/empty; echo status $?; chmod 755 dir/empty",
    stderr: "exact"
  }
];

export const DEVIATIONS: Deviations = {
  "long-numeric":
    "the kernel reports 8 blocks for a symlink where Linux tmpfs stores short targets inline and reports 0, so the total counts 12K more for the tree's three symlinks"
};
