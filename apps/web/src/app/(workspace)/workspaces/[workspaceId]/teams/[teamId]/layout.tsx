import { redirect, unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { loadTeamContext } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-page-data.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";

export default async function TeamLayout({ children, params }: Readonly<{
  children: ReactNode;
  params: Promise<{ teamId: string; workspaceId: string }>;
}>) {
  const { teamId, workspaceId } = await params;
  const teamsHref = `/workspaces/${encodeURIComponent(workspaceId)}/teams`;
  const base = `${teamsHref}/${encodeURIComponent(teamId)}`;
  try {
    const { canRenameTeam, team } = await loadTeamContext(workspaceId, teamId);
    return (
      <Page>
        <PageHeader back={{ href: teamsHref, label: "팀" }} description={team.slug} title={team.displayName} />
        <PageTabs
          items={[
            { href: `${base}/members`, label: "멤버" },
            { href: `${base}/projects`, label: "프로젝트 접근" },
            ...(canRenameTeam ? [{ href: `${base}/settings`, label: "팀 설정" }] : [])
          ]}
          label="팀 관리 메뉴"
        />
        {children}
      </Page>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return <EntryUnavailable title="팀을 불러올 수 없습니다" description="잠시 후 다시 시도하세요." reference={safeRequestReference(error)} retryHref={base} />;
  }
}
