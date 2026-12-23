import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { TechnicalDetails } from "@/app/(workspace)/_components/technical-details.tsx";
import {
  MemberRemovalPanel,
  MemberRolePanel
} from "@/app/(workspace)/workspaces/[workspaceId]/members/[userId]/_components/member-management.tsx";
import {
  loadWorkspaceMemberContext,
  requireMember
} from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-page-data.ts";
import { memberRoleLabel } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-role.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.memberDetail.metadataTitle };
}

export default async function WorkspaceMemberDetailPage({
  params
}: {
  readonly params: Promise<{ workspaceId: string; userId: string }>;
}) {
  const { userId, workspaceId } = await params;
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/members`;
  const w = (await getMessages()).workspacePages;
  try {
    const context = await loadWorkspaceMemberContext(workspaceId);
    const member = requireMember(context.members, userId, base);
    const isCurrentUser = member.userId === context.currentUserId;
    const canChange = context.canManage && !isCurrentUser;
    const readOnlyNotice = isCurrentUser ? w.memberDetail.selfRoleNotice : w.memberDetail.ownerOnlyNotice;
    return (
      <Page>
        <PageHeader
          back={{ href: base, label: w.members.title }}
          description={`${context.organization.displayName} ${memberRoleLabel(member.role, w)}`}
          title={
            isCurrentUser ? formatMessage(w.memberDetail.selfTitle, { name: member.displayName }) : member.displayName
          }
        />
        <PageForm>
          {canChange ? (
            <MemberRolePanel member={member} organizationId={context.organization.id} />
          ) : (
            <Panel
              description={w.roles.help}
              title={formatMessage(w.memberDetail.roleTitle, { role: memberRoleLabel(member.role, w) })}
            >
              <p className="m-0 text-sm text-foreground">{readOnlyNotice}</p>
            </Panel>
          )}
          <TechnicalDetails items={[{ label: w.memberDetail.accountId, value: member.userId }]} />
          {canChange ? (
            <MemberRemovalPanel member={member} organizationId={context.organization.id} workspaceId={workspaceId} />
          ) : null}
        </PageForm>
      </Page>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title={w.memberDetail.loadFailed}
        description={w.common.tryAgainLater}
        reference={safeRequestReference(error)}
        retryHref={`${base}/${encodeURIComponent(userId)}`}
      />
    );
  }
}
