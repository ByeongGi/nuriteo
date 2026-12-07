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

const INVITATION_STATUS: Record<OrganizationInvitation["status"], { readonly label: string; readonly tone: "accent" | "neutral" | "success" }> = {
  accepted: { label: "수락함", tone: "success" },
  declined: { label: "거절함", tone: "neutral" },
  expired: { label: "만료됨", tone: "neutral" },
  pending: { label: "수락 대기", tone: "accent" },
  revoked: { label: "취소됨", tone: "neutral" },
  superseded: { label: "새 초대로 바뀜", tone: "neutral" }
};

const dateFormatter = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" });

export function InvitationDirectory({ invitations, members, organizationId, workspaceId }: Readonly<{
  invitations: readonly OrganizationInvitation[];
  members: readonly OrganizationMember[];
  organizationId: string;
  workspaceId: string;
}>) {
  const { error, filter, isPending, oneTimeUrl, pendingCount, reissue, revoke, setFilter, status, visibleInvitations } = useInvitationDirectory(invitations, organizationId);
  const inviteHref = `/workspaces/${encodeURIComponent(workspaceId)}/members/invite`;
  const nameByUserId = new Map(members.map((member) => [member.userId, member.displayName] as const));

  return (
    <>
      {oneTimeUrl === undefined ? null : <InvitationLink key={oneTimeUrl} url={oneTimeUrl} />}
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      {invitations.length === pendingCount ? null : (
        <SegmentedControl
          aria-label="초대 표시 범위"
          className="w-fit max-w-full"
          options={[{ value: "pending", label: `수락 대기 ${pendingCount}` }, { value: "all", label: `전체 ${invitations.length}` }]}
          value={filter}
          onValueChange={setFilter}
        />
      )}
      {visibleInvitations.length === 0 ? (
        <Panel>
          <EmptyState action={<Link className={buttonVariants()} href={inviteHref}>멤버 초대하기</Link>} title="수락을 기다리는 초대가 없습니다">
            누리터 계정이 있는 사람을 이메일로 초대하면 수락할 때까지 여기에 표시됩니다.
          </EmptyState>
        </Panel>
      ) : (
        <Panel description="다시 발급하면 이전 링크는 쓸 수 없게 됩니다." flush title={`초대 ${visibleInvitations.length}건`}>
          <RowList label="워크스페이스 초대">
            {visibleInvitations.map((invitation) => (
              <InvitationRow
                invitation={invitation}
                isPending={isPending}
                key={invitation.id}
                reissue={reissue}
                revoke={revoke}
                inviteeName={nameByUserId.get(invitation.inviteeUserId) ?? `계정 ${invitation.inviteeUserId.slice(-8)}`}
              />
            ))}
          </RowList>
        </Panel>
      )}
    </>
  );
}

function InvitationRow({ invitation, inviteeName, isPending, reissue, revoke }: Readonly<{
  invitation: OrganizationInvitation;
  inviteeName: string;
  isPending: boolean;
  reissue: (invitation: OrganizationInvitation) => Promise<void>;
  revoke: (invitation: OrganizationInvitation) => Promise<void>;
}>) {
  const status = INVITATION_STATUS[invitation.status];
  const actions = (
    <>
      <Button disabled={isPending} onClick={() => void reissue(invitation)}>다시 발급</Button>
      <Button disabled={isPending} variant="ghost" onClick={() => void revoke(invitation)}>초대 취소</Button>
    </>
  );
  return (
    <Row
      badges={<Badge size="sm" tone={status.tone} variant="status">{status.label}</Badge>}
      end={invitation.status === "pending" ? actions : undefined}
      meta={`${dateFormatter.format(new Date(invitation.createdAt))} 초대 · ${dateFormatter.format(new Date(invitation.expiresAt))} 만료`}
      name={`${inviteeName} · ${memberRoleLabel(invitation.proposedRole)}로 초대`}
      wide
    />
  );
}
