import type { ReactNode } from "react";

import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function UpdatesLayout({ children }: Readonly<{ children: ReactNode }>) {
  const copy = (await getMessages()).admin.shell.updates;
  const updateTabs = [
    { exact: true, href: "/admin/system/updates", label: copy.tabCurrent },
    { href: "/admin/system/updates/history", label: copy.tabHistory }
  ] as const;
  return (
    <Page>
      <PageHeader title={copy.title} description={copy.description} />
      <PageTabs items={updateTabs} label={copy.title} />
      {children}
    </Page>
  );
}
