"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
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

export function TeamDirectory({
  canCreateTeam,
  teams,
  workspaceId
}: Readonly<{
  canCreateTeam: boolean;
  teams: readonly Team[];
  workspaceId: string;
}>) {
  const { deferredQuery, query, setQuery, visibleTeams } = useTeamDirectory(teams);
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/teams`;
  const w = useMessages().workspacePages;
  const d = useMessages().workspacePages.teams.directory;
  const newTeam = canCreateTeam ? (
    <Link className={buttonVariants({ variant: "primary" })} href={`${base}/new`}>
      {d.newTeam}
    </Link>
  ) : undefined;

  return (
    <Page>
      <PageHeader
        actions={teams.length === 0 ? undefined : newTeam}
        description={d.description}
        title={w.teams.title}
      />
      {teams.length >= SEARCHABLE_LIST_SIZE ? (
        <SearchField
          label={d.searchLabel}
          placeholder={w.common.searchByNameOrAddress}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      ) : null}
      <p className="sr-only" role="status">
        {formatMessage(d.visibleCount, { total: teams.length, visible: visibleTeams.length })}
      </p>
      {teams.length === 0 && (
        <Panel>
          <EmptyState action={newTeam} title={canCreateTeam ? d.emptyCreateTitle : d.emptyViewTitle}>
            {canCreateTeam ? d.emptyCreateDescription : d.emptyViewDescription}
          </EmptyState>
        </Panel>
      )}
      {teams.length > 0 && visibleTeams.length === 0 ? (
        <Panel>
          <EmptyState title={w.common.noSearchResults}>{d.noResultsDescription}</EmptyState>
        </Panel>
      ) : null}
      {visibleTeams.length > 0 ? (
        <Panel flush title={formatMessage(d.countTitle, { count: visibleTeams.length })}>
          <RowList busy={query !== deferredQuery} label={d.listLabel}>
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
