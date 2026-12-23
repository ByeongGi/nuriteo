/**
 * Calendar time for `date`: instants, POSIX `TZ` zones and GNU `strftime`. The kernel ships no
 * tz database, so `TZ` is read as glibc reads a POSIX string when no zone file matches: a name
 * and a fixed offset (`UTC`, `JST-9`, `<+0530>-5:30`); a DST part is ignored, and a zone name
 * such as `Asia/Seoul` becomes `Asia` at offset 0, as glibc reports it on a system without tzdata.
 */

/** Seconds since the epoch (may be negative) and the nanoseconds past it. */
export type Instant = { readonly sec: number; readonly nsec: number };

/** A zone at a fixed offset, in seconds east of UTC. */
export type Zone = { readonly name: string; readonly offset: number };

export const UTC: Zone = { name: "UTC", offset: 0 };

/** The broken-down time `strftime` formats. Months 1..12, `wday` 0 = Sunday, `yday` 0-based. */
export type Fields = {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly nsec: number;
  readonly wday: number;
  readonly yday: number;
  readonly sec: number;
  readonly zone: Zone;
};

const DAY = 86_400;

/** Days from 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's public-domain algorithm). */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

function civilFromDays(days: number): { year: number; month: number; day: number } {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: yoe + era * 400 + (month <= 2 ? 1 : 0), month, day: doy - Math.floor((153 * mp + 2) / 5) + 1 };
}

export function daysInMonth(year: number, month: number): number {
  return daysFromCivil(month === 12 ? year + 1 : year, month === 12 ? 1 : month + 1, 1) - daysFromCivil(year, month, 1);
}

export function fields(instant: Instant, zone: Zone): Fields {
  const local = instant.sec + zone.offset;
  const days = Math.floor(local / DAY);
  const rest = local - days * DAY;
  const { year, month, day } = civilFromDays(days);
  return {
    year,
    month,
    day,
    hour: Math.floor(rest / 3600),
    minute: Math.floor((rest % 3600) / 60),
    second: rest % 60,
    nsec: instant.nsec,
    wday: (((days + 4) % 7) + 7) % 7,
    yday: days - daysFromCivil(year, 1, 1),
    sec: instant.sec,
    zone
  };
}

const NAME = /^(?:<([^>]*)>|([A-Za-z]+))/;
const OFFSET = /^([+-]?)(\d{1,2})(?::(\d{1,2}))?(?::(\d{1,2}))?/;

/** The zone `TZ` names: unset or empty is UTC. POSIX offsets count west, so `JST-9` is UTC+9. */
export function parseZone(tz: string | undefined): Zone {
  const text = (tz ?? "").replace(/^:/, "");
  const name = NAME.exec(text);
  if (name === null) return UTC;
  const offset = OFFSET.exec(text.slice(name[0].length));
  if (offset === null) return { name: name[1] ?? name[2] ?? "UTC", offset: 0 };
  const [, sign, hours = "0", minutes = "0", seconds = "0"] = offset;
  const west = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  return { name: name[1] ?? name[2] ?? "UTC", offset: sign === "-" ? west : -west };
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December"
];

/** ISO 8601 week-numbering year and week of `t`. */
function isoWeek(t: Fields): { readonly year: number; readonly week: number } {
  const weekday = ((t.wday + 6) % 7) + 1;
  const week = Math.floor((t.yday + 1 - weekday + 10) / 7);
  const weeks = (year: number): number => {
    const p = (y: number) => (y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400)) % 7;
    return p(year) === 4 || p(year - 1) === 3 ? 53 : 52;
  };
  if (week < 1) return { year: t.year - 1, week: weeks(t.year - 1) };
  if (week > weeks(t.year)) return { year: t.year + 1, week: 1 };
  return { year: t.year, week };
}

/** One conversion's flags: `-` no padding, `_` spaces, `0` zeros, `^` upper case, `#` swapped case. */
type Spec = {
  readonly pad: "-" | "_" | "0" | undefined;
  readonly upper: boolean;
  readonly swap: boolean;
  readonly width: number | undefined;
};

/** `value` padded to `digits` (or the width) with `fill`; `sign` forces one, as offsets always carry it. */
function number(
  value: number,
  digits: number,
  fill: "0" | " ",
  spec: Spec,
  suffix = "",
  sign = value < 0 ? "-" : ""
): string {
  const body = String(Math.abs(value));
  const pad = spec.pad === "-" ? undefined : spec.pad === "_" ? " " : spec.pad === "0" ? "0" : fill;
  if (pad === undefined) return `${sign}${body}${suffix}`;
  const width = spec.width ?? sign.length + digits + suffix.length;
  if (pad === "0") return `${sign}${body.padStart(width - sign.length - suffix.length, "0")}${suffix}`;
  return `${sign}${body}${suffix}`.padStart(width, " ");
}

function text(value: string, spec: Spec, swapUpper: boolean): string {
  const cased = spec.upper || (spec.swap && swapUpper) ? value.toUpperCase() : spec.swap ? value.toLowerCase() : value;
  if (spec.width === undefined || spec.pad === "-") return cased;
  return cased.padStart(spec.width, spec.pad === "0" ? "0" : " ");
}

/** `%z` and its colon forms: `+hhmm`, `+hh:mm`, `+hh:mm:ss`, or `:::` with only the needed parts. */
function zone(t: Fields, colons: number, spec: Spec): string {
  const offset = Math.abs(t.zone.offset);
  const hours = Math.floor(offset / 3600);
  const minutes = Math.floor((offset % 3600) / 60);
  const seconds = offset % 60;
  const two = (value: number) => String(value).padStart(2, "0");
  const sign = t.zone.offset < 0 ? "-" : "+";
  if (colons === 0) return number(hours * 100 + minutes, 4, "0", spec, "", sign);
  const suffix =
    colons === 1
      ? `:${two(minutes)}`
      : colons === 2 || seconds !== 0
        ? `:${two(minutes)}:${two(seconds)}`
        : minutes !== 0
          ? `:${two(minutes)}`
          : "";
  return number(hours, 2, "0", spec, suffix, sign);
}

const E_OK = "cCxXyY";
const O_OK = "deHImMSuUVwWy";

/** One conversion of `t`, or undefined for a conversion GNU prints literally. */
function convert(t: Fields, conv: string, colons: number, spec: Spec): string | undefined {
  const hour12 = t.hour % 12 === 0 ? 12 : t.hour % 12;
  const composite = (format: string) => text(strftime(format, t), spec, true);
  if (colons > 0) return conv === "z" && colons <= 3 ? zone(t, colons, spec) : undefined;
  switch (conv) {
    case "a":
      return text((DAYS[t.wday] as string).slice(0, 3), spec, true);
    case "A":
      return text(DAYS[t.wday] as string, spec, true);
    case "b":
    case "h":
      return text((MONTHS[t.month - 1] as string).slice(0, 3), spec, true);
    case "B":
      return text(MONTHS[t.month - 1] as string, spec, true);
    case "c":
      return composite("%a %b %e %H:%M:%S %Y");
    case "C":
      return number(Math.floor(t.year / 100), 2, "0", spec);
    case "d":
      return number(t.day, 2, "0", spec);
    case "D":
    case "x":
      return composite("%m/%d/%y");
    case "e":
      return number(t.day, 2, " ", spec);
    case "F":
      return composite("%Y-%m-%d");
    case "g":
      return number(((isoWeek(t).year % 100) + 100) % 100, 2, "0", spec);
    case "G":
      return number(isoWeek(t).year, 1, "0", spec);
    case "H":
      return number(t.hour, 2, "0", spec);
    case "I":
      return number(hour12, 2, "0", spec);
    case "j":
      return number(t.yday + 1, 3, "0", spec);
    case "k":
      return number(t.hour, 2, " ", spec);
    case "l":
      return number(hour12, 2, " ", spec);
    case "m":
      return number(t.month, 2, "0", spec);
    case "M":
      return number(t.minute, 2, "0", spec);
    case "n":
      return text("\n", spec, false);
    case "N": {
      const digits = spec.width ?? 9;
      return String(t.nsec).padStart(9, "0").padEnd(digits, "0").slice(0, digits);
    }
    case "p":
      return text(t.hour < 12 ? "AM" : "PM", spec, false);
    case "P":
      return text(t.hour < 12 ? "am" : "pm", spec, false);
    case "q":
      return number(Math.floor((t.month - 1) / 3) + 1, 1, "0", spec);
    case "r":
      return composite("%I:%M:%S %p");
    case "R":
      return composite("%H:%M");
    case "s":
      return number(t.sec, 1, "0", spec);
    case "S":
      return number(t.second, 2, "0", spec);
    case "t":
      return text("\t", spec, false);
    case "T":
    case "X":
      return composite("%H:%M:%S");
    case "u":
      return number(((t.wday + 6) % 7) + 1, 1, "0", spec);
    case "U":
      return number(Math.floor((t.yday + 7 - t.wday) / 7), 2, "0", spec);
    case "V":
      return number(isoWeek(t).week, 2, "0", spec);
    case "w":
      return number(t.wday, 1, "0", spec);
    case "W":
      return number(Math.floor((t.yday + 7 - ((t.wday + 6) % 7)) / 7), 2, "0", spec);
    case "y":
      return number(((t.year % 100) + 100) % 100, 2, "0", spec);
    case "Y":
      return number(t.year, 1, "0", spec);
    case "z":
      return zone(t, 0, spec);
    case "Z":
      return text(t.zone.name, spec, false);
    case "%":
      return text("%", spec, false);
    default:
      return undefined;
  }
}

const SPEC = /^%([-_0^#]*)(\d*)(:*)([EO]?)([\s\S]?)/;

/** GNU `strftime`: flags, a field width, `%:z` forms and the `E`/`O` modifiers, which select nothing in the C locale. */
export function strftime(format: string, t: Fields): string {
  let out = "";
  for (let at = 0; at < format.length;) {
    const percent = format.indexOf("%", at);
    if (percent === -1) {
      out += format.slice(at);
      break;
    }
    out += format.slice(at, percent);
    const match = SPEC.exec(format.slice(percent)) as RegExpExecArray;
    const [whole, flags = "", width = "", colons = "", modifier = "", conv = ""] = match;
    at = percent + whole.length;
    if (conv === "") {
      out += whole;
      continue;
    }
    const pad = [...flags].reverse().find((flag) => flag === "-" || flag === "_" || flag === "0") as Spec["pad"];
    const spec: Spec = {
      pad,
      upper: flags.includes("^"),
      swap: flags.includes("#"),
      width: width === "" ? undefined : Number(width)
    };
    const allowed = modifier === "" || (modifier === "E" ? E_OK : O_OK).includes(conv);
    const value = allowed ? convert(t, conv, colons.length, spec) : undefined;
    out += value ?? (spec.width === undefined ? whole : whole.padStart(spec.width, " "));
  }
  return out;
}
