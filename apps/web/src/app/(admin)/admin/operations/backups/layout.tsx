import type { ReactNode } from "react";

import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function BackupsLayout({ children }: Readonly<{ children: ReactNode }>) {
  const copy = (await getMessages()).admin.shell.backups;
  const backupTabs = [
    { exact: true, href: "/admin/operations/backups", label: copy.tabOverview },
    { href: "/admin/operations/backups/policy", label: copy.tabPolicy },
    { href: "/admin/operations/backups/actions", label: copy.tabActions }
  ] as const;
  return (
    <Page>
      <PageHeader title={copy.title} description={copy.description} />
      <PageTabs items={backupTabs} label={copy.title} />
      {children}
    </Page>
  );
}
