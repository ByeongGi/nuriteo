import { listOrganizationInvitations } from "@/services/organization-invitations/api.ts";

import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { InvitationDirectory } from "@/app/(workspace)/workspaces/[workspaceId]/members/invitations/_components/invitation-directory.tsx";
import { MembersPage } from "@/app/(workspace)/workspaces/[workspaceId]/members/_components/members-page.tsx";
import { loadWorkspaceMemberContext } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-page-data.ts";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "초대 내역" };

export default async function WorkspaceInvitationsPage({ params }: { readonly params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  try {
    const context = await loadWorkspaceMemberContext(workspaceId);
    if (!context.canManage) redirect(`/workspaces/${encodeURIComponent(workspaceId)}/members`);
    const invitations = await listOrganizationInvitations(await createServerApiClient(), context.organization.id);
    return (
      <MembersPage canManage={context.canManage} workspaceId={workspaceId}>
        <InvitationDirectory invitations={invitations.data.items} members={context.members} organizationId={context.organization.id} workspaceId={workspaceId} />
      </MembersPage>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return <EntryUnavailable title="초대 내역을 불러올 수 없습니다" description="잠시 후 다시 시도하세요." reference={safeRequestReference(error)} retryHref={`/workspaces/${encodeURIComponent(workspaceId)}/members/invitations`} />;
  }
}
