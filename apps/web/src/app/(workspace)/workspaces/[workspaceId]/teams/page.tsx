import { getMessages } from "#src/i18n/server.ts";
import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { TeamDirectory } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_components/team-directory.tsx";
import { loadTeamCollectionContext } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-page-data.ts";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.teams.title };
}

export default async function TeamsPage({ params }: { readonly params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  const w = (await getMessages()).workspacePages;
  try {
    const context = await loadTeamCollectionContext(workspaceId);
    return <TeamDirectory canCreateTeam={context.canCreateTeam} teams={context.teams} workspaceId={workspaceId} />;
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title={w.teams.loadFailed}
        description={w.common.tryAgainLater}
        reference={safeRequestReference(error)}
        retryHref={`/workspaces/${encodeURIComponent(workspaceId)}/teams`}
      />
    );
  }
}
