"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { OrganizationMember, Team, TeamMember } from "@nuriteo/api-client";
import Link from "next/link";

import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { SEARCHABLE_LIST_SIZE } from "@/app/(workspace)/_utils/searchable-list.ts";
import { useTeamMemberManager } from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/members/_hooks/use-team-member-manager.ts";
import { teamRoleLabel, teamRoleOptions } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-role.ts";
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

export function TeamMemberManager({
  canInviteMembers,
  canManage,
  currentUserId,
  members,
  organizationId,
  organizationMembers,
  team,
  workspaceId
}: Readonly<{
  canInviteMembers: boolean;
  canManage: boolean;
  currentUserId: string;
  members: readonly TeamMember[];
  organizationId: string;
  organizationMembers: readonly OrganizationMember[];
  team: Team;
  workspaceId: string;
}>) {
  const {
    add,
    availableMembers,
    changeRole,
    error,
    isPending,
    names,
    pendingRemoval,
    query,
    remove,
    setPendingRemoval,
    setQuery,
    status,
    visibleMembers
  } = useTeamMemberManager({ members, organizationId, organizationMembers, team });
  const w = useMessages().workspacePages;
  const m = useMessages().workspacePages.teams.members;
  const nameOf = (member: TeamMember) => names.get(member.userId) ?? m.unknownMember;

  const showAddForm = canManage && availableMembers.length > 0;
  const showAllMembersAdded = canManage && availableMembers.length === 0;
  const inviteHint = canInviteMembers ? m.inviteHint : "";
  const footer = showAllMembersAdded ? (
    <>
      <span>
        {m.allInTeam}
        {inviteHint}
      </span>
      {canInviteMembers && (
        <Link className={buttonVariants()} href={`/workspaces/${encodeURIComponent(workspaceId)}/members/invite`}>
          {w.common.inviteMember}
        </Link>
      )}
    </>
  ) : undefined;

  return (
    <>
      <SectionHeader description={m.description} title={m.title} />
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      {showAddForm && (
        <Panel title={m.addMember}>
          <form
            aria-busy={isPending}
            className="grid items-start gap-3 sm:[&>[data-slot=button]]:mt-[1.5625rem] sm:grid-cols-[minmax(0,1fr)_minmax(9rem,.4fr)_auto]"
            onSubmit={add}
          >
            <SelectField
              disabled={isPending}
              label={w.common.workspaceMember}
              name="userId"
              options={availableMembers.map((member) => ({
                value: member.userId,
                label: names.get(member.userId) ?? member.displayName
              }))}
              placeholder={w.common.selectMember}
              required
            />
            <SelectField
              defaultValue="member"
              disabled={isPending}
              label={m.teamRole}
              name="role"
              options={teamRoleOptions(w)}
            />
            <Button disabled={isPending} type="submit" variant="primary">
              {m.addMember}
            </Button>
          </form>
        </Panel>
      )}
      {members.length >= SEARCHABLE_LIST_SIZE && (
        <SearchField
          label={m.searchLabel}
          placeholder={w.common.searchByName}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      )}
      {visibleMembers.length === 0 ? (
        <Panel>
          <EmptyMembers canManage={canManage} hasMembers={members.length > 0} />
        </Panel>
      ) : (
        <Panel flush footer={footer} title={formatMessage(m.countTitle, { count: visibleMembers.length })}>
          <RowList label={m.listLabel}>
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
        confirmLabel={m.removeFromTeam}
        description={m.removeDescription}
        open={pendingRemoval !== undefined}
        title={
          pendingRemoval === undefined
            ? m.removeTitle
            : formatMessage(m.removeNamedTitle, { name: nameOf(pendingRemoval) })
        }
        onCancel={() => setPendingRemoval(undefined)}
        onConfirm={() => void remove()}
      />
    </>
  );
}

function EmptyMembers({ canManage, hasMembers }: Readonly<{ canManage: boolean; hasMembers: boolean }>) {
  const w = useMessages().workspacePages;
  if (hasMembers)
    return <EmptyState title={w.common.noSearchResults}>{w.teams.members.noResultsDescription}</EmptyState>;
  const guidance = canManage ? w.teams.members.emptyManage : w.teams.members.emptyView;
  return <EmptyState title={w.teams.members.emptyTitle}>{guidance}</EmptyState>;
}

function TeamMemberRow({
  canManage,
  isCurrentUser,
  isPending,
  member,
  name,
  onChangeRole,
  onRemove
}: Readonly<{
  canManage: boolean;
  isCurrentUser: boolean;
  isPending: boolean;
  member: TeamMember;
  name: string;
  onChangeRole: (role: string) => void;
  onRemove: () => void;
}>) {
  const w = useMessages().workspacePages;
  const end = canManage ? (
    <>
      <SelectField
        className="min-w-32"
        disabled={isPending}
        label={formatMessage(w.teams.members.rowRoleLabel, { name })}
        labelHidden
        options={teamRoleOptions(w)}
        value={member.role}
        onValueChange={onChangeRole}
      />
      {!isCurrentUser && (
        <Button
          aria-label={formatMessage(w.teams.members.rowRemoveLabel, { name })}
          disabled={isPending}
          variant="ghost"
          onClick={onRemove}
        >
          {w.teams.members.remove}
        </Button>
      )}
    </>
  ) : (
    <span className="text-sm text-muted-foreground">{teamRoleLabel(member.role, w)}</span>
  );
  return (
    <Row
      badges={
        isCurrentUser ? (
          <Badge size="sm" tone="accent" variant="status">
            {w.common.me}
          </Badge>
        ) : undefined
      }
      end={end}
      name={name}
      wide={canManage}
    />
  );
}
