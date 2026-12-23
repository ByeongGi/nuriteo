"use client";

import { isServer, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { I18nProvider } from "#src/i18n/i18n-provider.tsx";
import type { Locale } from "#src/i18n/locale.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000
      }
    }
  });
}

let browserQueryClient: QueryClient | undefined;

function getQueryClient(): QueryClient {
  if (isServer) {
    return createQueryClient();
  }

  browserQueryClient ??= createQueryClient();
  return browserQueryClient;
}

export function Providers({
  children,
  locale,
  messages
}: Readonly<{
  children: ReactNode;
  locale: Locale;
  messages: Messages;
}>) {
  return (
    <I18nProvider locale={locale} messages={messages}>
      <QueryClientProvider client={getQueryClient()}>{children}</QueryClientProvider>
    </I18nProvider>
  );
}
