"use client";

import type { OrganizationMember } from "@nuriteo/api-client";

import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { SEARCHABLE_LIST_SIZE } from "@/app/(workspace)/_utils/searchable-list.ts";
import { useMemberDirectory } from "@/app/(workspace)/workspaces/[workspaceId]/members/_hooks/use-member-directory.ts";
import { downloadMemberCsv } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/download-member-csv.ts";
import { memberRoleLabel } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-role.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export function MemberDirectory({
  currentUserId,
  members,
  workspaceId
}: Readonly<{
  currentUserId: string;
  members: readonly OrganizationMember[];
  workspaceId: string;
}>) {
  const { deferredQuery, names, query, role, setQuery, setRole, visibleMembers } = useMemberDirectory(members);
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/members`;
  const w = useMessages().workspacePages;

  return (
    <>
      {members.length >= SEARCHABLE_LIST_SIZE ? (
        <section aria-label={w.members.filterLabel} className="grid gap-3 md:grid-cols-[minmax(0,1fr)_12rem]">
          <SearchField
            label={w.members.searchLabel}
            placeholder={w.common.searchByName}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <SelectField
            label={w.members.roleFilter}
            labelHidden
            options={[
              { value: "all", label: w.members.allRoles },
              { value: "owner", label: w.roles.owner },
              { value: "member", label: w.roles.member }
            ]}
            value={role}
            onValueChange={setRole}
          />
        </section>
      ) : null}
      <p className="sr-only" role="status">
        {formatMessage(w.members.visibleCount, { total: members.length, visible: visibleMembers.length })}
      </p>
      {visibleMembers.length === 0 ? (
        <Panel>
          <EmptyState title={w.members.noMatchTitle}>{w.members.noMatchDescription}</EmptyState>
        </Panel>
      ) : (
        <Panel
          flush
          footer={
            <>
              <span>{w.members.csvNote}</span>
              <Button variant="ghost" onClick={() => downloadMemberCsv(members)}>
                {w.members.exportCsv}
              </Button>
            </>
          }
          title={formatMessage(w.members.countTitle, { count: visibleMembers.length })}
        >
          <RowList busy={query !== deferredQuery} label={w.members.listLabel}>
            {visibleMembers.map((member) => (
              <MemberRow
                base={base}
                isCurrentUser={member.userId === currentUserId}
                key={member.userId}
                member={member}
                name={names.get(member.userId) ?? member.displayName}
              />
            ))}
          </RowList>
        </Panel>
      )}
    </>
  );
}

function MemberRow({
  base,
  isCurrentUser,
  member,
  name
}: Readonly<{
  base: string;
  isCurrentUser: boolean;
  member: OrganizationMember;
  name: string;
}>) {
  const w = useMessages().workspacePages;
  return (
    <Row
      badges={
        isCurrentUser ? (
          <Badge size="sm" tone="accent" variant="status">
            {w.common.me}
          </Badge>
        ) : undefined
      }
      end={<span className="text-sm text-muted-foreground">{memberRoleLabel(member.role, w)}</span>}
      link={{ href: `${base}/${encodeURIComponent(member.userId)}` }}
      mark={Array.from(member.displayName.trim())[0]?.toUpperCase()}
      name={name}
    />
  );
}
