import Link from "next/link";
import type { ReactNode } from "react";

import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { getMessages } from "#src/i18n/server.ts";

/** Frame of the member list and the invitation list. Only owners can see or send invitations. */
export async function MembersPage({
  canManage,
  children,
  workspaceId
}: Readonly<{
  canManage: boolean;
  children: ReactNode;
  workspaceId: string;
}>) {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/members`;
  const w = (await getMessages()).workspacePages;
  return (
    <Page>
      <PageHeader
        actions={
          canManage ? (
            <Link className={buttonVariants({ variant: "primary" })} href={`${base}/invite`}>
              {w.common.inviteMember}
            </Link>
          ) : undefined
        }
        description={canManage ? w.members.descriptionOwner : w.members.descriptionMember}
        title={w.members.title}
      />
      {canManage ? (
        <PageTabs
          items={[
            { exact: true, href: base, label: w.members.title },
            { href: `${base}/invitations`, label: w.members.tabInvitations }
          ]}
          label={w.members.tabsLabel}
        />
      ) : null}
      {children}
    </Page>
  );
}
