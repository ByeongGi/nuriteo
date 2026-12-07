import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { TeamDeletionPanel, TeamNamePanel } from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/settings/_components/team-settings.tsx";
import { loadTeamContext } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-page-data.ts";
import { PageForm } from "#src/components/ui/page.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";

export const metadata: Metadata = { title: "팀 설정" };

export default async function TeamSettingsPage({ params }: { readonly params: Promise<{ workspaceId: string; teamId: string }> }) {
  const { teamId, workspaceId } = await params;
  const detail = `/workspaces/${encodeURIComponent(workspaceId)}/teams/${encodeURIComponent(teamId)}`;
  try {
    const context = await loadTeamContext(workspaceId, teamId);
    if (!context.canRenameTeam) redirect(detail);
    const team = { organizationId: context.organization.id, team: context.team, teamEtag: context.teamEtag };
    return (
      <>
        <SectionHeader title="팀 설정" />
        <PageForm>
          <TeamNamePanel {...team} />
          {context.canDeleteTeam ? <TeamDeletionPanel {...team} workspaceId={workspaceId} /> : null}
        </PageForm>
      </>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return <EntryUnavailable embedded title="팀 설정을 불러올 수 없습니다" description="잠시 후 다시 시도하세요." reference={safeRequestReference(error)} retryHref={`${detail}/settings`} />;
  }
}
