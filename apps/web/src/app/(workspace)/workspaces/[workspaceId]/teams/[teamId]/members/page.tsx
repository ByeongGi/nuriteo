import { getMessages } from "#src/i18n/server.ts";
import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { TeamMemberManager } from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/members/_components/team-member-manager.tsx";
import { loadTeamContext } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-page-data.ts";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.teams.members.metadataTitle };
}

export default async function TeamMembersPage({
  params
}: {
  readonly params: Promise<{ workspaceId: string; teamId: string }>;
}) {
  const { teamId, workspaceId } = await params;
  const href = `/workspaces/${encodeURIComponent(workspaceId)}/teams/${encodeURIComponent(teamId)}/members`;
  const w = (await getMessages()).workspacePages;
  try {
    const context = await loadTeamContext(workspaceId, teamId);
    return (
      <TeamMemberManager
        canInviteMembers={context.canInviteMembers}
        canManage={context.canManageMembers}
        currentUserId={context.currentUserId}
        members={context.members}
        organizationId={context.organization.id}
        organizationMembers={context.organizationMembers}
        team={context.team}
        workspaceId={workspaceId}
      />
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        embedded
        title={w.teams.members.loadFailed}
        description={w.common.tryAgainLater}
        reference={safeRequestReference(error)}
        retryHref={href}
      />
    );
  }
}
