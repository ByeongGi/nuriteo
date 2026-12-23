import type { Case } from "../cases.ts";

/** A case diffing two made-up files `x` and `y`, sent as stdin split at a line `--`. */
function pair(name: string, options: string, x: string, y: string): Case {
  return {
    name,
    script: `cat > in; sed -n '/^--$/q;p' in > x; sed '0,/^--$/d' in > y; diff ${options} x y; echo $?`,
    stdin: `${x}--\n${y}`
  };
}

export const CASES: readonly Case[] = [
  { name: "same", script: "diff a.txt a.txt; echo $?" },
  { name: "normal", script: "diff a.txt b.txt; echo $?" },
  { name: "normal-words", script: "diff words.txt lines.txt; echo $?" },
  pair("add", "", "a\nb\n", "a\nb\nc\n"),
  pair("add-front", "", "b\nc\n", "a\nb\nc\n"),
  pair("delete", "", "a\nb\nc\n", "a\nc\n"),
  pair("change", "", "a\nb\nc\n", "a\nB\nc\n"),
  pair("change-multi", "", "1\n2\n3\n4\n5\n", "1\nx\ny\nz\n5\n"),
  pair("several-hunks", "", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n", "1\n2x\n3\n4\n5\n6\n7\n8x\n9\n10\n11\n"),
  pair("repeated-lines", "", "a\nb\na\nb\na\n", "a\na\nb\nb\na\n"),
  pair("duplicate-insert", "", "a\nb\nc\n", "a\nb\nb\nc\n"),
  pair("blank-shuffle", "", "x\n\ny\n\nz\n", "x\n\n\ny\nz\n"),
  pair("empty-left", "", "", "a\nb\n"),
  pair("empty-right", "", "a\nb\n", ""),
  { name: "noeol-both", script: "cat > c; diff noeol.txt c; echo $?", stdin: "first\nno newline at END" },
  {
    name: "noeol-left",
    script: "cat > c; diff noeol.txt c; echo $?; diff c noeol.txt; echo $?",
    stdin: "first\nno newline at end\n"
  },
  {
    name: "noeol-unified",
    script: "cat > c; diff -u --label x --label y c noeol.txt; echo $?",
    stdin: "first\nno newline at end\n"
  },
  {
    name: "noeol-context",
    script: "cat > c; diff -u --label x --label y noeol.txt c; echo $?",
    stdin: "zero\nfirst\nno newline at end"
  },
  pair(
    "unified",
    "-u --label old --label new",
    "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n",
    "1\n2\n3\nfour\n5\n6\n7\n8\n9\n10\n"
  ),
  pair(
    "unified-merge",
    "-u --label x --label y",
    "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n",
    "1\n2x\n3\n4\n5\n6\n7\n8x\n9\n10\n11\n12\n"
  ),
  pair(
    "unified-apart",
    "-u --label x --label y",
    "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n",
    "1x\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14x\n"
  ),
  pair("unified-context-1", "-U 1 --label x --label y", "1\n2\n3\n4\n5\n6\n7\n", "1\n2\n3\nX\n5\n6\n7\n"),
  pair("unified-context-0", "-U0 --label x --label y", "1\n2\n3\n4\n5\n", "1\n2\nX\n4\n5\nY\n"),
  pair("unified-empty", "-u --label x --label y", "", "a\n"),
  pair("unified-delete-all", "-u --label x --label y", "a\nb\n", ""),
  {
    name: "unified-noeol",
    script: "cat > c; diff -u --label x --label y noeol.txt c; echo $?",
    stdin: "first\nno newline"
  },
  pair("ignore-case", "-i", "Hello\nWorld\n", "hello\nthere\n"),
  pair("ignore-all-space", "-w", "a b\n  c\nd\n", "ab\nc \ne\n"),
  pair("ignore-space-change", "-b", "a  b\nc\nd \n", "a b\nc  \n d\n"),
  pair("ignore-blank-lines", "-B", "a\n\nb\n", "a\nb\n\n\n"),
  pair("ignore-blank-mixed", "-B", "a\nb\n", "a\n\nc\n"),
  pair("brief", "-q", "a\n", "b\n"),
  pair("brief-same", "-q", "a\n", "a\n"),
  pair("report-identical", "-s", "a\n", "a\n"),
  { name: "unified-header", script: "diff -u a.txt b.txt; echo $?" },
  { name: "unified-header-times", script: "diff -u old.txt new.txt; echo $?" },
  { name: "unified-label-one", script: "diff -u --label left a.txt b.txt | sed -n 1,2p" },
  { name: "stdin", script: "diff - a.txt; echo $?; diff -u a.txt - | sed 1,2d", stdin: "alpha\ngamma\n" },
  { name: "missing", script: "diff a.txt nope; echo $?", stderr: "exact" },
  { name: "missing-new-file", script: "diff -N a.txt nope; echo $?; diff -uN nope a.txt | sed 1,2d" },
  { name: "binary", script: "diff bin.dat a.txt; echo $?; diff bin.dat bin.dat; echo $?" },
  { name: "binary-text", script: "cat > x; diff -a x a.txt; echo $?", stdin: "alpha\nb\u0000ta\ngamma\n" },
  { name: "crlf", script: "cat > c; diff crlf.txt c; echo $?", stdin: "dos\nline\n" },
  { name: "dir-file", script: "cat > dir/a.txt; diff dir a.txt; echo $?; diff a.txt dir; echo $?", stdin: "alpha\n" },
  { name: "dirs-not-recursive", script: "diff dir dirlink; echo $?; diff ro dir; echo $?" },
  { name: "recursive", script: "cat > dir/sub/deep.txt; diff -r dir dirlink; echo $?", stdin: "deep alpha\n" },
  { name: "recursive-only", script: "diff -r dir/sub ro; echo $?" },
  {
    name: "recursive-unified",
    script: "cat > dir/sub/deep.txt; diff -ru dirlink/sub dir/sub | sed 's/\t.*//'; echo $?",
    stdin: "deep alpha\nnew\n"
  },
  { name: "recursive-new-file", script: "diff -rN dir/sub ro | sed 's/\t.*//'; echo $?" },
  { name: "recursive-brief", script: "diff -rq dir/sub ro; echo $?" },
  { name: "too-few", script: "diff a.txt; echo $?", stderr: "exact" },
  { name: "too-many", script: "diff a.txt b.txt c.txt; echo $?", stderr: "exact" },
  { name: "bad-option", script: "diff -k a.txt b.txt; echo $?", stderr: "exact" },
  { name: "bad-context", script: "diff -U x a.txt b.txt; echo $?", stderr: "exact" },
  { name: "space-name", script: "diff 'space name.txt' .hidden; echo $?" },
  { name: "symlink", script: "diff link a.txt; echo $?" },
  { name: "long-options", script: "diff --unified=1 --label=a --label=b --ignore-case a.txt b.txt; echo $?" },
  { name: "help", script: "diff --help >/dev/null; echo $?" }
];

export const DEVIATIONS = {
  "repeated-lines":
    "among equal-cost edit scripts diff places this insertion one line lower than GNU (2d1/4a4 against 2d1/3a3); the script is as short and applies the same; 290 of 300 random small pairs print identically (lib measurement in the report)"
};
