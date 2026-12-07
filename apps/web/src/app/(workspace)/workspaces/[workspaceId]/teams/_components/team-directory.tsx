"use client";

import type { Team } from "@nuriteo/api-client";
import Link from "next/link";

import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { SEARCHABLE_LIST_SIZE } from "@/app/(workspace)/_utils/searchable-list.ts";
import { useTeamDirectory } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_hooks/use-team-directory.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";

export function TeamDirectory({ canCreateTeam, teams, workspaceId }: Readonly<{
  canCreateTeam: boolean;
  teams: readonly Team[];
  workspaceId: string;
}>) {
  const { deferredQuery, query, setQuery, visibleTeams } = useTeamDirectory(teams);
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/teams`;
  const newTeam = canCreateTeam ? <Link className={buttonVariants({ variant: "primary" })} href={`${base}/new`}>새 팀</Link> : undefined;

  return (
    <Page>
      <PageHeader actions={teams.length === 0 ? undefined : newTeam} description="여러 멤버에게 프로젝트 권한을 한 번에 줄 때 팀을 사용합니다." title="팀" />
      {teams.length >= SEARCHABLE_LIST_SIZE ? (
        <SearchField label="팀 검색" placeholder="이름 또는 주소로 검색" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
      ) : null}
      <p className="sr-only" role="status">전체 {teams.length}개 중 {visibleTeams.length}개</p>
      {teams.length === 0 && (
        <Panel>
          <EmptyState action={newTeam} title={canCreateTeam ? "첫 팀을 만들어 보세요" : "볼 수 있는 팀이 없습니다"}>
            {canCreateTeam ? "팀에 멤버를 모으고 프로젝트를 연결하면 팀원 모두가 같은 권한을 받습니다." : "팀은 소유자가 만들 수 있습니다. 속한 팀이 생기면 여기에 표시됩니다."}
          </EmptyState>
        </Panel>
      )}
      {teams.length > 0 && visibleTeams.length === 0 ? (
        <Panel><EmptyState title="검색 결과가 없습니다">다른 이름이나 주소로 검색하세요.</EmptyState></Panel>
      ) : null}
      {visibleTeams.length > 0 ? (
        <Panel flush title={`팀 ${visibleTeams.length}개`}>
          <RowList busy={query !== deferredQuery} label="워크스페이스 팀">
            {visibleTeams.map((team) => (
              <Row
                key={team.id}
                link={{ href: `${base}/${encodeURIComponent(team.id)}/members` }}
                mark={Array.from(team.displayName.trim())[0]?.toUpperCase()}
                meta={team.slug}
                name={team.displayName}
              />
            ))}
          </RowList>
        </Panel>
      ) : null}
    </Page>
  );
}
