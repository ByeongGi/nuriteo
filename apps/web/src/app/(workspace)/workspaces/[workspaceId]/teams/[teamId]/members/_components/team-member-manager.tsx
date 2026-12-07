"use client";

import type { OrganizationMember, Team, TeamMember } from "@nuriteo/api-client";
import Link from "next/link";

import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { SEARCHABLE_LIST_SIZE } from "@/app/(workspace)/_utils/searchable-list.ts";
import { useTeamMemberManager } from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/members/_hooks/use-team-member-manager.ts";
import { TEAM_ROLE_OPTIONS, teamRoleLabel } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-role.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

export function TeamMemberManager({ canInviteMembers, canManage, currentUserId, members, organizationId, organizationMembers, team, workspaceId }: Readonly<{
  canInviteMembers: boolean;
  canManage: boolean;
  currentUserId: string;
  members: readonly TeamMember[];
  organizationId: string;
  organizationMembers: readonly OrganizationMember[];
  team: Team;
  workspaceId: string;
}>) {
  const { add, availableMembers, changeRole, error, isPending, names, pendingRemoval, query, remove, setPendingRemoval, setQuery, status, visibleMembers } = useTeamMemberManager({ members, organizationId, organizationMembers, team });
  const nameOf = (member: TeamMember) => names.get(member.userId) ?? "이름을 확인할 수 없는 멤버";

  const showAddForm = canManage && availableMembers.length > 0;
  const showAllMembersAdded = canManage && availableMembers.length === 0;
  const inviteHint = canInviteMembers ? " 더 추가하려면 먼저 워크스페이스에 초대하세요." : "";
  const footer = showAllMembersAdded
    ? (
      <>
        <span>워크스페이스의 모든 멤버가 이 팀에 있습니다.{inviteHint}</span>
        {canInviteMembers && <Link className={buttonVariants()} href={`/workspaces/${encodeURIComponent(workspaceId)}/members/invite`}>멤버 초대</Link>}
      </>
    )
    : undefined;

  return (
    <>
      <SectionHeader description="팀원은 팀에 연결된 프로젝트를 함께 쓰고, 팀 관리자는 팀 이름과 멤버도 관리합니다." title="멤버" />
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      {showAddForm && (
        <Panel title="멤버 추가">
          <form aria-busy={isPending} className="grid items-start gap-3 sm:[&>[data-slot=button]]:mt-[1.5625rem] sm:grid-cols-[minmax(0,1fr)_minmax(9rem,.4fr)_auto]" onSubmit={add}>
            <SelectField disabled={isPending} label="워크스페이스 멤버" name="userId" options={availableMembers.map((member) => ({ value: member.userId, label: names.get(member.userId) ?? member.displayName }))} placeholder="멤버 선택" required />
            <SelectField defaultValue="member" disabled={isPending} label="팀 역할" name="role" options={TEAM_ROLE_OPTIONS} />
            <Button disabled={isPending} type="submit" variant="primary">멤버 추가</Button>
          </form>
        </Panel>
      )}
      {members.length >= SEARCHABLE_LIST_SIZE && (
        <SearchField label="팀 멤버 검색" placeholder="이름으로 검색" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
      )}
      {visibleMembers.length === 0 ? (
        <Panel>
          <EmptyMembers canManage={canManage} hasMembers={members.length > 0} />
        </Panel>
      ) : (
        <Panel
          flush
          footer={footer}
          title={`팀 멤버 ${visibleMembers.length}명`}
        >
          <RowList label="팀 멤버">
            {visibleMembers.map((member) => (
              <TeamMemberRow
                canManage={canManage}
                isCurrentUser={member.userId === currentUserId}
                isPending={isPending}
                key={member.userId}
                member={member}
                name={nameOf(member)}
                onChangeRole={(value) => void changeRole(member, value)}
                onRemove={() => setPendingRemoval(member)}
              />
            ))}
          </RowList>
        </Panel>
      )}
      <ConfirmationDialog
        busy={isPending}
        confirmLabel="팀에서 제외"
        description="이 팀을 통해 받은 프로젝트 권한이 바로 사라집니다. 워크스페이스 멤버 자격은 유지되며 나중에 다시 추가할 수 있습니다."
        open={pendingRemoval !== undefined}
        title={pendingRemoval === undefined ? "팀에서 제외할까요?" : `${nameOf(pendingRemoval)} 님을 팀에서 제외할까요?`}
        onCancel={() => setPendingRemoval(undefined)}
        onConfirm={() => void remove()}
      />
    </>
  );
}

function EmptyMembers({ canManage, hasMembers }: Readonly<{ canManage: boolean; hasMembers: boolean }>) {
  if (hasMembers) return <EmptyState title="검색 결과가 없습니다">다른 이름으로 검색하세요.</EmptyState>;
  const guidance = canManage ? "위에서 멤버를 선택해 추가하세요. 추가된 사람은 팀의 프로젝트 권한을 바로 받습니다." : "팀 관리자나 소유자가 멤버를 추가할 수 있습니다.";
  return <EmptyState title="아직 팀에 멤버가 없습니다">{guidance}</EmptyState>;
}

function TeamMemberRow({ canManage, isCurrentUser, isPending, member, name, onChangeRole, onRemove }: Readonly<{
  canManage: boolean;
  isCurrentUser: boolean;
  isPending: boolean;
  member: TeamMember;
  name: string;
  onChangeRole: (role: string) => void;
  onRemove: () => void;
}>) {
  const end = canManage
    ? (
      <>
        <SelectField className="min-w-32" disabled={isPending} label={`${name} 팀 역할`} labelHidden options={TEAM_ROLE_OPTIONS} value={member.role} onValueChange={onChangeRole} />
        {!isCurrentUser && <Button aria-label={`${name} 팀에서 제외`} disabled={isPending} variant="ghost" onClick={onRemove}>제외</Button>}
      </>
    )
    : <span className="text-sm text-muted-foreground">{teamRoleLabel(member.role)}</span>;
  return (
    <Row
      badges={isCurrentUser ? <Badge size="sm" tone="accent" variant="status">나</Badge> : undefined}
      end={end}
      name={name}
      wide={canManage}
    />
  );
}
