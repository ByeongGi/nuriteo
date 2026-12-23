import { formatMessage } from "#src/i18n/format.ts";
import type { Locale } from "#src/i18n/locale.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const INTL_LOCALES: Readonly<Record<Locale, string>> = { en: "en-US", ko: "ko-KR" };

/** Dates read in Korean time whatever the language: the instance's users share one calendar. */
export function dateFormatFor(
  locale: Locale,
  options: Intl.DateTimeFormatOptions = { dateStyle: "medium" }
): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(INTL_LOCALES[locale], { ...options, timeZone: "Asia/Seoul" });
}

export const dateFormat = dateFormatFor("ko");

export function relativeTimeLabel(
  value: string,
  now: number,
  t: Pick<Messages, "relativeTime"> = ko,
  format: Intl.DateTimeFormat = dateFormat
): string {
  const elapsed = now - new Date(value).valueOf();
  if (elapsed < MINUTE) return t.relativeTime.justNow;
  if (elapsed < HOUR) return formatMessage(t.relativeTime.minutesAgo, { count: Math.floor(elapsed / MINUTE) });
  if (elapsed < DAY) return formatMessage(t.relativeTime.hoursAgo, { count: Math.floor(elapsed / HOUR) });
  if (elapsed < 7 * DAY) return formatMessage(t.relativeTime.daysAgo, { count: Math.floor(elapsed / DAY) });
  return format.format(new Date(value));
}
