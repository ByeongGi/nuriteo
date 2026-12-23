import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { MemberInviteForm } from "@/app/(workspace)/workspaces/[workspaceId]/members/invite/_components/member-invite-form.tsx";
import { loadWorkspaceMemberContext } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-page-data.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.invite.title };
}

export default async function InviteWorkspaceMemberPage({
  params
}: {
  readonly params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const w = (await getMessages()).workspacePages;
  try {
    const context = await loadWorkspaceMemberContext(workspaceId);
    if (!context.canManage) redirect(`/workspaces/${encodeURIComponent(workspaceId)}/members`);
    return (
      <Page>
        <PageHeader
          back={{ href: `/workspaces/${encodeURIComponent(workspaceId)}/members`, label: w.members.title }}
          description={formatMessage(w.invite.description, { workspace: context.organization.displayName })}
          title={w.invite.title}
        />
        <PageForm>
          <MemberInviteForm organizationId={context.organization.id} />
        </PageForm>
      </Page>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title={w.invite.loadFailed}
        description={w.invite.loadFailedDescription}
        reference={safeRequestReference(error)}
        retryHref={`/workspaces/${encodeURIComponent(workspaceId)}/members/invite`}
      />
    );
  }
}
