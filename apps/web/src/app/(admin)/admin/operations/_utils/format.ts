import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

type FormatMessages = Pick<Messages, "admin">;

const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();

/** A fixed zone keeps server-rendered times equal to the hydrated ones. */
function dateTimeFormat(locale: string): Intl.DateTimeFormat {
  let format = dateTimeFormats.get(locale);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" });
    dateTimeFormats.set(locale, format);
  }
  return format;
}

export function formatDateTime(value: string, t: FormatMessages = ko): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : dateTimeFormat(t.admin.format.numberLocale).format(date);
}

export function formatCount(value: number, t: FormatMessages = ko): string {
  return value.toLocaleString(t.admin.format.numberLocale);
}

/** Accepts decimal strings because storage totals can exceed the safe integer range. */
export function formatBytes(value: number | string, t: FormatMessages = ko): string {
  let amount = BigInt(value);
  const units = ["", "KB", "MB", "GB", "TB", "PB"] as const;
  let unit = 0;
  let remainder = 0n;
  while (amount >= 1024n && unit < units.length - 1) {
    remainder = amount % 1024n;
    amount /= 1024n;
    unit += 1;
  }
  const tenths = (remainder * 10n) / 1024n;
  const fraction = tenths === 0n ? "" : `.${tenths}`;
  if (unit === 0) return formatMessage(t.admin.format.bytes, { amount: String(amount) });
  return `${amount.toLocaleString(t.admin.format.numberLocale)}${fraction} ${units[unit]}`;
}

export function formatDuration(seconds: number, t: FormatMessages = ko): string {
  const { days, hours, minutes, seconds: secondsUnit } = t.admin.format;
  if (seconds > 0 && seconds % 86_400 === 0) return formatMessage(days, { count: formatCount(seconds / 86_400, t) });
  if (seconds > 0 && seconds % 3_600 === 0) return formatMessage(hours, { count: formatCount(seconds / 3_600, t) });
  if (seconds > 0 && seconds % 60 === 0) return formatMessage(minutes, { count: formatCount(seconds / 60, t) });
  return formatMessage(secondsUnit, { count: formatCount(seconds, t) });
}

export function formatAge(seconds: number, t: FormatMessages = ko): string {
  const { days, hours, minutes, seconds: secondsUnit } = t.admin.format;
  if (seconds < 60) return formatMessage(secondsUnit, { count: seconds });
  if (seconds < 3_600) return formatMessage(minutes, { count: Math.floor(seconds / 60) });
  if (seconds < 86_400) return formatMessage(hours, { count: Math.floor(seconds / 3_600) });
  return formatMessage(days, { count: Math.floor(seconds / 86_400) });
}
