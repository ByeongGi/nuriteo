import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "copies", script: "tee out1 out2; cat out1 out2", stdin: "hello\nworld\n" },
  { name: "no-files", script: "tee", stdin: "just stdout\n" },
  { name: "append", script: "tee -a a.txt; cat a.txt", stdin: "appended\n" },
  { name: "overwrite", script: "tee a.txt > /dev/null; cat a.txt", stdin: "new\n" },
  { name: "dash-is-a-file", script: "tee - ; cat ./-", stdin: "x\n" },
  { name: "binary", script: "tee copy < bin.dat > /dev/null; cat copy" },
  { name: "empty", script: "tee out < empty; cat out; echo status $?" },
  { name: "ignore-interrupts", script: "tee -i out; cat out", stdin: "i\n" },
  { name: "directory", script: "tee dir out; echo status $?; cat out", stdin: "d\n", stderr: "exact" },
  { name: "read-only", script: "tee ro/locked.txt; echo status $?", stdin: "r\n" },
  { name: "missing-dir", script: "tee nodir/x out; echo status $?", stdin: "m\n", stderr: "exact" },
  { name: "pipeline", script: "seq 1 5000 | tee big | tail -n 1; wc -l big" },
  { name: "reader-leaves", script: "seq 1 100000 | tee big | head -n 1; echo status $?" },
  { name: "bad-option", script: "tee -x; echo $?", stderr: "exact" }
];
