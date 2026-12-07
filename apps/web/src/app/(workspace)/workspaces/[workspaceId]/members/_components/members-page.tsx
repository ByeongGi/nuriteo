import Link from "next/link";
import type { ReactNode } from "react";

import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";

/** Frame of the member list and the invitation list. Only owners can see or send invitations. */
export function MembersPage({ canManage, children, workspaceId }: Readonly<{
  canManage: boolean;
  children: ReactNode;
  workspaceId: string;
}>) {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/members`;
  return (
    <Page>
      <PageHeader
        actions={canManage ? <Link className={buttonVariants({ variant: "primary" })} href={`${base}/invite`}>멤버 초대</Link> : undefined}
        description={canManage ? "함께 일하는 사람과 역할을 관리합니다." : "함께 일하는 사람을 확인합니다. 초대와 역할 변경은 소유자가 할 수 있습니다."}
        title="멤버"
      />
      {canManage ? (
        <PageTabs
          items={[
            { exact: true, href: base, label: "멤버" },
            { href: `${base}/invitations`, label: "초대 내역" }
          ]}
          label="멤버 관리 메뉴"
        />
      ) : null}
      {children}
    </Page>
  );
}
