import type { ReactNode } from "react";

import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";

const updateTabs = [
  { exact: true, href: "/admin/system/updates", label: "현재 상태" },
  { href: "/admin/system/updates/history", label: "승인 이력" }
] as const;

export default function UpdatesLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <Page>
      <PageHeader title="버전 관리" description="설치된 버전과 업데이트 준비 상태를 확인합니다. 업데이트 자체는 서버에서 직접 실행합니다." />
      <PageTabs items={updateTabs} label="버전 관리" />
      {children}
    </Page>
  );
}
