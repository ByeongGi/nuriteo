"use client";

import Link from "next/link";

import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export function AdminAccessRequired({ description }: { readonly description: string }) {
  const t = useMessages();
  return (
    <Page>
      <PageHeader title={t.admin.shell.accessRequiredTitle} description={description} />
      <Link className={buttonVariants({ className: "justify-self-start", variant: "primary" })} href="/workspaces">
        {t.admin.shell.backToWorkspaces}
      </Link>
    </Page>
  );
}
