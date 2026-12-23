import type { Case } from "../cases.ts";

/** `set -e` and its exemptions, pipefail, and pathname expansion (XCU 2.6.6, set). */
const table: readonly (readonly [name: string, script: string, stdin?: string])[] = [
  ["e-simple", "set -e; echo a; false; echo b"],
  ["e-if-test", "set -e; if false; then echo no; fi; echo survived"],
  ["e-while-test", "set -e; while false; do :; done; echo survived"],
  ["e-and-left", "set -e; false && echo no; echo survived"],
  ["e-or-left", "set -e; false || echo rescued; echo survived"],
  ["e-and-last", "set -e; true && false; echo never"],
  ["e-bang", "set -e; ! true; echo survived"],
  ["e-pipeline-middle", "set -e; false | true; echo survived"],
  ["e-pipeline-last", "set -e; true | false; echo never"],
  ["e-subshell", "set -e; (false); echo never"],
  ["e-subshell-inner", "set -e; (false; echo inner-never); echo never"],
  ["e-group", "set -e; { false; echo never; }; echo never"],
  ["e-function", "set -e; f() { false; echo after-false; }; f; echo never"],
  ["e-function-in-cond", "set -e; f() { false; echo in-f; }; if f; then echo t; else echo e; fi; echo survived"],
  ["e-function-or", "set -e; f() { false; echo in-f; return 1; }; f || echo rescued; echo survived"],
  ["e-cmdsub-assignment", "set -e; x=$(false); echo never"],
  ["e-cmdsub-arg", "set -e; echo $(false) still; echo survived"],
  ["e-cmdsub-inner", 'set -e; x=$(false; echo inner); echo "[$x]"'],
  ["e-loop-body", "set -e; for i in 1 2; do echo $i; false; done; echo never"],
  ["e-case", "set -e; case a in a) false;; esac; echo never"],
  ["e-return-status", "set -e; f() { return 2; }; f; echo never"],
  ["e-eval", "set -e; eval false; echo never"],
  ["e-off", "set -e; set +e; false; echo survived"],
  ["e-exit-status", "set -e; sh -c 'exit 7'; echo never"],
  ["e-in-trap", "set -e; trap 'echo trap $?' EXIT; false"],
  ["e-and-chain-mid", "set -e; true && false && true; echo survived"],
  ["e-negated-function", "set -e; f() { false; echo inside; }; ! f; echo survived"],
  ["pipefail", "set -o pipefail; false | true; echo $?; true | false | true; echo $?"],
  ["pipefail-off", "false | true; echo $?"],
  ["glob-star", "echo *.txt"],
  ["glob-question", "echo ?.txt"],
  ["glob-bracket", "echo [ab].txt"],
  ["glob-bracket-negate", "echo [!ab].txt"],
  ["glob-bracket-caret", "echo [^ab].txt"],
  ["glob-class", "echo [[:alpha:]].txt"],
  ["glob-range", "echo [a-b]*.txt"],
  ["glob-no-match", "echo *.nomatch; echo zz*"],
  ["glob-dotfiles-hidden", "echo *hidden*; echo .h*"],
  ["glob-dot-star", "echo .*"],
  ["glob-dir", "echo dir/*"],
  ["glob-dir-dotfiles", "echo dir/.*"],
  ["glob-two-levels", "echo dir/*/*.txt"],
  ["glob-star-dir", "echo */"],
  ["glob-absolute", "cd dir; echo $PWD/s*"],
  ["glob-quoted", "echo '*.txt' \"*.txt\" \\*.txt"],
  ["glob-partly-quoted", 'echo "a"*.txt'],
  ["glob-var", "p='*.js'; cd dir; echo $p \"$p\""],
  ["glob-var-bracket", "p='[xy].*'; cd dir; echo $p"],
  ["glob-space-names", "echo space*"],
  ["glob-for", 'for f in *.txt; do echo "<$f>"; done'],
  ["glob-sorted", "touch B b a C; echo [aAbBcC]"],
  ["glob-noglob", "set -f; echo *.txt; set +f; echo [a].txt"],
  ["glob-in-assignment-literal", 'x=*.txt; echo "$x"'],
  ["glob-cmdsub-result", "echo $(echo '*.json' ) ; cd dir; echo $(echo '*.json')"],
  ["glob-escaped-in-var", "touch 'q*q'; p='q\\*q'; echo $p"],
  ["glob-symlink", "echo link* dirlink/*.js"],
  ["glob-broken-symlink", "echo brok*"],
  ["glob-unreadable-ignored", "echo ro/*"],
  ["glob-bracket-unclosed", "echo [ab"],
  ["glob-trailing-slash-file", "echo a.tx*/"],
  ["glob-case-sensitive", "echo A*.txt"],
  [
    "glob-many",
    "mkdir many; cd many; i=0; while [ $i -lt 50 ]; do : > f$i; i=$((i+1)); done; set -- f*; echo $#; echo $1 $2 $3"
  ]
];

export const DEVIATIONS = {
  pipefail: "dash 0.5.12 rejects -o pipefail; this shell supports it as the brief's extension"
};

export const CASES: readonly Case[] = table.map(([name, script, stdin]) => ({
  name,
  script,
  ...(stdin === undefined ? {} : { stdin })
}));
