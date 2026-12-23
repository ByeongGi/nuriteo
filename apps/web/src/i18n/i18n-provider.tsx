"use client";

import { createContext, useContext } from "react";
import type { ReactNode } from "react";

import { DEFAULT_LOCALE } from "#src/i18n/locale.ts";
import type { Locale } from "#src/i18n/locale.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

interface I18nValue {
  readonly locale: Locale;
  readonly messages: Messages;
}

// Without a provider (a story, an isolated test) components fall back to the Korean source text.
const I18nContext = createContext<I18nValue>({ locale: DEFAULT_LOCALE, messages: ko });

/** The root layout passes the request's dictionary so client bundles never carry every language. */
export function I18nProvider({
  children,
  locale,
  messages
}: Readonly<{
  children: ReactNode;
  locale: Locale;
  messages: Messages;
}>) {
  return <I18nContext value={{ locale, messages }}>{children}</I18nContext>;
}

export function useMessages(): Messages {
  return useContext(I18nContext).messages;
}

export function useLocale(): Locale {
  return useContext(I18nContext).locale;
}
