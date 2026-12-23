import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "octal", script: "chmod 600 a.txt && stat -c '%a' a.txt" },
  { name: "octal-leading-zeros", script: "chmod 0755 a.txt && chmod 00644 b.txt && stat -c '%a' a.txt b.txt" },
  {
    name: "octal-special",
    script: "chmod 4755 a.txt && chmod 1777 dir/empty && chmod 2711 b.txt && stat -c '%a %A' a.txt dir/empty b.txt"
  },
  { name: "octal-dir-keeps-setgid", script: "chmod 2755 dir/empty && chmod 755 dir/empty && stat -c '%a' dir/empty" },
  { name: "symbolic-add", script: "chmod u+x,go-w a.txt && stat -c '%a' a.txt" },
  { name: "symbolic-set", script: "chmod a=r a.txt && stat -c '%a' a.txt" },
  { name: "symbolic-set-empty", script: "chmod go= a.txt && stat -c '%a' a.txt" },
  {
    name: "symbolic-copy",
    script: "chmod 750 a.txt && chmod o=u a.txt && chmod g=o-x b.txt && stat -c '%a' a.txt b.txt"
  },
  {
    name: "symbolic-big-x",
    script: "chmod a-x script.sh && chmod +X a.txt dir/empty script.sh && stat -c '%a %n' a.txt dir/empty script.sh"
  },
  { name: "symbolic-big-x-file-with-x", script: "chmod u+x,go-x a.txt && chmod go+X a.txt && stat -c '%a' a.txt" },
  { name: "symbolic-umask-plus", script: "chmod 600 a.txt && chmod +x a.txt && stat -c '%a' a.txt" },
  { name: "symbolic-umask-equals", script: "chmod =rw a.txt; echo status $?; stat -c '%a' a.txt", stderr: "exact" },
  {
    name: "symbolic-umask-minus",
    script: "chmod 666 a.txt && chmod -w a.txt; echo status $?; stat -c '%a' a.txt",
    stderr: "exact"
  },
  {
    name: "symbolic-setuid-sticky",
    script: "chmod u+s,g+s a.txt && chmod +t dir/empty && chmod o+t b.txt && stat -c '%a' a.txt dir/empty b.txt"
  },
  { name: "symbolic-multiple-ops", script: "chmod u-w+x a.txt && stat -c '%a' a.txt" },
  { name: "symbolic-list", script: "chmod u=rw,g=r,o=r,a+x a.txt && stat -c '%a' a.txt" },
  { name: "dash-mode", script: "chmod -x script.sh && chmod -r a.txt && stat -c '%a' script.sh a.txt" },
  {
    name: "dash-mode-recursive",
    script: "chmod -R -w dir/sub && stat -c '%a %n' dir/sub dir/sub/z.js; chmod -R u+w dir/sub"
  },
  {
    name: "recursive",
    script: "chmod -R go-rx dir && stat -c '%a %n' dir dir/sub dir/sub/deep.txt dir/x.js dir/empty"
  },
  {
    name: "recursive-skips-symlinks",
    script: "mkdir t && ln -s ../a.txt t/l && chmod -R 700 t && stat -c '%a %n' t a.txt"
  },
  { name: "symlink-operand", script: "chmod 600 link && stat -c '%a' a.txt" },
  { name: "dangling-symlink", script: "chmod 600 broken; echo status $?", stderr: "exact" },
  { name: "verbose", script: "chmod -v 600 a.txt b.txt && chmod -v 600 a.txt" },
  { name: "changes", script: "chmod 644 b.txt && chmod -c 600 a.txt b.txt && chmod -c 600 a.txt" },
  { name: "verbose-recursive-chain", script: "mkdir -p t/u && chmod -Rv 700 t" },
  { name: "verbose-special", script: "chmod -v 4755 a.txt" },
  { name: "missing", script: "chmod 600 nope; echo status $?", stderr: "exact" },
  { name: "silent", script: "chmod -f 600 nope; echo status $?" },
  { name: "invalid-mode", script: "chmod 999 a.txt; echo status $?", stderr: "exact" },
  { name: "invalid-symbolic", script: "chmod u+z a.txt; echo status $?", stderr: "exact" },
  { name: "missing-operand", script: "chmod; echo status $?", stderr: "exact" },
  { name: "missing-file-operand", script: "chmod 644; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "chmod -z 644 a.txt; echo status $?", stderr: "exact" },
  { name: "readonly-dir-entry", script: "chmod 600 ro/locked.txt && stat -c '%a' ro/locked.txt" },
  { name: "reference-to-dir-zero", script: "chmod 0 dir/empty && stat -c '%a %A' dir/empty && chmod 755 dir/empty" }
];

export const DEVIATIONS: Deviations = {};
