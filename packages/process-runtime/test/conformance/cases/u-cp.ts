import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "file", script: "cp a.txt c.txt && cat c.txt && stat -c '%a %s' c.txt" },
  { name: "binary", script: "cp bin.dat x && cat x" },
  { name: "empty", script: "cp empty x && stat -c '%s %F' x" },
  { name: "overwrite", script: "cp a.txt b.txt && cat b.txt" },
  { name: "into-dir", script: "cp a.txt dir && cat dir/a.txt && ls dir" },
  { name: "into-dir-slash", script: "cp a.txt dir/sub/ && ls dir/sub" },
  { name: "many-into-dir", script: "cp a.txt b.txt 'space name.txt' dir/empty && ls dir/empty" },
  { name: "many-target-not-dir", script: "cp a.txt b.txt c; echo status $?", stderr: "exact" },
  { name: "many-target-file", script: "cp a.txt b.txt empty; echo status $?", stderr: "exact" },
  { name: "dir-without-r", script: "cp dir x; echo status $?", stderr: "exact" },
  { name: "recursive", script: "cp -r dir x && ls -AR x && cat x/sub/deep.txt" },
  { name: "recursive-R", script: "cp -R dir/sub x && ls x" },
  { name: "recursive-into-existing", script: "cp -r dir/sub dir/empty && ls -R dir/empty" },
  { name: "recursive-into-self", script: "cp -r dir dir/sub; echo status $?", stderr: "exact" },
  { name: "recursive-empty", script: "cp -r dir/empty x && ls -A x; echo status $?" },
  { name: "missing", script: "cp nope x; echo status $?", stderr: "exact" },
  { name: "missing-dest", script: "cp a.txt; echo status $?", stderr: "exact" },
  { name: "no-operands", script: "cp; echo status $?", stderr: "exact" },
  { name: "same-file", script: "cp a.txt a.txt; echo status $?", stderr: "exact" },
  { name: "same-file-via-link", script: "cp a.txt link; echo status $?", stderr: "exact" },
  { name: "through-symlink-dest", script: "cp b.txt link && cat a.txt && stat -c %F link" },
  { name: "no-clobber", script: "cp -n a.txt b.txt; echo status $?; cat b.txt" },
  { name: "force", script: "chmod 444 b.txt && cp -f a.txt b.txt && cat b.txt" },
  { name: "unwritable-dest", script: "chmod 444 b.txt && cp a.txt b.txt; echo status $?", stderr: "exact" },
  { name: "verbose", script: "cp -v a.txt x && cp -v a.txt b.txt dir/empty" },
  { name: "verbose-recursive", script: "mkdir -p t/u && cp a.txt t/u/f && cp -rv t x" },
  { name: "preserve", script: "cp -p old.txt x && chmod 600 b.txt && cp -p b.txt y && stat -c '%Y %a %n' x y" },
  { name: "no-preserve-time", script: "cp old.txt x && stat -c '%a' x && ls -t x old.txt" },
  { name: "archive", script: "cp -a dir x && stat -c '%Y %a %n' x x/sub x/sub/deep.txt x/empty && ls -AR x" },
  { name: "archive-readonly", script: "cp -a ro x && stat -c '%a %n' x x/locked.txt" },
  { name: "archive-symlinks", script: "mkdir t && cp -a link dirlink broken t && ls -n t" },
  { name: "follow-symlink", script: "cp link x && stat -c '%F %s' x" },
  { name: "no-dereference", script: "cp -P link x && stat -c '%F' x && cp -d broken y && stat -c '%F %N' y" },
  { name: "broken-symlink", script: "cp broken x; echo status $?", stderr: "exact" },
  { name: "recursive-symlink-operand", script: "cp -r dirlink x && stat -c '%F' x" },
  { name: "recursive-dereference", script: "cp -rL dirlink x && ls x" },
  { name: "recursive-keeps-inner-links", script: "mkdir t && ln -s ../a.txt t/l && cp -r t x && stat -c '%F %N' x/l" },
  { name: "target-directory", script: "cp -t dir/empty a.txt b.txt && ls dir/empty" },
  { name: "target-directory-missing", script: "cp -t nope a.txt; echo status $?", stderr: "exact" },
  { name: "no-target-directory", script: "cp -rT dir/sub dir/empty && ls dir/empty" },
  { name: "no-target-directory-file", script: "cp -T a.txt dir; echo status $?", stderr: "exact" },
  { name: "dir-onto-file", script: "cp -r dir/sub a.txt; echo status $?", stderr: "exact" },
  { name: "readonly-dir-dest", script: "cp a.txt ro/; echo status $?", stderr: "exact" },
  { name: "unreadable-source", script: "chmod 0 a.txt && cp a.txt x; echo status $?", stderr: "exact" },
  {
    name: "large",
    script:
      "cp bin.dat a && cat a a a a a a a a > b && cat b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b b > c && cp c d && cat d"
  },
  { name: "dest-dir-trailing-slash-missing", script: "cp a.txt nope/; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "cp -z a b; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {
  "archive-symlinks":
    "the kernel reports 8 blocks for a symlink where Linux tmpfs stores short targets inline and reports 0, so ls -n prints total 12 for three symlinks"
};
