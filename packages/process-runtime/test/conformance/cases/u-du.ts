import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "file", script: "du a.txt bin.dat empty" },
  { name: "summarize", script: "du -s dir dir/sub" },
  { name: "summarize-human", script: "du -sh dir bin.dat" },
  { name: "summarize-bytes", script: "du -sb dir dir/sub a.txt" },
  { name: "kilobytes", script: "du -sk dir" },
  { name: "total", script: "du -c a.txt b.txt" },
  { name: "total-summarize", script: "du -sc dir/sub dir/empty" },
  { name: "total-human", script: "du -hc a.txt bin.dat" },
  { name: "all-one-entry-dir", script: "mkdir -p t/u && cp a.txt t/u/f && du -a t" },
  { name: "all-bytes", script: "du -ab dir/sub/deep.txt" },
  { name: "depth-zero", script: "du -d 0 dir" },
  { name: "max-depth", script: "mkdir -p t/u/v && du --max-depth=1 t" },
  { name: "chain", script: "mkdir -p t/u/v && cp a.txt t/u/v && du t" },
  { name: "empty-dir", script: "du dir/empty" },
  { name: "default-dot", script: "cd dir/sub && du" },
  { name: "default-dot-summarize", script: "cd dir/sub && du -s" },
  { name: "hard-link-once", script: "mkdir t && cp bin.dat t/x && ln t/x t/y && du -s t && du -sb t" },
  { name: "hard-link-twice-operands", script: "ln bin.dat h && du bin.dat h" },
  { name: "repeated-operand", script: "du -s dir/sub dir/sub" },
  { name: "missing", script: "du nope; echo status $?", stderr: "exact" },
  { name: "missing-mixed", script: "du -s a.txt nope; echo status $?", stderr: "exact" },
  { name: "summarize-with-all", script: "du -sa dir; echo status $?", stderr: "exact" },
  { name: "bad-depth", script: "du -d x dir; echo status $?", stderr: "exact" },
  { name: "bad-option", script: "du -z; echo status $?", stderr: "exact" },
  { name: "symlink-operand", script: "du -b link" },
  {
    name: "unreadable-dir",
    script: "mkdir -p t/u && chmod 0 t/u && du t; echo status $?; chmod 755 t/u",
    stderr: "exact"
  }
];

export const DEVIATIONS: Deviations = {};
