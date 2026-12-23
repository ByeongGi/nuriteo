"use client";

import type { OrganizationInvitation, OrganizationMember } from "@nuriteo/api-client";
import Link from "next/link";

import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { InvitationLink } from "@/app/(workspace)/workspaces/[workspaceId]/members/_components/invitation-link.tsx";
import { memberRoleLabel } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-role.ts";
import { useInvitationDirectory } from "@/app/(workspace)/workspaces/[workspaceId]/members/invitations/_hooks/use-invitation-directory.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SegmentedControl } from "@/components/ui/segmented-control.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

const INVITATION_STATUS_TONE: Record<OrganizationInvitation["status"], "accent" | "neutral" | "success"> = {
  accepted: "success",
  declined: "neutral",
  expired: "neutral",
  pending: "accent",
  revoked: "neutral",
  superseded: "neutral"
};

function dateFormatter(w: WorkspacePagesMessages) {
  return new Intl.DateTimeFormat(w.common.dateLocale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Seoul"
  });
}

export function InvitationDirectory({
  invitations,
  members,
  organizationId,
  workspaceId
}: Readonly<{
  invitations: readonly OrganizationInvitation[];
  members: readonly OrganizationMember[];
  organizationId: string;
  workspaceId: string;
}>) {
  const { error, filter, isPending, oneTimeUrl, pendingCount, reissue, revoke, setFilter, status, visibleInvitations } =
    useInvitationDirectory(invitations, organizationId);
  const inviteHref = `/workspaces/${encodeURIComponent(workspaceId)}/members/invite`;
  const w = useMessages().workspacePages;
  const nameByUserId = new Map(members.map((member) => [member.userId, member.displayName] as const));

  return (
    <>
      {oneTimeUrl === undefined ? null : <InvitationLink key={oneTimeUrl} url={oneTimeUrl} />}
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      {invitations.length === pendingCount ? null : (
        <SegmentedControl
          aria-label={w.invitations.filterLabel}
          className="w-fit max-w-full"
          options={[
            { value: "pending", label: formatMessage(w.invitations.filterPending, { count: pendingCount }) },
            { value: "all", label: formatMessage(w.invitations.filterAll, { count: invitations.length }) }
          ]}
          value={filter}
          onValueChange={setFilter}
        />
      )}
      {visibleInvitations.length === 0 ? (
        <Panel>
          <EmptyState
            action={
              <Link className={buttonVariants()} href={inviteHref}>
                {w.invitations.inviteAction}
              </Link>
            }
            title={w.invitations.emptyTitle}
          >
            {w.invitations.emptyDescription}
          </EmptyState>
        </Panel>
      ) : (
        <Panel
          description={w.invitations.reissueNote}
          flush
          title={formatMessage(w.invitations.countTitle, { count: visibleInvitations.length })}
        >
          <RowList label={w.invitations.listLabel}>
            {visibleInvitations.map((invitation) => (
              <InvitationRow
                invitation={invitation}
                isPending={isPending}
                key={invitation.id}
                reissue={reissue}
                revoke={revoke}
                inviteeName={
                  nameByUserId.get(invitation.inviteeUserId) ??
                  formatMessage(w.invitations.unknownAccount, { id: invitation.inviteeUserId.slice(-8) })
                }
              />
            ))}
          </RowList>
        </Panel>
      )}
    </>
  );
}

function InvitationRow({
  invitation,
  inviteeName,
  isPending,
  reissue,
  revoke
}: Readonly<{
  invitation: OrganizationInvitation;
  inviteeName: string;
  isPending: boolean;
  reissue: (invitation: OrganizationInvitation) => Promise<void>;
  revoke: (invitation: OrganizationInvitation) => Promise<void>;
}>) {
  const w = useMessages().workspacePages;
  const formatter = dateFormatter(w);
  const actions = (
    <>
      <Button disabled={isPending} onClick={() => void reissue(invitation)}>
        {w.invitations.reissue}
      </Button>
      <Button disabled={isPending} variant="ghost" onClick={() => void revoke(invitation)}>
        {w.invitations.revoke}
      </Button>
    </>
  );
  return (
    <Row
      badges={
        <Badge size="sm" tone={INVITATION_STATUS_TONE[invitation.status]} variant="status">
          {w.invitations.status[invitation.status]}
        </Badge>
      }
      end={invitation.status === "pending" ? actions : undefined}
      meta={formatMessage(w.invitations.rowMeta, {
        created: formatter.format(new Date(invitation.createdAt)),
        expires: formatter.format(new Date(invitation.expiresAt))
      })}
      name={formatMessage(w.invitations.rowName, {
        name: inviteeName,
        role: memberRoleLabel(invitation.proposedRole, w)
      })}
      wide
    />
  );
}
