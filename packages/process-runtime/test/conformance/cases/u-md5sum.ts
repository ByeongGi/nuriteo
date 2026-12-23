import type { Case } from "../cases.ts";

/** The same cases for each digest utility; the sums differ, the behavior does not. */
export function digestCases(tool: string, zeros: string): readonly Case[] {
  return [
    { name: "files", script: `${tool} a.txt b.txt empty` },
    { name: "binary-file", script: `${tool} bin.dat` },
    { name: "stdin", script: `${tool}`, stdin: "from stdin\n" },
    { name: "stdin-dash", script: `${tool} - a.txt`, stdin: "x" },
    { name: "spaces-and-dotfiles", script: `${tool} 'space name.txt' .hidden link` },
    { name: "crlf-noeol", script: `${tool} crlf.txt noeol.txt utf8.txt` },
    { name: "large", script: `${tool} lines.txt words.txt csv.txt tabs.txt` },
    {
      name: "binary-mode",
      script: `${tool} -b a.txt; ${tool} --binary bin.dat; ${tool} -t a.txt; ${tool} --text -`,
      stdin: ""
    },
    { name: "tag", script: `${tool} --tag a.txt 'space name.txt'; ${tool} --tag -`, stdin: "t" },
    { name: "zero", script: `${tool} -z a.txt b.txt` },
    { name: "missing", script: `${tool} a.txt nope b.txt; echo status $?`, stderr: "exact" },
    { name: "directory", script: `${tool} dir; echo status $?`, stderr: "exact" },
    { name: "backslash-name", script: `echo x > 'back\\slash'; ${tool} 'back\\slash'; ${tool} --tag 'back\\slash'` },
    { name: "check", script: `${tool} a.txt b.txt 'space name.txt' > sums; ${tool} -c sums; echo status $?` },
    { name: "check-binary-lines", script: `${tool} -b a.txt bin.dat > sums; ${tool} --check sums` },
    { name: "check-tag", script: `${tool} --tag a.txt b.txt > sums; ${tool} -c sums` },
    { name: "check-stdin", script: `${tool} a.txt | ${tool} -c; ${tool} a.txt > s; ${tool} -c - < s` },
    { name: "check-backslash", script: `echo x > 'back\\slash'; ${tool} 'back\\slash' > sums; ${tool} -c sums` },
    {
      name: "check-failed",
      script: `echo '${zeros}  a.txt' > sums; ${tool} b.txt >> sums; ${tool} -c sums; echo status $?`,
      stderr: "exact"
    },
    {
      name: "check-failed-quiet",
      script: `echo '${zeros}  a.txt' > sums; ${tool} b.txt >> sums; ${tool} -c --quiet sums; echo status $?`
    },
    {
      name: "check-status",
      script: `echo '${zeros}  a.txt' > sums; ${tool} -c --status sums; echo status $?; ${tool} b.txt > ok; ${tool} -c --status ok; echo status $?`
    },
    {
      name: "check-missing-file",
      script: `${tool} a.txt > sums; echo '${zeros}  gone.txt' >> sums; ${tool} -c sums; echo status $?`,
      stderr: "exact"
    },
    {
      name: "check-ignore-missing",
      script: `${tool} a.txt > sums; echo '${zeros}  gone.txt' >> sums; ${tool} -c --ignore-missing sums; echo status $?`
    },
    {
      name: "check-improper",
      script: `${tool} a.txt > sums; echo 'garbage line' >> sums; ${tool} -c sums; echo status $?`,
      stderr: "exact"
    },
    {
      name: "check-improper-warn",
      script: `${tool} a.txt > sums; echo 'garbage line' >> sums; ${tool} -c -w sums; echo status $?`,
      stderr: "exact"
    },
    {
      name: "check-strict",
      script: `${tool} a.txt > sums; echo 'garbage line' >> sums; ${tool} -c --strict sums; echo status $?`
    },
    { name: "check-nothing", script: `echo nothing > sums; ${tool} -c sums; echo status $?`, stderr: "exact" },
    { name: "check-missing-list", script: `${tool} -c nope; echo status $?`, stderr: "exact" },
    { name: "check-option-without-check", script: `${tool} --quiet a.txt; echo status $?`, stderr: "exact" },
    { name: "tag-with-check", script: `${tool} --tag -c a.txt; echo status $?`, stderr: "exact" },
    { name: "bad-option", script: `${tool} -x; echo $?`, stderr: "exact" }
  ];
}

export const CASES: readonly Case[] = digestCases("md5sum", "0".repeat(32));
