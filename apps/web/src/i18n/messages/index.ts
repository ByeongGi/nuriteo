import { en } from "#src/i18n/messages/en.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Locale } from "#src/i18n/locale.ts";

export type { Messages } from "#src/i18n/messages/ko.ts";

const dictionaries = { en, ko } as const;

export function messagesFor(locale: Locale) {
  return dictionaries[locale];
}
