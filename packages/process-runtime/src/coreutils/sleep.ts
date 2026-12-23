import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { quote } from "./lib/errors.ts";
import { utility } from "./lib/util.ts";

const { clock: CLOCK, timer: TIMER } = SYSCALL_FLAGS;
const NUMBER = /^\s*\+?(?:(\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|inf(?:inity)?)/i;
const UNITS: Readonly<Record<string, number>> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };
/** The longest single wait; an infinite sleep repeats it. */
const LONGEST = 2 ** 31;

/** `strtod` then one optional unit, as GNU sleep reads an operand; undefined when invalid. */
function seconds(operand: string): number | undefined {
  const match = NUMBER.exec(operand);
  if (match === null) return undefined;
  const scale = UNITS[operand.slice(match[0].length)];
  const value = Number(
    match[0]
      .trim()
      .replace(/^\+/, "")
      .replace(/^inf(inity)?$/i, "Infinity")
  );
  return scale === undefined || Number.isNaN(value) ? undefined : value * scale;
}

export default utility({
  name: "sleep",
  usage: "NUMBER[SUFFIX]...",
  summary:
    "Pause for the sum of the NUMBERs. SUFFIX is s (seconds, the default), m (minutes), h (hours) or d (days); NUMBER may be a fraction or 'inf'. A signal ends the pause as its default action does.",
  options: [],
  main(run) {
    if (run.operands.length === 0) run.usage("missing operand");
    let total = 0;
    const invalid: string[] = [];
    for (const operand of run.operands) {
      const value = seconds(operand);
      if (value === undefined) invalid.push(operand);
      else total += value;
    }
    const last = invalid.pop();
    if (last !== undefined) {
      for (const operand of invalid) run.error(`invalid time interval ${quote(operand)}`);
      run.usage(`invalid time interval ${quote(last)}`);
    }
    const now = run.sys.clock_gettime(CLOCK.CLOCK_MONOTONIC);
    let from = now.tv_sec + now.tv_nsec / 1e9;
    const deadline = from + total;
    for (;;) {
      const until = Math.min(deadline, from + LONGEST);
      const sec = Math.floor(until);
      run.sys.clock_nanosleep(CLOCK.CLOCK_MONOTONIC, TIMER.TIMER_ABSTIME, {
        tv_sec: sec,
        tv_nsec: Math.min(999_999_999, Math.round((until - sec) * 1e9))
      });
      if (until >= deadline) return 0;
      from = until;
    }
  }
});
