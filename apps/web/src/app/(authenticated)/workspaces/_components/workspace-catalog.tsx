"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";

import { useWorkspaceCatalog } from "@/app/(authenticated)/workspaces/_hooks/use-workspace-catalog.ts";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { SegmentedControl } from "@/components/ui/segmented-control.tsx";
import { formatMessage } from "@/i18n/format.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import { workspaceOwnerLabel } from "@/lib/workspace-selection.ts";

export function WorkspaceScreen({
  invitationStatus,
  workspaces
}: Readonly<{
  invitationStatus?: string | undefined;
  workspaces: readonly Workspace[];
}>) {
  const t = useMessages();
  return (
    <Page>
      <PageHeader
        actions={
          <Link className={buttonVariants({ variant: "primary" })} href="/workspaces/new/organization">
            {t.workspaces.createShared}
          </Link>
        }
        description={t.workspaces.description}
        title={t.workspaces.title}
      />
      {invitationStatus === undefined ? null : <Feedback tone="success">{invitationStatus}</Feedback>}
      <WorkspaceCatalog workspaces={workspaces} />
    </Page>
  );
}

export function EmptyWorkspaceScreen() {
  const t = useMessages();
  return (
    <Page>
      <PageHeader title={t.workspaces.emptyPageTitle} />
      <Panel>
        <EmptyState
          action={
            <>
              <Link className={buttonVariants({ variant: "primary" })} href="/workspaces/new/organization">
                {t.workspaces.createShared}
              </Link>
              <Link className={buttonVariants({ variant: "ghost" })} href="/workspaces">
                {t.workspaces.recheckAccess}
              </Link>
            </>
          }
          title={t.workspaces.emptyTitle}
        >
          {t.workspaces.emptyDescription}
        </EmptyState>
      </Panel>
    </Page>
  );
}

function WorkspaceCatalog({ workspaces }: Readonly<{ workspaces: readonly Workspace[] }>) {
  const { catalog, filter, isFiltering, query, setFilter, setQuery, showFilters } = useWorkspaceCatalog(workspaces);
  const t = useMessages();

  return (
    <>
      {showFilters ? (
        <section
          aria-label={t.workspaces.filtersLabel}
          className="flex items-center gap-3 max-[48rem]:flex-col max-[48rem]:items-stretch"
        >
          <SearchField
            className="flex-1"
            label={t.workspaces.searchLabel}
            placeholder={t.workspaces.searchPlaceholder}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <SegmentedControl
            aria-label={t.workspaces.typeLabel}
            options={[
              { value: "all", label: formatMessage(t.workspaces.filterAll, { count: workspaces.length }) },
              { value: "user", label: formatMessage(t.workspaces.filterUser, { count: catalog.personalCount }) },
              {
                value: "organization",
                label: formatMessage(t.workspaces.filterOrganization, { count: catalog.organizationCount })
              }
            ]}
            value={filter}
            onValueChange={setFilter}
          />
        </section>
      ) : null}
      {catalog.filteredWorkspaces.length === 0 ? (
        <Panel>
          <EmptyState title={t.workspaces.noMatchTitle}>{t.workspaces.noMatchDescription}</EmptyState>
        </Panel>
      ) : (
        <Panel flush title={formatMessage(t.workspaces.listTitle, { count: catalog.filteredWorkspaces.length })}>
          <RowList busy={isFiltering} label={t.workspaces.listLabel}>
            {catalog.filteredWorkspaces.map((workspace) => (
              <WorkspaceRow key={workspace.storageScopeId} workspace={workspace} />
            ))}
          </RowList>
        </Panel>
      )}
    </>
  );
}

function WorkspaceRow({ workspace }: Readonly<{ workspace: Workspace }>) {
  const t = useMessages();
  const usage = workspace.ownerType === "user" ? t.workspaces.usageUser : t.workspaces.usageOrganization;
  return (
    <Row
      link={{
        href: `/workspaces/${encodeURIComponent(workspace.storageScopeId)}`,
        label: formatMessage(t.workspaces.open, { name: workspace.displayLabel })
      }}
      mark={Array.from(workspace.displayLabel.trim())[0]?.toUpperCase()}
      meta={formatMessage(t.workspaces.rowMeta, { owner: workspaceOwnerLabel(workspace, t), usage })}
      name={workspace.displayLabel}
    />
  );
}
