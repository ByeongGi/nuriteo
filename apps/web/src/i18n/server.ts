import "server-only";

import { cookies, headers } from "next/headers";
import { cache } from "react";

import { LOCALE_COOKIE_NAME, parseLocaleFallback, resolveLocale } from "#src/i18n/locale.ts";
import type { Locale } from "#src/i18n/locale.ts";
import { messagesFor } from "#src/i18n/messages/index.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

/**
 * The request's language: the cookie set from account settings, then NURITEO_DEFAULT_LOCALE
 * (`ko`, `en`, or `browser` for Accept-Language), then Korean.
 */
export const getLocale = cache(async (): Promise<Locale> => {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  return resolveLocale({
    acceptLanguage: headerStore.get("accept-language"),
    cookie: cookieStore.get(LOCALE_COOKIE_NAME)?.value,
    fallback: parseLocaleFallback(process.env.NURITEO_DEFAULT_LOCALE)
  });
});

/** The dictionary for server components; client components use `useMessages()`. */
export async function getMessages(): Promise<Messages> {
  return messagesFor(await getLocale());
}
