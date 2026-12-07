import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { TechnicalDetails } from "@/app/(workspace)/_components/technical-details.tsx";
import { MemberRemovalPanel, MemberRolePanel } from "@/app/(workspace)/workspaces/[workspaceId]/members/[userId]/_components/member-management.tsx";
import { loadWorkspaceMemberContext, requireMember } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-page-data.ts";
import { MEMBER_ROLE_HELP, memberRoleLabel } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-role.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";

export const metadata: Metadata = { title: "멤버 정보" };

export default async function WorkspaceMemberDetailPage({ params }: { readonly params: Promise<{ workspaceId: string; userId: string }> }) {
  const { userId, workspaceId } = await params;
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/members`;
  try {
    const context = await loadWorkspaceMemberContext(workspaceId);
    const member = requireMember(context.members, userId, base);
    const isCurrentUser = member.userId === context.currentUserId;
    const canChange = context.canManage && !isCurrentUser;
    const readOnlyNotice = isCurrentUser ? "내 역할은 직접 바꿀 수 없습니다. 다른 소유자에게 요청하세요." : "역할 변경과 제외는 소유자가 할 수 있습니다.";
    return (
      <Page>
        <PageHeader
          back={{ href: base, label: "멤버" }}
          description={`${context.organization.displayName} ${memberRoleLabel(member.role)}`}
          title={isCurrentUser ? `${member.displayName} (나)` : member.displayName}
        />
        <PageForm>
          {canChange
            ? <MemberRolePanel member={member} organizationId={context.organization.id} />
            : (
              <Panel description={MEMBER_ROLE_HELP} title={`역할: ${memberRoleLabel(member.role)}`}>
                <p className="m-0 text-sm text-foreground">{readOnlyNotice}</p>
              </Panel>
            )}
          <TechnicalDetails items={[{ label: "계정 ID", value: member.userId }]} />
          {canChange ? <MemberRemovalPanel member={member} organizationId={context.organization.id} workspaceId={workspaceId} /> : null}
        </PageForm>
      </Page>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return <EntryUnavailable title="멤버 정보를 불러올 수 없습니다" description="잠시 후 다시 시도하세요." reference={safeRequestReference(error)} retryHref={`${base}/${encodeURIComponent(userId)}`} />;
  }
}
