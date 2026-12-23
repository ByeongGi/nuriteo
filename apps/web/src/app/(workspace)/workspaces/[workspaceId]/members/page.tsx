import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { MemberDirectory } from "@/app/(workspace)/workspaces/[workspaceId]/members/_components/member-directory.tsx";
import { MembersPage } from "@/app/(workspace)/workspaces/[workspaceId]/members/_components/members-page.tsx";
import { loadWorkspaceMemberContext } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-page-data.ts";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.members.title };
}

export default async function WorkspaceMembersPage({ params }: { readonly params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  const w = (await getMessages()).workspacePages;
  try {
    const context = await loadWorkspaceMemberContext(workspaceId);
    return (
      <MembersPage canManage={context.canManage} workspaceId={workspaceId}>
        <MemberDirectory currentUserId={context.currentUserId} members={context.members} workspaceId={workspaceId} />
      </MembersPage>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title={w.members.loadFailed}
        description={w.common.tryAgainLater}
        reference={safeRequestReference(error)}
        retryHref={`/workspaces/${encodeURIComponent(workspaceId)}/members`}
      />
    );
  }
}
