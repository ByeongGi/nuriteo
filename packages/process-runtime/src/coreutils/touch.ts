import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Timespec } from "../../../protocol/src/sys/index.ts";
import { errnoOf, quote, strerror } from "./lib/errors.ts";
import { statPath } from "./lib/fs.ts";
import { utility } from "./lib/util.ts";

const { at: AT, open: O, utime: UTIME, clock: CLOCK } = SYSCALL_FLAGS;
const DAY = 86_400;

/** Seconds and nanoseconds from a fraction written after a decimal point. */
function fraction(digits: string | undefined): number {
  return digits === undefined || digits === "" ? 0 : Number(digits.slice(0, 9).padEnd(9, "0"));
}

/** A UTC calendar time, or undefined when a field is out of range (Feb 30, hour 24). */
function calendar(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number | undefined {
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute
  )
    return undefined;
  return ms / 1000;
}

/**
 * The forms of `touch -d` people write: `@SECONDS[.FRACTION]`, `YYYY-MM-DD[( |T)HH:MM[:SS[.FRACTION]]]`
 * with an optional `Z`, `UTC` or `+HH[:]MM` zone, `HH:MM[:SS]` today, and `now`, `today`,
 * `yesterday`, `tomorrow`. Times without a zone are UTC.
 */
export function parseDate(text: string, now: Timespec): Timespec | undefined {
  const value = text.trim();
  const epoch = /^@([-+]?\d+)(?:[.,](\d+))?$/.exec(value);
  if (epoch !== null) {
    const whole = Number(epoch[1]);
    const nanos = fraction(epoch[2]);
    return whole < 0 && nanos > 0 ? { tv_sec: whole - 1, tv_nsec: 1e9 - nanos } : { tv_sec: whole, tv_nsec: nanos };
  }
  const word = { now: 0, today: 0, yesterday: -DAY, tomorrow: DAY }[value.toLowerCase()];
  if (word !== undefined) return { tv_sec: now.tv_sec + word, tv_nsec: now.tv_nsec };
  const iso =
    /^(?:(\d{4})-(\d{1,2})-(\d{1,2}))?(?:(?:^|[T ])(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?\s*(Z|UTC|GMT|[-+]\d{2}(?::?\d{2})?)?$/i.exec(
      value
    );
  if (iso === null || value === "" || (iso[1] === undefined && iso[4] === undefined)) return undefined;
  const [, y, mo, d, h = "0", mi = "0", s = "0", frac, zone] = iso;
  const today = new Date(now.tv_sec * 1000);
  const seconds = calendar(
    y === undefined ? today.getUTCFullYear() : Number(y),
    mo === undefined ? today.getUTCMonth() + 1 : Number(mo),
    d === undefined ? today.getUTCDate() : Number(d),
    Number(h),
    Number(mi),
    Number(s)
  );
  if (seconds === undefined || Number(s) > 59) return undefined;
  let offset = 0;
  if (zone !== undefined && /^[-+]/.test(zone)) {
    const digits = zone.slice(1).replace(":", "");
    offset = (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || "0")) * 60 * (zone.startsWith("-") ? -1 : 1);
  }
  return { tv_sec: seconds - offset, tv_nsec: fraction(frac) };
}

/** `touch -t [[CC]YY]MMDDhhmm[.ss]`. */
function parseStamp(text: string, now: Timespec): Timespec | undefined {
  const match = /^(\d{8}|\d{10}|\d{12})(?:\.(\d{2}))?$/.exec(text);
  if (match === null) return undefined;
  const digits = match[1] as string;
  const rest = digits.slice(-8);
  let year = new Date(now.tv_sec * 1000).getUTCFullYear();
  if (digits.length === 12) year = Number(digits.slice(0, 4));
  else if (digits.length === 10) {
    const yy = Number(digits.slice(0, 2));
    year = yy < 69 ? 2000 + yy : 1900 + yy;
  }
  const second = Number(match[2] ?? "0");
  if (second > 59) return undefined;
  const seconds = calendar(
    year,
    Number(rest.slice(0, 2)),
    Number(rest.slice(2, 4)),
    Number(rest.slice(4, 6)),
    Number(rest.slice(6, 8)),
    second
  );
  return seconds === undefined ? undefined : { tv_sec: seconds, tv_nsec: 0 };
}

export default utility({
  name: "touch",
  usage: "[OPTION]... FILE...",
  summary:
    "Update the access and modification times of each FILE to the current time. A FILE argument that does not exist is created empty, unless -c is supplied. Times without a zone are UTC.",
  options: [
    { key: "a", short: "a", help: "change only the access time" },
    { key: "c", short: "c", long: "no-create", help: "do not create any files" },
    {
      key: "d",
      short: "d",
      long: "date",
      arg: "required",
      value: "STRING",
      help: "parse STRING (@SECONDS, YYYY-MM-DD[ HH:MM[:SS]][ ZONE], now, yesterday) and use it instead of current time"
    },
    { key: "m", short: "m", help: "change only the modification time" },
    {
      key: "r",
      short: "r",
      long: "reference",
      arg: "required",
      value: "FILE",
      help: "use this file's times instead of current time"
    },
    { key: "t", short: "t", arg: "required", value: "STAMP", help: "use [[CC]YY]MMDDhhmm[.ss] instead of current time" }
  ],
  main(run) {
    const { options, operands, sys } = run;
    if (operands.length === 0) run.usage("missing file operand");
    const now = sys.clock_gettime(CLOCK.CLOCK_REALTIME);
    let atime: Timespec | undefined;
    let mtime: Timespec | undefined;
    const reference = options.value("r");
    if (reference !== undefined) {
      try {
        const stat = statPath(sys, reference, true);
        atime = { tv_sec: stat.st_atime, tv_nsec: stat.st_atime_nsec };
        mtime = { tv_sec: stat.st_mtime, tv_nsec: stat.st_mtime_nsec };
      } catch (error) {
        run.fail(`failed to get attributes of ${quote(reference)}: ${strerror(error)}`);
      }
    }
    const source = options.last("d", "t");
    if (source !== undefined) {
      const text = options.value(source) as string;
      const time = source === "d" ? parseDate(text, now) : parseStamp(text, now);
      if (time === undefined) return run.fail(`invalid date format ${quote(text)}`);
      atime = time;
      mtime = time;
    }
    const onlyA = options.has("a") && !options.has("m");
    const onlyM = options.has("m") && !options.has("a");
    const omit = { tv_sec: 0, tv_nsec: UTIME.UTIME_OMIT };
    const current = { tv_sec: 0, tv_nsec: UTIME.UTIME_NOW };
    const times: readonly [Timespec, Timespec] = [onlyM ? omit : (atime ?? current), onlyA ? omit : (mtime ?? current)];
    for (const operand of operands) {
      let openError: unknown;
      if (!options.has("c")) {
        try {
          sys.close(
            sys.openat(AT.AT_FDCWD, operand, O.O_WRONLY | O.O_CREAT | O.O_NONBLOCK | O.O_NOCTTY | O.O_CLOEXEC, 0o666)
          );
        } catch (error) {
          openError = error;
        }
      }
      try {
        sys.utimensat(AT.AT_FDCWD, operand, times, 0);
      } catch (error) {
        if (options.has("c") && errnoOf(error) === ERRNO.ENOENT) continue;
        run.error(`cannot touch ${quote(operand)}: ${strerror(openError ?? error)}`);
      }
    }
    return 0;
  }
});
