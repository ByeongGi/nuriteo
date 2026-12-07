"use client";

import { AppNavigation } from "#src/app/_components/app-navigation.tsx";
import type { AppNavigationItem } from "#src/app/_components/app-navigation.tsx";

export function WorkspaceNavigation({ organization, workspaceId }: Readonly<{
  organization: boolean;
  workspaceId: string;
}>) {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}`;
  const items: readonly AppNavigationItem[] = [
    { href: base, icon: "projects", label: "프로젝트" },
    ...(organization ? [
      { href: `${base}/members`, icon: "members" as const, label: "멤버" },
      { href: `${base}/teams`, icon: "teams" as const, label: "팀" }
    ] : []),
    { href: `${base}/settings`, icon: "settings", label: "워크스페이스 설정" }
  ];
  return <AppNavigation label="워크스페이스 메뉴" sections={[{ items }]} />;
}
