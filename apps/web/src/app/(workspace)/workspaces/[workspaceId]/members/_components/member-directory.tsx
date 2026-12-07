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

export function MemberDirectory({ currentUserId, members, workspaceId }: Readonly<{
  currentUserId: string;
  members: readonly OrganizationMember[];
  workspaceId: string;
}>) {
  const { deferredQuery, names, query, role, setQuery, setRole, visibleMembers } = useMemberDirectory(members);
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/members`;

  return (
    <>
      {members.length >= SEARCHABLE_LIST_SIZE ? (
        <section aria-label="멤버 검색 및 필터" className="grid gap-3 md:grid-cols-[minmax(0,1fr)_12rem]">
          <SearchField label="멤버 검색" placeholder="이름으로 검색" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
          <SelectField label="역할 필터" labelHidden options={[{ value: "all", label: "모든 역할" }, { value: "owner", label: "소유자" }, { value: "member", label: "멤버" }]} value={role} onValueChange={setRole} />
        </section>
      ) : null}
      <p className="sr-only" role="status">전체 {members.length}명 중 {visibleMembers.length}명</p>
      {visibleMembers.length === 0 ? (
        <Panel><EmptyState title="조건에 맞는 멤버가 없습니다">검색어를 지우거나 다른 역할을 선택하세요.</EmptyState></Panel>
      ) : (
        <Panel
          flush
          footer={(
            <>
              <span>이름, 역할, 계정 ID를 파일로 저장할 수 있습니다. 이메일은 포함되지 않습니다.</span>
              <Button variant="ghost" onClick={() => downloadMemberCsv(members)}>CSV 내보내기</Button>
            </>
          )}
          title={`멤버 ${visibleMembers.length}명`}
        >
          <RowList busy={query !== deferredQuery} label="워크스페이스 멤버">
            {visibleMembers.map((member) => <MemberRow base={base} isCurrentUser={member.userId === currentUserId} key={member.userId} member={member} name={names.get(member.userId) ?? member.displayName} />)}
          </RowList>
        </Panel>
      )}
    </>
  );
}

function MemberRow({ base, isCurrentUser, member, name }: Readonly<{
  base: string;
  isCurrentUser: boolean;
  member: OrganizationMember;
  name: string;
}>) {
  return (
    <Row
      badges={isCurrentUser ? <Badge size="sm" tone="accent" variant="status">나</Badge> : undefined}
      end={<span className="text-sm text-muted-foreground">{memberRoleLabel(member.role)}</span>}
      link={{ href: `${base}/${encodeURIComponent(member.userId)}` }}
      mark={Array.from(member.displayName.trim())[0]?.toUpperCase()}
      name={name}
    />
  );
}
