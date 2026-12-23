import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { quote, strerror } from "./lib/errors.ts";
import { daysFromCivil, daysInMonth, fields, parseZone, strftime, UTC } from "./lib/time.ts";
import type { Instant, Zone } from "./lib/time.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, clock: CLOCK } = SYSCALL_FLAGS;

const ISO_FORMATS: Readonly<Record<string, string>> = {
  hours: "%Y-%m-%dT%H%:z",
  minutes: "%Y-%m-%dT%H:%M%:z",
  date: "%Y-%m-%d",
  seconds: "%Y-%m-%dT%H:%M:%S%:z",
  ns: "%Y-%m-%dT%H:%M:%S,%N%:z"
};
const RFC_3339_FORMATS: Readonly<Record<string, string>> = {
  date: "%Y-%m-%d",
  seconds: "%Y-%m-%d %H:%M:%S%:z",
  ns: "%Y-%m-%d %H:%M:%S.%N%:z"
};
const DEFAULT_FORMAT = "%a %b %e %H:%M:%S %Z %Y";
const RFC_EMAIL = "%a, %d %b %Y %H:%M:%S %z";

/** Seconds per relative unit; months and years move the calendar date instead. */
const UNIT_SECONDS: Readonly<Record<string, number>> = {
  fortnight: 14 * 86_400,
  week: 7 * 86_400,
  day: 86_400,
  hour: 3600,
  minute: 60,
  min: 60,
  second: 1,
  sec: 1
};

/** What a `-d` string says: calendar parts it names, an explicit zone, and relative moves. */
type DateItems = {
  date?: { year: number; month: number; day: number };
  time?: { hour: number; minute: number; second: number; nsec: number };
  offset?: number;
  months: number;
  days: number;
  seconds: number;
};

function nanos(fraction: string | undefined): number {
  return fraction === undefined ? 0 : Number(fraction.slice(0, 9).padEnd(9, "0"));
}

function epoch(text: string): Instant | undefined {
  const match = /^@\s*([-+]?)(\d+)(?:[.,](\d+))?$/.exec(text);
  if (match === null) return undefined;
  const [, sign, whole = "0", fraction] = match;
  const nsec = nanos(fraction);
  const sec = Number(whole);
  if (sign !== "-") return { sec, nsec };
  return nsec === 0 ? { sec: -sec, nsec: 0 } : { sec: -sec - 1, nsec: 1e9 - nsec };
}

/** The items of a `-d` string, or undefined when it is not one this parser reads. */
function items(text: string): DateItems | undefined {
  const found: DateItems = { months: 0, days: 0, seconds: 0 };
  let rest = text.toLowerCase();
  const take = (pattern: RegExp): RegExpExecArray | null => {
    const match = pattern.exec(rest);
    if (match !== null) rest = rest.slice(match[0].length);
    return match;
  };
  while ((rest = rest.replace(/^[\s,]+/, "")) !== "") {
    let match: RegExpExecArray | null;
    if (
      found.date === undefined &&
      (match = take(/^(\d{4})-(\d{1,2})-(\d{1,2})|^(\d{4})(\d{2})(\d{2})(?!\d)/)) !== null
    ) {
      found.date = {
        year: Number(match[1] ?? match[4]),
        month: Number(match[2] ?? match[5]),
        day: Number(match[3] ?? match[6])
      };
      take(/^t(?=\d)/);
    } else if (found.time === undefined && (match = take(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?/)) !== null) {
      found.time = {
        hour: Number(match[1]),
        minute: Number(match[2]),
        second: Number(match[3] ?? 0),
        nsec: nanos(match[4])
      };
      const zone = take(/^\s*(?:(z|utc|gmt)\b|([+-])(?:(\d{1,2}):(\d{2})|(\d{1,4}))(?!\d))/);
      if (zone !== null) {
        const digits = zone[5] ?? "";
        const hours = Number(zone[3] ?? (digits.length <= 2 ? digits : digits.slice(0, -2)));
        const minutes = Number(zone[4] ?? (digits.length <= 2 ? 0 : digits.slice(-2)));
        if (hours > 24 || minutes > 59) return undefined;
        found.offset = zone[1] !== undefined ? 0 : (zone[2] === "-" ? -1 : 1) * (hours * 3600 + minutes * 60);
      }
    } else if ((match = take(/^(yesterday|tomorrow|today|now)\b/)) !== null) {
      found.days += match[1] === "yesterday" ? -1 : match[1] === "tomorrow" ? 1 : 0;
    } else if (
      (match = take(/^([+-]?\d+)?\s*(year|month|fortnight|week|day|hour|minute|min|second|sec)s?\b(\s+ago\b)?/)) !==
      null
    ) {
      const count = Number(match[1] ?? 1) * (match[3] === undefined ? 1 : -1);
      const unit = match[2] as string;
      if (unit === "year") found.months += 12 * count;
      else if (unit === "month") found.months += count;
      else if ((UNIT_SECONDS[unit] as number) >= 86_400)
        found.days += (count * (UNIT_SECONDS[unit] as number)) / 86_400;
      else found.seconds += count * (UNIT_SECONDS[unit] as number);
    } else return undefined;
  }
  return found;
}

/** The instant a `-d` string names, read against `now` in `zone`; undefined when invalid. */
export function parseDate(input: string, now: Instant, zone: Zone): Instant | undefined {
  const text = input.trim();
  if (text.startsWith("@")) return epoch(text);
  const found = items(text);
  if (found === undefined) return undefined;
  const current = fields(now, zone);
  const date = found.date ?? { year: current.year, month: current.month, day: current.day };
  const time =
    found.time ??
    (found.date === undefined
      ? { hour: current.hour, minute: current.minute, second: current.second, nsec: current.nsec }
      : { hour: 0, minute: 0, second: 0, nsec: 0 });
  if (date.month < 1 || date.month > 12 || date.day < 1 || date.day > daysInMonth(date.year, date.month))
    return undefined;
  if (time.hour > 23 || time.minute > 59 || time.second > 59) return undefined;
  const months = date.month - 1 + found.months;
  const year = date.year + Math.floor(months / 12);
  const days = daysFromCivil(year, (((months % 12) + 12) % 12) + 1, date.day) + found.days;
  const sec =
    days * 86_400 + time.hour * 3600 + time.minute * 60 + time.second - (found.offset ?? zone.offset) + found.seconds;
  return { sec, nsec: time.nsec };
}

/** GNU `argmatch`: an exact name or an unambiguous prefix of one of `choices`. */
function argmatch(run: Run, option: string, value: string, choices: readonly string[]): string {
  const exact = choices.find((choice) => choice === value);
  const matches = choices.filter((choice) => choice.startsWith(value));
  const choice = exact ?? (value !== "" && matches.length === 1 ? matches[0] : undefined);
  if (choice !== undefined) return choice;
  const kind = matches.length > 1 && value !== "" ? "ambiguous" : "invalid";
  return run.usage(
    `${kind} argument ${quote(value)} for '--${option}'\nValid arguments are:\n${choices.map((name) => `  - '${name}'`).join("\n")}`
  );
}

function outputFormat(run: Run): string {
  const { options } = run;
  const formats: string[] = [];
  for (const [key, value] of options.given) {
    if (key === "R") formats.push(RFC_EMAIL);
    else if (key === "I")
      formats.push(
        ISO_FORMATS[value === undefined ? "date" : argmatch(run, "iso-8601", value, Object.keys(ISO_FORMATS))] as string
      );
    else if (key === "rfc-3339")
      formats.push(RFC_3339_FORMATS[argmatch(run, "rfc-3339", value ?? "", Object.keys(RFC_3339_FORMATS))] as string);
  }
  const [operand, extra] = run.operands;
  if (extra !== undefined) run.usage(`extra operand ${quote(extra)}`);
  if (operand !== undefined && !operand.startsWith("+")) {
    if (options.has("d") || options.has("r")) {
      run.usage(
        `the argument ${quote(operand)} lacks a leading '+';\nwhen using an option to specify date(s), any non-option\nargument must be a format string beginning with '+'`
      );
    }
    run.fail("cannot set date: Operation not permitted");
  }
  if (operand !== undefined) formats.push(operand.slice(1));
  if (formats.length > 1) run.fail("multiple output formats specified");
  return formats[0] ?? DEFAULT_FORMAT;
}

function instant(run: Run, zone: Zone): Instant {
  const { sys, options } = run;
  const now = sys.clock_gettime(CLOCK.CLOCK_REALTIME);
  const current = { sec: now.tv_sec, nsec: now.tv_nsec };
  const reference = options.value("r");
  if (reference !== undefined) {
    try {
      const stat = sys.newfstatat(AT.AT_FDCWD, reference, 0);
      return { sec: stat.st_mtime, nsec: stat.st_mtime_nsec };
    } catch (error) {
      return run.fail(`${reference}: ${strerror(error)}`);
    }
  }
  const text = options.value("d");
  if (text === undefined) return current;
  return parseDate(text, current, zone) ?? run.fail(`invalid date ${quote(text)}`);
}

export default utility({
  name: "date",
  usage: "[OPTION]... [+FORMAT]",
  summary:
    "Display the date and time in the given FORMAT (strftime sequences with GNU's - _ 0 ^ # flags and widths). -d reads @EPOCH, ISO 8601 dates and times with an optional zone, yesterday, tomorrow, now, and 'N units [ago]'. TZ is read as a POSIX name and fixed offset; there is no zone database, and daylight saving rules are ignored. The date cannot be set.",
  options: [
    {
      key: "d",
      short: "d",
      long: "date",
      arg: "required",
      value: "STRING",
      help: "display time described by STRING, not 'now'"
    },
    {
      key: "I",
      short: "I",
      long: "iso-8601",
      arg: "optional",
      value: "FMT",
      help: "output date/time in ISO 8601 format; FMT is 'date' (default), 'hours', 'minutes', 'seconds', or 'ns'"
    },
    { key: "R", short: "R", long: "rfc-email", help: "output date and time in RFC 5322 format" },
    {
      key: "rfc-3339",
      long: "rfc-3339",
      arg: "required",
      value: "FMT",
      help: "output date/time in RFC 3339 format; FMT is 'date', 'seconds', or 'ns'"
    },
    {
      key: "r",
      short: "r",
      long: "reference",
      arg: "required",
      value: "FILE",
      help: "display the last modification time of FILE"
    },
    { key: "u", short: "u", long: "utc", help: "print or set Coordinated Universal Time (UTC)" },
    { key: "u", long: "universal", help: "same as --utc" }
  ],
  main(run) {
    if (run.options.has("d") && run.options.has("r"))
      run.usage("the options to specify dates for printing are mutually exclusive");
    const format = outputFormat(run);
    const zone = run.options.has("u") ? UTC : parseZone(run.env["TZ"]);
    const when = instant(run, zone);
    run.out.text(`${strftime(format, fields(when, zone))}\n`);
    return 0;
  }
});
