"use client";

import { ErrorView } from "#src/app/_components/error-view.tsx";
import { I18nProvider } from "#src/i18n/i18n-provider.tsx";
import { DEFAULT_LOCALE, LOCALE_COOKIE_NAME, parseLocale } from "#src/i18n/locale.ts";
import { messagesFor } from "#src/i18n/messages/index.ts";
import "#src/styles/globals.css";

interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

export default function GlobalError({ error, reset }: GlobalErrorProps) {
  const reference = error.digest && /^[A-Za-z0-9_-]{1,128}$/u.test(error.digest)
    ? error.digest
    : undefined;
  // The root layout and its provider are gone here, so read the chosen language straight from the cookie.
  const locale = chosenLocale() ?? DEFAULT_LOCALE;

  return (
    <html lang={locale} data-theme-mode="system">
      <body>
        <I18nProvider locale={locale} messages={messagesFor(locale)}>
          <ErrorView onRetry={reset} reference={reference} />
        </I18nProvider>
      </body>
    </html>
  );
}

function chosenLocale() {
  if (typeof document === "undefined") return undefined;
  const entry = document.cookie.split("; ").find((cookie) => cookie.startsWith(`${LOCALE_COOKIE_NAME}=`));
  return parseLocale(entry?.slice(LOCALE_COOKIE_NAME.length + 1));
}
