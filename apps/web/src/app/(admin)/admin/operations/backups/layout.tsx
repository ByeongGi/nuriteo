import type { ReactNode } from "react";

import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";

const backupTabs = [
  { exact: true, href: "/admin/operations/backups", label: "현황" },
  { href: "/admin/operations/backups/policy", label: "자동 백업 설정" },
  { href: "/admin/operations/backups/actions", label: "직접 실행" }
] as const;

export default function BackupsLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <Page>
      <PageHeader title="백업과 복구" description="문제가 생겼을 때 되돌릴 수 있도록 데이터를 주기적으로 복사해 둡니다." />
      <PageTabs items={backupTabs} label="백업과 복구" />
      {children}
    </Page>
  );
}
