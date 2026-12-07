import type { ReactNode } from "react";

import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";

const accountTabs = [
  { href: "/account/security", label: "보안" },
  { href: "/account/identities", label: "연결된 로그인" },
  { href: "/account/tokens", label: "개인 토큰" },
  { href: "/account/notifications", label: "알림 설정" }
] as const;

export default function AccountLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <Page>
      <PageHeader title="계정 설정" />
      <PageTabs items={accountTabs} label="계정 설정" />
      {children}
    </Page>
  );
}
