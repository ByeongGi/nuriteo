/**
 * The printf and test engines in dash dialect, the one the shell builtins use, against answers
 * recorded from dash 0.5.12 in the reference container (`sh -c 'printf ...'`, `sh -c 'test ...'`).
 * Messages are dash's diagnostics without the `sh: N: printf: ` prefix. No kernel: the test cases
 * here name no existing file: the stub answers file lookups with ENOENT and fails any other syscall.
 */
import assert from "node:assert/strict";

import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { ERRNO } from "../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";
import { formatPrintf } from "../src/coreutils/lib/printf.ts";
import { evaluateTest } from "../src/coreutils/lib/test.ts";

type Answer = {
  readonly tool: "printf" | "test";
  readonly args: readonly string[];
  readonly stdout: string;
  readonly messages: readonly string[];
  readonly status: number;
};

const DASH: readonly Answer[] = [
  {
    tool: "printf",
    args: ["%d|%i|%o|%u|%x|%X\\n", "42", "-42", "8", "-1", "255", "255"],
    stdout: "42|-42|10|18446744073709551615|ff|FF\n",
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: [
      "%#o %#x %+d % d %05d %-05d|%.3d|%5.3d|%-8.3x|%.0d|\\n",
      "8",
      "255",
      "5",
      "5",
      "42",
      "42",
      "7",
      "7",
      "255",
      "0"
    ],
    stdout: "010 0xff +5  5 00042 42   |007|  007|0ff     ||\n",
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: ["%d %d %d %d %d %d\\n", "0x1F", "010", "-0x10", "+5", " 12", "'a"],
    stdout: "31 8 -16 5 12 97\n",
    messages: [],
    status: 0
  },
  { tool: "printf", args: ["%d %d\\n", "'ab", "'"], stdout: "97 0\n", messages: [], status: 0 },
  {
    tool: "printf",
    args: ["%d|%d|%d\\n", "abc", "12abc", "12 "],
    stdout: "0|12|12\n",
    messages: ["abc: expected numeric value", "12abc: not completely converted", "12 : not completely converted"],
    status: 1
  },
  {
    tool: "printf",
    args: ["%i|%d|%x|%d\\n", "1.5", "-", "0x", "08"],
    stdout: "1|0|0|0\n",
    messages: [
      "1.5: not completely converted",
      "-: expected numeric value",
      "0x: not completely converted",
      "08: not completely converted"
    ],
    status: 1
  },
  {
    tool: "printf",
    args: [
      "%d %d %u %u\\n",
      "99999999999999999999",
      "-9223372036854775809",
      "18446744073709551616",
      "-18446744073709551615"
    ],
    stdout: "9223372036854775807 -9223372036854775808 18446744073709551615 1\n",
    messages: [
      "99999999999999999999: Numerical result out of range",
      "-9223372036854775809: Numerical result out of range",
      "18446744073709551616: Numerical result out of range"
    ],
    status: 1
  },
  {
    tool: "printf",
    args: ["%f|%e|%E|%g|%G|%F\\n", "3.14159", "31415.9", "0.000123", "1e-5", "1e20", "2.5"],
    stdout: "3.141590|3.141590e+04|1.230000E-04|1e-05|1E+20|2.500000\n",
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: ["%.20f %.30f %.40e\\n", "0.1", "0.1", "1e-300"],
    stdout: "0.10000000000000000555 0.100000000000000005551115123126 1.0000000000000000250590918352087596856961e-300\n",
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: ["%f %g %f\\n", "1e400", "1e4932", "1e-400"],
    stdout: "inf inf 0.000000\n",
    messages: [
      "1e400: Numerical result out of range",
      "1e4932: Numerical result out of range",
      "1e-400: Numerical result out of range"
    ],
    status: 1
  },
  {
    tool: "printf",
    args: ["%a %A %a %.3a %.0a %#a\\n", "1", "0.1", "3", "0.1", "1.5", "1"],
    stdout: "0x1p+0 0X1.999999999999AP-4 0x1.8p+1 0x1.99ap-4 0x2p+0 0x1.p+0\n",
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: ["%f|%f|%f|%f\\n", "abc", "1.5x", "nanx", "."],
    stdout: "0.000000|1.500000|nan|0.000000\n",
    messages: [
      "abc: expected numeric value",
      "1.5x: not completely converted",
      "nanx: not completely converted",
      ".: expected numeric value"
    ],
    status: 1
  },
  {
    tool: "printf",
    args: ["%f %f %e %f\\n", "inf", "-INF", "-nan", "'a"],
    stdout: "inf -inf -nan 97.000000\n",
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: ["%10.3s|%-5s|%.0s|%5s|\\n", "abcdef", "ab", "gone", "x"],
    stdout: "       abc|ab   ||    x|\n",
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: ["%c%c|%5c|%-3c|%03c|%.3c|\\n", "hello", "", "x", "y", "z", "w"],
    stdout: "h\u0000|    x|y  |  z|w|\n",
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: ["%#s|%+s|%05s|% s|\\n", "a", "b", "c", "d"],
    stdout: "a|b|    c|d|\n",
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: [
      "%*d|%-*d|%.*f|%*.*s|%-*s|%.*d|\\n",
      "5",
      "1",
      "4",
      "2",
      "2",
      "3.14159",
      "6",
      "2",
      "abc",
      "-3",
      "x",
      "-3",
      "7"
    ],
    stdout: "    1|2   |3.14|    ab|x  |7|\n",
    messages: [],
    status: 0
  },
  { tool: "printf", args: ["%*d\\n", "x", "5"], stdout: "5\n", messages: ["x: expected numeric value"], status: 1 },
  { tool: "printf", args: ["%s %s\\n", "a", "b", "c"], stdout: "a b\nc \n", messages: [], status: 0 },
  { tool: "printf", args: ["%s|%d|%c|%f\\n"], stdout: "|0|\u0000|0.000000\n", messages: [], status: 0 },
  { tool: "printf", args: ["plain\\n", "a"], stdout: "plain\n", messages: [], status: 0 },
  {
    tool: "printf",
    args: ['a\\tb\\\\c\\101\\0101\\e|\\q|\\x41|\\c|\\"|\\u|\\%s\\n', "x"],
    stdout: 'a\tb\\cA\b1\u001b|\\q|\\x41|\\c|\\"|\\u|\\x\n',
    messages: [],
    status: 0
  },
  {
    tool: "printf",
    args: ["%b|\\n", "\\0101\\101\\x41\\e\\q", "\\1\\12\\123\\1234", "a\\"],
    stdout: "AA\\x41\u001b\\q|\n\u0001\nSS4|\na\\|\n",
    messages: [],
    status: 0
  },
  { tool: "printf", args: ["%b|%5b|%-5b|%.2b|\\n", "a\\cb", "ab", "cd", "efg"], stdout: "a", messages: [], status: 0 },
  {
    tool: "printf",
    args: ["%5b|%-5b|%.2b|\\n", "ab", "cd", "efg"],
    stdout: "   ab|cd   |ef|\n",
    messages: [],
    status: 0
  },
  { tool: "printf", args: ["%s %b %s\\n", "a", "b\\c", "c"], stdout: "a b", messages: [], status: 0 },
  { tool: "printf", args: ["ab%zc"], stdout: "ab", messages: ["%z: invalid directive"], status: 2 },
  { tool: "printf", args: ["ab%5"], stdout: "ab", messages: ["missing format character"], status: 2 },
  { tool: "printf", args: ["%"], stdout: "", messages: ["missing format character"], status: 2 },
  { tool: "printf", args: ["%q\\n", "a b"], stdout: "", messages: ["%q: invalid directive"], status: 2 },
  { tool: "printf", args: ["%ld\\n", "1"], stdout: "", messages: ["%l: invalid directive"], status: 2 },
  { tool: "printf", args: ["%'d\\n", "1"], stdout: "", messages: ["%': invalid directive"], status: 2 },
  { tool: "printf", args: ["%5%|\\n"], stdout: "", messages: ["%5%: invalid directive"], status: 2 },
  { tool: "printf", args: ["%%%s%%\\n", "x"], stdout: "%x%\n", messages: [], status: 0 },
  { tool: "printf", args: ["%d%c\\n", "5"], stdout: "5\u0000\n", messages: [], status: 0 },
  { tool: "printf", args: ["\\0\\00\\000\\0000|"], stdout: "\u0000\u0000\u0000\u00000|", messages: [], status: 0 },
  { tool: "printf", args: ["\\u00e9|"], stdout: "\\u00e9|", messages: [], status: 0 },
  { tool: "printf", args: ["a\\"], stdout: "a\\", messages: [], status: 0 },
  { tool: "printf", args: ["%s\\n", "--"], stdout: "--\n", messages: [], status: 0 },
  { tool: "test", args: [], stdout: "", messages: [], status: 1 },
  { tool: "test", args: [""], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["x"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["-n"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["!"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["-n", ""], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["-z", ""], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["!", "x"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["!", ""], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["a", "=", "a"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["a", "==", "a"], stdout: "", messages: ["a: unexpected operator"], status: 2 },
  { tool: "test", args: ["a", "!=", "b"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["a", "<", "b"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["b", ">", "a"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["b", "<", "a"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["1", "-eq", "1"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["1", "-eq", "01"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: [" 1", "-eq", "1"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["1 ", "-eq", "1"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["1", "-eq", "a"], stdout: "", messages: ["Illegal number: a"], status: 2 },
  { tool: "test", args: ["1", "-eq", ""], stdout: "", messages: ["Illegal number: "], status: 2 },
  { tool: "test", args: ["+1", "-eq", "1"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["-1", "-lt", "0"], stdout: "", messages: [], status: 0 },
  {
    tool: "test",
    args: ["99999999999999999999", "-gt", "1"],
    stdout: "",
    messages: ["Illegal number: 99999999999999999999"],
    status: 2
  },
  { tool: "test", args: ["9223372036854775807", "-gt", "1"], stdout: "", messages: [], status: 0 },
  {
    tool: "test",
    args: ["9223372036854775808", "-gt", "1"],
    stdout: "",
    messages: ["Illegal number: 9223372036854775808"],
    status: 2
  },
  { tool: "test", args: ["1.5", "-eq", "1"], stdout: "", messages: ["Illegal number: 1.5"], status: 2 },
  { tool: "test", args: ["0x10", "-eq", "16"], stdout: "", messages: ["Illegal number: 0x10"], status: 2 },
  { tool: "test", args: ["1", "-ne", "2"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["1", "-ge", "1"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["1", "-le", "0"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["-l", "abc", "-eq", "3"], stdout: "", messages: ["-l: unexpected operator"], status: 2 },
  { tool: "test", args: ["x", "-a", ""], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["x", "-o", ""], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["(", "x", ")"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["(", "", ")"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["!", "(", "x", ")"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["x", "-a"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["-a"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["-o"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["=", "=", "="], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["!", "=", "a"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["(", "=", ")"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["a", "=", "b", "-o", "c", "=", "c"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["a", "=", "a", "-a", "!", "b", "=", "b"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["x", "y"], stdout: "", messages: ["x: unexpected operator"], status: 2 },
  { tool: "test", args: ["x", "y", "z"], stdout: "", messages: ["x: unexpected operator"], status: 2 },
  { tool: "test", args: ["-n", "x", "y"], stdout: "", messages: ["x: unexpected operator"], status: 2 },
  { tool: "test", args: ["a", "=", "a", "b"], stdout: "", messages: ["a: unexpected operator"], status: 2 },
  { tool: "test", args: ["(", "x"], stdout: "", messages: ["closing paren expected"], status: 2 },
  { tool: "test", args: ["x", ")"], stdout: "", messages: ["x: unexpected operator"], status: 2 },
  { tool: "test", args: ["!", "!", "x"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["!", "!", "!", "x"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["-n", "-n"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["a", "-eq"], stdout: "", messages: ["-eq: argument expected"], status: 2 },
  { tool: "test", args: ["-z", "a", "=", "a"], stdout: "", messages: ["a: unexpected operator"], status: 2 },
  { tool: "test", args: ["a", "-foo", "b"], stdout: "", messages: ["a: unexpected operator"], status: 2 },
  { tool: "test", args: ["-q", "x"], stdout: "", messages: ["-q: unexpected operator"], status: 2 },
  { tool: "test", args: ["!", "-z", ""], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["(", "!", "(", "x", ")", ")"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["-N", "f"], stdout: "", messages: ["-N: unexpected operator"], status: 2 },
  { tool: "test", args: ["-v", "PATH"], stdout: "", messages: ["-v: unexpected operator"], status: 2 },
  { tool: "test", args: [")"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["("], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["a", "<"], stdout: "", messages: ["<: argument expected"], status: 2 },
  { tool: "test", args: ["(", "a", "b", ")"], stdout: "", messages: ["a: unexpected operator"], status: 2 },
  { tool: "test", args: ["(", "a", "=", "a"], stdout: "", messages: ["closing paren expected"], status: 2 },
  { tool: "test", args: ["(", "a", "=", "a", ")", "x"], stdout: "", messages: ["): unexpected operator"], status: 2 },
  { tool: "test", args: ["(", "(", "x", ")", ")"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["x", "-o", "(", "y", ")"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["-n", "-a", "-n"], stdout: "", messages: ["-a: unexpected operator"], status: 2 },
  { tool: "test", args: ["(", "-n", ")"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: [")", "=", ")"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["-z", "-z", "-z"], stdout: "", messages: ["-z: unexpected operator"], status: 2 },
  { tool: "test", args: ["(", ")"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["(", "(", ")"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["(", "!", ")"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["a", "(", "b"], stdout: "", messages: ["a: unexpected operator"], status: 2 },
  { tool: "test", args: ["-f"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["!", "-f"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["-f", "-a"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["-n", "x", "-a", "-z", ""], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["(", "x", "-a", "", ")", "-o", "x"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["(", "x", ")", "-a", "(", "", ")"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["a", "="], stdout: "", messages: ["=: argument expected"], status: 2 },
  { tool: "test", args: ["=", "a"], stdout: "", messages: ["=: unexpected operator"], status: 2 },
  { tool: "test", args: ["x", "-a", "-a"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["(", "-n", "x", ")", "y"], stdout: "", messages: ["): unexpected operator"], status: 2 },
  { tool: "test", args: ["!", "!"], stdout: "", messages: [], status: 1 },
  { tool: "test", args: ["!", "(", ")"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["-t", "x"], stdout: "", messages: ["Illegal number: x"], status: 2 },
  { tool: "test", args: ["-t"], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["a", "-o", "b", "-a", ""], stdout: "", messages: [], status: 0 },
  { tool: "test", args: ["", "-o", "", "-a", "x"], stdout: "", messages: [], status: 1 }
];

const FILE_LOOKUPS = new Set(["newfstatat", "faccessat2"]);
const noFiles = new Proxy(
  {},
  {
    get: (_, name) => () => {
      if (FILE_LOOKUPS.has(String(name))) throw new SyscallError(0, ERRNO.ENOENT);
      return assert.fail(`unexpected syscall ${String(name)}`);
    }
  }
) as Sys;

let checks = 0;
for (const answer of DASH) {
  const messages: string[] = [];
  const report = (message: string) => messages.push(message);
  const got =
    answer.tool === "printf"
      ? formatPrintf(answer.args[0] ?? "", answer.args.slice(1), "dash", report)
      : { output: "", status: evaluateTest(answer.args, noFiles, "dash", report) };
  assert.deepEqual(
    { stdout: got.output, messages, status: got.status },
    { stdout: answer.stdout, messages: answer.messages, status: answer.status },
    `dash ${answer.tool} ${JSON.stringify(answer.args)}`
  );
  checks += 1;
}
console.log(`printf and test engines (dash dialect): ${checks} checks ok`);
