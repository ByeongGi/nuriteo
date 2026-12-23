import { cookies, headers } from "next/headers";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import { Providers } from "#src/app/providers.tsx";
import { embedThemeMode } from "#src/embed/embed-theme.ts";
import { SiteHeader } from "#src/components/site-header.tsx";
import { getLocale, getMessages } from "#src/i18n/server.ts";
import { parseThemeMode, THEME_COOKIE_NAME } from "#src/lib/theme.ts";
import "#src/styles/globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getMessages();
  return {
    description: t.metadata.description,
    title: {
      default: "NURITEO",
      template: "%s · NURITEO"
    }
  };
}

export const viewport: Viewport = {
  colorScheme: "light dark",
  themeColor: [
    { color: "#f7f8fa", media: "(prefers-color-scheme: light)" },
    { color: "#0e0f12", media: "(prefers-color-scheme: dark)" }
  ]
};

export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  const [cookieStore, requestHeaders] = await Promise.all([cookies(), headers()]);
  // An embed's ?theme= wins over the viewer's saved theme, without changing it.
  const themeMode =
    embedThemeMode(requestHeaders.get("x-nuriteo-request-path")) ??
    parseThemeMode(cookieStore.get(THEME_COOKIE_NAME)?.value);
  const [locale, t] = await Promise.all([getLocale(), getMessages()]);

  return (
    <html lang={locale} data-theme-mode={themeMode}>
      <body>
        <Providers locale={locale} messages={t}>
          <a
            className="fixed top-2 left-2 z-[var(--n-z-toast)] -translate-y-[150%] rounded-md bg-raised px-3 py-2 text-foreground focus:translate-y-0 focus:shadow-overlay"
            href="#main-content"
          >
            {t.common.skipToContent}
          </a>
          <div className="isolate min-h-screen">
            <SiteHeader themeMode={themeMode} />
            {children}
          </div>
        </Providers>
      </body>
    </html>
  );
}
