import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "found", script: "which cat" },
  { name: "several", script: "which cat sleep" },
  { name: "all", script: "which -a cat" },
  { name: "missing", script: "which nosuch; echo $?" },
  { name: "some-missing", script: "which cat nosuch sleep; echo $?" },
  { name: "dot-entry", script: "env PATH=.:/usr/bin which script.sh" },
  { name: "empty-entry", script: "env PATH=:/usr/bin which script.sh" },
  { name: "trailing-empty-entry", script: "env PATH=/usr/bin: which script.sh" },
  { name: "relative-entry", script: "env PATH=dir:/usr/bin:. which script.sh" },
  { name: "not-executable", script: "env PATH=.:/usr/bin which a.txt; echo $?" },
  { name: "directory-skipped", script: "env PATH=. /usr/bin/which dir; echo $?" },
  { name: "slash", script: "which ./script.sh; echo $?" },
  { name: "slash-not-executable", script: "which ./a.txt; echo $?" },
  { name: "absolute", script: "which /usr/bin/cat" },
  { name: "all-with-dot", script: "env PATH=/usr/bin:.:/bin which -a script.sh cat" },
  { name: "silent", script: "which -s cat; echo $?; which -s nosuch; echo $?" },
  { name: "no-args", script: "which; echo $?" },
  { name: "bad-option", script: "which -z cat; echo $?", stderr: "exact" }
];

const DEBIAN_USAGE =
  "the reference which is debianutils' shell script, which prints its usage line on stdout; ours reports a usage error on stderr as the coreutils do, with the same status 2";

export const DEVIATIONS: Deviations = { silent: DEBIAN_USAGE, "bad-option": DEBIAN_USAGE };
