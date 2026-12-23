import type { Case } from "../cases.ts";

/** The bashisms this shell supports when run as `bash`; the reference is GNU bash 5.2. */
const table: readonly (readonly [name: string, script: string, stdin?: string])[] = [
  ["dbracket-string", "[[ abc == abc ]] && echo eq; [[ abc != abd ]] && echo ne"],
  ["dbracket-pattern", "x=hello.js; [[ $x == *.js ]] && echo js; [[ $x == '*.js' ]] || echo quoted-literal"],
  ["dbracket-regex", "[[ v1.2.3 =~ ^v[0-9]+\\.[0-9]+ ]] && echo semver; [[ abc =~ ^b ]] || echo no"],
  ["dbracket-no-split", "x='a b'; [[ $x == 'a b' ]] && echo nosplit; [[ -n $unset ]] || echo empty"],
  [
    "dbracket-logic",
    "[[ -f a.txt && ! -d a.txt ]] && echo file; [[ -d nope || -d dir ]] && echo dir; [[ ( 1 -lt 2 ) ]] && echo lt"
  ],
  ["dbracket-compare", "[[ 10 -gt 9 ]] && echo num; [[ abc < abd ]] && echo less"],
  ["dbracket-empty-var", "x=; [[ $x ]] || echo empty; x=y; [[ $x ]] && echo set"],
  ["source", "echo 'v=sourced' > lib.sh; source ./lib.sh; echo $v"],
  ["source-args", "echo 'echo args $1 $#' > lib2.sh; source ./lib2.sh one two"],
  ["ansi-c", "echo $'a\\tb' $'x\\ny' $'\\x41\\101'"],
  ["subst-replace", "x=a-b-c; echo ${x/-/_} ${x//-/_} ${x/#a/A} ${x/%c/C}"],
  ["subst-substring", "x=abcdef; echo ${x:2} ${x:1:3} ${x: -2} ${x:0:-1}"],
  ["subst-case", "x=hello; echo ${x^^} ${x^} ; y=WORLD; echo ${y,,} ${y,}"],
  ["here-string", "cat <<< 'here string'; read a b <<< 'one two'; echo $b"],
  ["amp-redirect", "{ echo out; echo err >&2; } &> both.txt; cat both.txt"],
  ["pipe-amp", "{ echo out; echo err >&2; } |& cat"],
  ["brace-expansion", "echo {a,b,c} x{1,2}y {1..4} {c..a}"],
  ["brace-nested", "echo {a,b{1,2}}"],
  ["brace-quoted", "echo '{a,b}' \"{a,b}\""],
  ["arith-command", "((1 < 2)) && echo yes; ((0)) || echo zero; i=1; ((i++)); echo $i"],
  ["arith-increment", "i=5; echo $((i++)) $i $((++i)) $((i--)) $i"],
  ["arith-power", "echo $((2**10))"],
  ["let", "let x=2*3 y=x+1; echo $x $y"],
  ["function-keyword", "function greet { echo hi $1; }; greet you"],
  ["function-keyword-parens", "function f() { echo parens; }; f"],
  ["local", "x=g; f() { local x=l; echo $x; }; f; echo $x"],
  ["pipefail", "set -o pipefail; false | true; echo $?"],
  ["double-equals-test", "[ a == a ] && echo eq"],
  ["random-is-number", "[[ $RANDOM =~ ^[0-9]+$ ]] && echo number"],
  ["lineno", "echo $LINENO"],
  ["echo-flags", "echo -e 'a\\tb'; echo -n x; echo; echo 'no\\tescape'"],
  ["plus-assign", "x=a; x+=b; echo $x"],
  ["dash-function-name", "my-fn() { echo dashed; }; my-fn"],
  ["double-bang", "! ! false; echo $?"],
  ["set-o-pipefail-list", "set -o pipefail; set -o | grep pipefail"]
];

export const CASES: readonly Case[] = table.map(([name, script, stdin]) => ({
  name,
  script,
  shell: "bash",
  ...(stdin === undefined ? {} : { stdin })
}));
