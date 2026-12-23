import { getMessages } from "#src/i18n/server.ts";
import { redirect, unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { loadTeamContext } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-page-data.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";

export default async function TeamLayout({
  children,
  params
}: Readonly<{
  children: ReactNode;
  params: Promise<{ teamId: string; workspaceId: string }>;
}>) {
  const { teamId, workspaceId } = await params;
  const teamsHref = `/workspaces/${encodeURIComponent(workspaceId)}/teams`;
  const base = `${teamsHref}/${encodeURIComponent(teamId)}`;
  const w = (await getMessages()).workspacePages;
  try {
    const { canRenameTeam, team } = await loadTeamContext(workspaceId, teamId);
    return (
      <Page>
        <PageHeader back={{ href: teamsHref, label: w.teams.title }} description={team.slug} title={team.displayName} />
        <PageTabs
          items={[
            { href: `${base}/members`, label: w.teams.layout.tabMembers },
            { href: `${base}/projects`, label: w.teams.layout.tabProjects },
            ...(canRenameTeam ? [{ href: `${base}/settings`, label: w.teams.layout.tabSettings }] : [])
          ]}
          label={w.teams.layout.tabsLabel}
        />
        {children}
      </Page>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title={w.teams.loadFailed}
        description={w.common.tryAgainLater}
        reference={safeRequestReference(error)}
        retryHref={base}
      />
    );
  }
}
