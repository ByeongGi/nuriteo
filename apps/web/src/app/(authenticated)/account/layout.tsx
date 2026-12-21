import type { ReactNode } from "react";

import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function AccountLayout({ children }: Readonly<{ children: ReactNode }>) {
  const t = await getMessages();
  const accountTabs = [
    { href: "/account/security", label: t.account.tabSecurity },
    { href: "/account/identities", label: t.account.tabIdentities },
    { href: "/account/tokens", label: t.account.tabTokens },
    { href: "/account/notifications", label: t.account.tabNotifications },
    { href: "/account/language", label: t.account.tabLanguage }
  ];
  return (
    <Page>
      <PageHeader title={t.account.title} />
      <PageTabs items={accountTabs} label={t.account.title} />
      {children}
    </Page>
  );
}
