/**
 * Locales the web app speaks. Korean is the default and the source of truth: every key is written
 * in `messages/ko.ts` first, and `messages/en.ts` must have the same keys.
 */
export const LOCALES = ["ko", "en"] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "ko";

/** Holds the language picked in account settings; without it the browser's Accept-Language decides. */
export const LOCALE_COOKIE_NAME = "nuriteo-locale";

export const LOCALE_COOKIE_MAX_AGE_SECONDS = 31_536_000;

/** Each language is named in itself so a reader can find theirs whatever the current language is. */
export const LOCALE_NAMES: Readonly<Record<Locale, string>> = {
  en: "English",
  ko: "한국어"
};

export function isLocale(value: unknown): value is Locale {
  return LOCALES.some((locale) => locale === value);
}

export function parseLocale(value: string | undefined): Locale | undefined {
  return isLocale(value) ? value : undefined;
}

/**
 * Picks the first supported language from an Accept-Language header by quality, so
 * `en-US,en;q=0.9,ko;q=0.8` is English and `fr,ko;q=0.5` is Korean. Returns undefined when the
 * header names nothing we speak.
 */
export function negotiateLocale(acceptLanguage: string | null | undefined): Locale | undefined {
  if (!acceptLanguage) return undefined;
  const ranges = acceptLanguage
    .split(",")
    .map((part, index) => {
      const [tag = "", ...parameters] = part.trim().split(";");
      const quality = parameters
        .map((parameter) => /^\s*q=([0-9.]+)\s*$/u.exec(parameter)?.[1])
        .find((value) => value !== undefined);
      return {
        index,
        language: tag.trim().toLowerCase().split("-")[0] ?? "",
        quality: quality === undefined ? 1 : Number(quality)
      };
    })
    .filter((range) => range.language !== "" && Number.isFinite(range.quality) && range.quality > 0)
    .sort((left, right) => right.quality - left.quality || left.index - right.index);
  return ranges.map((range) => parseLocale(range.language)).find((locale) => locale !== undefined);
}

/**
 * What decides the language when no one picked one: a fixed locale, or `browser` to follow the
 * Accept-Language header. Operators set it with NURITEO_DEFAULT_LOCALE; it stays Korean unless
 * they opt in, so a browser that only says `en-US` (headless Chromium does) keeps the Korean UI.
 */
export type LocaleFallback = Locale | "browser";

export function parseLocaleFallback(value: string | undefined): LocaleFallback {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "browser") return "browser";
  return parseLocale(normalized) ?? DEFAULT_LOCALE;
}

/** The language picked in account settings wins, then the instance default (or the browser's). */
export function resolveLocale({
  acceptLanguage,
  cookie,
  fallback = DEFAULT_LOCALE
}: Readonly<{
  acceptLanguage?: string | null | undefined;
  cookie?: string | undefined;
  fallback?: LocaleFallback | undefined;
}>): Locale {
  const chosen = parseLocale(cookie);
  if (chosen !== undefined) return chosen;
  if (fallback !== "browser") return fallback;
  return negotiateLocale(acceptLanguage) ?? DEFAULT_LOCALE;
}

export function localeCookie(locale: Locale): string {
  return `${LOCALE_COOKIE_NAME}=${locale}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
}
