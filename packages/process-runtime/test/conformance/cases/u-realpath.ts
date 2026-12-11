import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "files", script: "realpath a.txt dir link dirlink/sub ." },
  { name: "broken-default", script: "realpath broken; echo status $?" },
  { name: "missing-last", script: "realpath nope; echo status $?" },
  { name: "missing-middle", script: "realpath nope/x; echo status $?", stderr: "exact" },
  { name: "existing", script: "realpath -e a.txt broken nope; echo status $?", stderr: "exact" },
  { name: "missing-ok", script: "realpath -m nope/x/../y broken/z ../../q" },
  { name: "no-symlinks", script: "realpath -s dirlink/sub link dir/../a.txt" },
  { name: "relative-to", script: "realpath --relative-to=dir a.txt dir/sub/deep.txt dir dirlink" },
  { name: "relative-to-sub", script: "realpath --relative-to=dir/sub dir/x.js /" },
  { name: "relative-to-root", script: "realpath --relative-to=/ dir" },
  { name: "absolute", script: "realpath /tmp/../tmp//./ /" },
  { name: "file-as-dir", script: "realpath a.txt/x; echo status $?", stderr: "exact" },
  { name: "trailing-slash", script: "realpath dir/ link/; echo status $?", stderr: "exact" },
  { name: "dot-dot-through-symlink", script: "realpath dirlink/sub/.. dirlink/.." },
  { name: "no-operand", script: "realpath; echo status $?", stderr: "exact" },
  { name: "zero", script: "realpath -z link a.txt" },
  { name: "bad-option", script: "realpath -y a; echo status $?", stderr: "exact" }
];

export const DEVIATIONS: Deviations = {};
