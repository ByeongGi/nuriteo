import type { Locale } from "#src/i18n/locale.ts";

const PUBLISHED_DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "long",
  timeZone: "UTC",
  year: "numeric"
};

const PUBLISHED_DATE_FORMATS: Readonly<Record<Locale, Intl.DateTimeFormat>> = {
  en: new Intl.DateTimeFormat("en-US", PUBLISHED_DATE_OPTIONS),
  ko: new Intl.DateTimeFormat("ko-KR", PUBLISHED_DATE_OPTIONS)
};

export function formatPublishedDate(value: string, locale: Locale = "ko"): string {
  return PUBLISHED_DATE_FORMATS[locale].format(new Date(value));
}
