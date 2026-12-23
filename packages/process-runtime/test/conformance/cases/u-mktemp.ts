import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "file-in-dir", script: "mktemp -p dir/empty > out && stat -c '%s' out dir/empty" },
  {
    name: "template",
    script: "cd dir/empty && mktemp abc.XXXXXX > ../../out && cd ../.. && stat -c '%s' out dir/empty"
  },
  { name: "template-dir-option", script: "mktemp -p dir/empty fooXXX > out && stat -c '%s' out dir/empty" },
  { name: "dir", script: "mktemp -d -p dir/empty > out && stat -c '%s %h' out dir/empty" },
  { name: "tmpdir-env", script: "TMPDIR=dir/empty mktemp > out && stat -c '%s' out dir/empty" },
  { name: "tmpdir-option", script: "TMPDIR=dir/empty mktemp -t xyz.XXXXX > out && stat -c '%s' out dir/empty" },
  { name: "dry-run", script: "mktemp -u -p dir/empty > out && stat -c '%s' out dir/empty" },
  { name: "suffix", script: "mktemp -p dir/empty --suffix=.json XXXX > out && stat -c '%s' out dir/empty" },
  {
    name: "suffix-in-template",
    script: "mktemp -p dir/empty XXXX.txt > out; echo status $?; stat -c '%s' out dir/empty",
    stderr: "exact"
  },
  { name: "too-few-x", script: "mktemp abXX; echo status $?", stderr: "exact" },
  { name: "slash-in-template-with-p", script: "mktemp -p dir a/bXXXXXX; echo status $?", stderr: "exact" },
  { name: "missing-dir", script: "mktemp -p nope; echo status $?", stderr: "exact" },
  { name: "readonly-dir", script: "mktemp -p ro; echo status $?", stderr: "exact" },
  { name: "too-many-templates", script: "mktemp aXXX bXXX; echo status $?", stderr: "exact" },
  { name: "x-in-middle", script: "mktemp -p dir/empty aXXXb > out; echo status $?; stat -c '%s' out dir/empty" },
  {
    name: "suffix-with-x-end",
    script: "mktemp -p dir/empty --suffix=X aXXX > out; echo status $?; stat -c '%s' out dir/empty",
    stderr: "exact"
  },
  { name: "suffix-without-trailing-x", script: "mktemp --suffix=.c aXXXb; echo status $?", stderr: "exact" },
  { name: "absolute-with-tmpdir", script: "mktemp -p dir /tmp/aXXX; echo status $?", stderr: "exact" },
  { name: "t-with-slash", script: "mktemp -t a/bXXX; echo status $?", stderr: "exact" },
  { name: "dir-in-readonly", script: "mktemp -d -p ro; echo status $?", stderr: "exact" },
  { name: "dry-run-missing-dir", script: "mktemp -u -p nope > out; echo status $?; stat -c '%s' out" },
  {
    name: "template-relative-cwd",
    script: "cd dir/empty && mktemp fileXXXXXX > ../out && cd .. && stat -c '%s' out empty"
  },
  { name: "quiet-failure", script: "mktemp -q -p nope; echo status $?" },
  { name: "bad-option", script: "mktemp -z; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
