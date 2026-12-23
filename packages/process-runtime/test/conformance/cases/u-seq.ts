import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "last", script: "seq 3; seq 0; seq 1" },
  { name: "first-last", script: "seq 2 5; seq -3 -1; seq 5 2" },
  { name: "increment", script: "seq 1 3 10; seq 5 -1 1; seq 1 -1 3; seq 10 -3 1" },
  {
    name: "decimals",
    script: "seq 1 0.5 3; seq 0.1 1; seq 1 0.1 1.3; seq 0.0 0.1 0.3; seq 1 .1 1.25; seq 3 -0.5 1.9; seq 1.10 1.10"
  },
  { name: "decimal-accumulation", script: "seq 0 0.1 1; seq 1 -0.1 0; seq 0.000001 0.000001 0.000003" },
  { name: "exponents", script: "seq 1e2 1e2; seq 1 1e1 30; seq 1.5e1 16; seq 1.0e6 1000001; seq 1e6 1e6" },
  { name: "hex", script: "seq 0x10 0x12; seq 0x1p1 3" },
  {
    name: "big-integers",
    script:
      "seq 9223372036854775806 9223372036854775808; seq 18446744073709551616 18446744073709551617; seq 99999999999999999999 99999999999999999999"
  },
  { name: "negative-zero", script: "seq -0 1; seq -w -0 1" },
  {
    name: "equal-width",
    script:
      "seq -w 8 11; seq -w -1 1; seq -w 0.5 1 3; seq -w 1 0.25 2; seq -w 1 10 100; seq -w 1.10 1.2; seq --equal-width 98 101"
  },
  { name: "separator", script: "seq -s , 1 4; seq -s '' 1 4; seq -s ', ' 1 3; seq -s: 1 2; seq --separator=x 1 2" },
  {
    name: "format",
    script:
      "seq -f '%03g' 1 3; seq -f 'x%.2fy' 1 2; seq -f '%e' 1 2; seq -f '%%%g' 1 2; seq -f %g -s : 1 3; seq -f '%5.1f|' 1 2; seq --format='%a' 1 2; seq -f '%-4g|' 1 2"
  },
  {
    name: "format-errors",
    script: "seq -f '%d' 1 2; echo $?; seq -f a 1 2; echo $?; seq -f '%g %g' 1 2; echo $?; seq -f 'x%' 1 2; echo $?",
    stderr: "exact"
  },
  { name: "format-with-width", script: "seq -f '%5.1f' -w 1 2; echo $?", stderr: "exact" },
  { name: "infinity", script: "seq 1 inf 3; seq 1 -inf -3" },
  { name: "negative-operands", script: "seq -1; seq -- -1 1; seq -2 2; seq -5 -2 -9; seq -s, -2 0; seq -w -10 5 0" },
  { name: "zero-increment", script: "seq 1 0 3; echo $?", stderr: "exact" },
  {
    name: "invalid",
    script: "seq a; echo $?; seq 1 3 --; echo $?; seq nan; echo $?; seq 1x; echo $?",
    stderr: "exact"
  },
  { name: "operand-count", script: "seq; echo $?; seq 1 2 3 4; echo $?", stderr: "exact" },
  { name: "large", script: "seq 1 100000 | tail -n 2; seq 100000 | wc -c; seq 0.5 1 50000 | tail -n 1" },
  { name: "bad-option", script: "seq -x 1; echo $?", stderr: "exact" }
];
