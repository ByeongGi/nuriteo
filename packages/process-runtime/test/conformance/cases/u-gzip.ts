import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "roundtrip", script: "gzip a.txt && ls a.txt* && gzip -d a.txt.gz && cat a.txt && ls a.txt*" },
  { name: "keep", script: "gzip -k a.txt && ls a.txt a.txt.gz" },
  { name: "stdout", script: "gzip -c a.txt | gzip -dc" },
  { name: "stdin-pipe", script: "cat lines.txt | gzip | gunzip" },
  { name: "zcat", script: "gzip -c a.txt > x.gz && zcat x.gz x.gz" },
  { name: "zcat-suffixless", script: "gzip -c a.txt > x.gz && zcat x" },
  { name: "gunzip-c", script: "gzip -c b.txt > x.gz && gunzip -c x.gz && ls x.gz" },
  {
    name: "mode-mtime",
    script:
      "chmod 640 old.txt && gzip old.txt && stat -c '%n %a %Y' old.txt.gz && gunzip old.txt.gz && stat -c '%n %a %Y' old.txt"
  },
  { name: "exists", script: "gzip -k a.txt; gzip -k a.txt; echo status $?", stderr: "exact" },
  { name: "force", script: "gzip -k a.txt; gzip -kf a.txt; echo status $?; gzip -dc a.txt.gz" },
  { name: "dir", script: "gzip dir; echo status $?", stderr: "exact" },
  {
    name: "recursive",
    script: "gzip -r dir && find dir | sort && gunzip -r dir && find dir | sort && cat dir/sub/deep.txt"
  },
  { name: "missing", script: "gzip nope; echo status $?", stderr: "exact" },
  { name: "missing-d", script: "gzip -d nope.gz; echo status $?", stderr: "exact" },
  { name: "unknown-suffix", script: "gunzip a.txt; echo status $?", stderr: "exact" },
  { name: "unknown-suffix-q", script: "gunzip -q a.txt; echo status $?", stderr: "exact" },
  { name: "not-gzip", script: "cp a.txt x.gz; gunzip x.gz; echo status $?; ls x*", stderr: "exact" },
  { name: "not-gzip-stdin", script: "gzip -d < a.txt; echo status $?", stderr: "exact" },
  { name: "suffix-tgz", script: "gzip -c a.txt > a.tgz && gunzip a.tgz && ls a.t*" },
  { name: "suffix-S", script: "gzip -S .zz a.txt && ls a.txt* && gunzip -S .zz a.txt.zz && cat a.txt" },
  { name: "already-gz", script: "gzip -c a.txt > x.gz; gzip x.gz; echo status $?", stderr: "exact" },
  { name: "test", script: "gzip -c a.txt > x.gz && gzip -t x.gz; echo status $?" },
  { name: "symlink", script: "gzip link; echo status $?", stderr: "exact" },
  { name: "symlink-f", script: "gzip -f link; echo status $?; ls a.txt* link*" },
  {
    name: "levels",
    script:
      "for l in 1 6 9; do gzip -$l -c bin.dat | gunzip | cmp - bin.dat && gzip -$l -c lines.txt | gunzip | cmp - lines.txt; done; echo status $?"
  },
  { name: "fast-best", script: "gzip --fast -c a.txt | gunzip && gzip --best -c a.txt | gunzip" },
  { name: "empty", script: "gzip -c empty | gunzip | wc -c; gzip empty && ls empty*" },
  { name: "many", script: "gzip a.txt b.txt && ls a.txt* b.txt* && gunzip a.txt.gz b.txt.gz && cat a.txt b.txt" },
  { name: "concat", script: "gzip -c a.txt > x.gz && gzip -c b.txt >> x.gz && gunzip -c x.gz" },
  { name: "stdout-tty-check", script: "gzip < a.txt | wc -c | tr -d ' ' | grep -q . && echo wrote" },
  { name: "dash-operand", script: "gzip -c - < a.txt | gunzip -c -" },
  { name: "fx-hello", script: "gzip -dc", stdinBase64: "H4sIAAAAAAAAA8tIzcnJ5wIAIDA6NgYAAAA=" },
  {
    name: "fx-multi",
    script: "gzip -dc",
    stdinBase64: "H4sIAAAAAAAAA8vPS+UCAJ+oF/gEAAAAH4sIAAAAAAAAAyspz+cCAHQIF5YEAAAA"
  },
  {
    name: "fx-crc",
    script: "gzip -dc; echo status $?",
    stderr: "exact",
    stdinBase64: "H4sIAAAAAAAAA8tIzcnJ5wIAATA6NgYAAAA="
  },
  {
    name: "fx-trailing",
    script: "gzip -dc; echo status $?",
    stderr: "exact",
    stdinBase64: "H4sIAAAAAAAAA8tIzcnJ5wIAIDA6NgYAAABnYXJiYWdl"
  },
  { name: "fx-short", script: "gzip -dc; echo status $?", stderr: "exact", stdinBase64: "H4sIAAAAAAAAA8tIzcnJ" },
  {
    name: "fx-test-crc",
    script: "gzip -t; echo status $?",
    stderr: "exact",
    stdinBase64: "H4sIAAAAAAAAA8tIzcnJ5wIAATA6NgYAAAA="
  },
  {
    name: "fx-named-N",
    script: "cat > x.gz && gunzip -N x.gz; ls named.txt x* 2>&1; stat -c '%n %Y' named.txt",
    stdinBase64: "H4sICCV9k2UAA25hbWVkLnR4dADLSM3JyecCACAwOjYGAAAA"
  },
  {
    name: "fx-named-default",
    script: "cat > x.gz && touch -d @1700000000 x.gz && gunzip x.gz && stat -c '%n %Y' x",
    stdinBase64: "H4sICCV9k2UAA25hbWVkLnR4dADLSM3JyecCACAwOjYGAAAA"
  },
  {
    name: "fx-list",
    script: "cat > x.gz && gzip -l x.gz",
    stdinBase64: "H4sICCV9k2UAA25hbWVkLnR4dADLSM3JyecCACAwOjYGAAAA"
  },
  { name: "fx-zcat", script: "zcat", stdinBase64: "H4sIAAAAAAAAA8vPS+UCAJ+oF/gEAAAAH4sIAAAAAAAAAyspz+cCAHQIF5YEAAAA" },
  { name: "fx-gunzip-stdin", script: "gunzip", stdinBase64: "H4sIAAAAAAAAA8tIzcnJ5wIAIDA6NgYAAAA=" },
  { name: "zcat-f-plain", script: "zcat -f a.txt" },
  { name: "zcat-plain", script: "zcat a.txt; echo status $?", stderr: "exact" },
  { name: "help-bad", script: "gzip --nope; echo status $?", stderr: "exact" }
];
