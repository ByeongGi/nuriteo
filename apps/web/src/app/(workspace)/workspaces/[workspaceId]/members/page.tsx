import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { MemberDirectory } from "@/app/(workspace)/workspaces/[workspaceId]/members/_components/member-directory.tsx";
import { MembersPage } from "@/app/(workspace)/workspaces/[workspaceId]/members/_components/members-page.tsx";
import { loadWorkspaceMemberContext } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-page-data.ts";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";

export const metadata: Metadata = { title: "멤버" };

export default async function WorkspaceMembersPage({ params }: { readonly params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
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
    return <EntryUnavailable title="멤버를 불러올 수 없습니다" description="잠시 후 다시 시도하세요." reference={safeRequestReference(error)} retryHref={`/workspaces/${encodeURIComponent(workspaceId)}/members`} />;
  }
}
