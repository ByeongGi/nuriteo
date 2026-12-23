import { getMessages } from "#src/i18n/server.ts";
import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { TeamCreateForm } from "@/app/(workspace)/workspaces/[workspaceId]/teams/new/_components/team-create-form.tsx";
import { loadTeamCollectionContext } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-page-data.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.teams.create.title };
}

export default async function NewTeamPage({ params }: { readonly params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  const w = (await getMessages()).workspacePages;
  try {
    const context = await loadTeamCollectionContext(workspaceId);
    if (!context.canCreateTeam) redirect(`/workspaces/${encodeURIComponent(workspaceId)}/teams`);
    return (
      <Page>
        <PageHeader
          back={{ href: `/workspaces/${encodeURIComponent(workspaceId)}/teams`, label: w.teams.title }}
          description={w.teams.create.description}
          title={w.teams.create.title}
        />
        <PageForm>
          <TeamCreateForm organizationId={context.organization.id} workspaceId={workspaceId} />
        </PageForm>
      </Page>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title={w.teams.create.loadFailed}
        description={w.teams.create.loadFailedDescription}
        reference={safeRequestReference(error)}
        retryHref={`/workspaces/${encodeURIComponent(workspaceId)}/teams/new`}
      />
    );
  }
}
