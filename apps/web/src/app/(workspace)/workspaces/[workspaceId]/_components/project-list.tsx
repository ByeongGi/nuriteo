"use client";

import type { Project, ProjectCollection, ProjectListState, ProjectOwner, Workspace } from "@nuriteo/api-client";
import Link from "next/link";
import { useState } from "react";
import { tv } from "tailwind-variants";

import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { SEARCHABLE_LIST_SIZE } from "@/app/(workspace)/_utils/searchable-list.ts";
import { useProjectList } from "@/app/(workspace)/workspaces/[workspaceId]/_hooks/use-project-list.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { RelativeTime } from "@/components/relative-time.tsx";
import { formatMessage } from "@/i18n/format.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import type { Messages } from "@/i18n/messages/index.ts";
import { DuplicateProjectDialog } from "@/projects/_components/duplicate-project-dialog.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { projectDetailHref, projectHref, projectStudioHref } from "@/projects/_utils/project-links.ts";

const projectListStyles = tv({
  slots: {
    toolbar: "flex items-center gap-3 max-[48rem]:flex-col max-[48rem]:items-stretch",
    filters: "flex w-fit max-w-full shrink-0 gap-1 overflow-x-auto rounded-lg bg-subtle p-1",
    filter:
      "inline-flex min-h-10 items-center rounded-md px-3 text-sm font-medium whitespace-nowrap text-muted-foreground no-underline hover:text-foreground aria-[current=page]:bg-surface aria-[current=page]:font-semibold aria-[current=page]:text-foreground aria-[current=page]:shadow-xs"
  }
});

const STATE_FILTERS = [
  { label: "filterActive", state: "active" },
  { label: "filterArchived", state: "archived" },
  { label: "filterAll", state: "all" }
] as const satisfies readonly { readonly label: keyof Messages["projects"]; readonly state: ProjectListState }[];

function projectListTitle(t: Messages, state: ProjectListState, count: number, hasMore: boolean): string {
  if (state === "archived")
    return formatMessage(hasMore ? t.projects.archivedListTitleMore : t.projects.archivedListTitle, { count });
  return formatMessage(hasMore ? t.projects.listTitleMore : t.projects.listTitle, { count });
}

interface ProjectListProps {
  readonly canCreate: boolean;
  readonly initialCollection: ProjectCollection;
  readonly state: ProjectListState;
  readonly workspace: Workspace;
}

export function ProjectList({ canCreate, initialCollection, state, workspace }: ProjectListProps) {
  const {
    error,
    hasMore,
    isLoadingMore,
    isSearchPending,
    loadMore,
    projectCount,
    projectQuery,
    setProjectQuery,
    visibleProjects
  } = useProjectList(initialCollection, state, workspace);
  const styles = projectListStyles();
  const t = useMessages();
  const [duplicating, setDuplicating] = useState<Project>();
  const scope = workspace.storageScopeId;
  const isEmpty = projectCount === 0;
  const isSearchable = projectCount >= SEARCHABLE_LIST_SIZE || hasMore;
  const showToolbar = isSearchable || state !== "active";
  const hasVisibleProjects = visibleProjects.length > 0;
  const listTitle = projectListTitle(t, state, visibleProjects.length, hasMore);
  const loadMoreHint = projectQuery.trim() === "" ? t.projects.loadMoreHint : t.projects.loadMoreSearchHint;
  const newProject = canCreate ? (
    <Link
      className={buttonVariants({ variant: "primary" })}
      href={`/workspaces/${encodeURIComponent(scope)}/projects/new`}
    >
      {t.projects.newProject}
    </Link>
  ) : undefined;

  return (
    <Page>
      <PageHeader actions={newProject} description={t.projects.description} title={t.projects.title} />
      {showToolbar && (
        <section aria-label={t.projects.toolbarLabel} className={styles.toolbar()}>
          {isSearchable && (
            <SearchField
              autoComplete="off"
              className="flex-1"
              label={t.projects.searchLabel}
              placeholder={t.projects.searchPlaceholder}
              value={projectQuery}
              onChange={(event) => setProjectQuery(event.currentTarget.value)}
            />
          )}
          <nav aria-label={t.projects.stateLabel} className={styles.filters()}>
            {STATE_FILTERS.map((filter) => (
              <Link
                aria-current={state === filter.state ? "page" : undefined}
                className={styles.filter()}
                href={projectHref(scope, filter.state)}
                key={filter.state}
              >
                {t.projects[filter.label]}
              </Link>
            ))}
          </nav>
        </section>
      )}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      <p className="sr-only" role="status">
        {isSearchPending
          ? t.projects.searchPending
          : formatMessage(t.projects.showing, { count: visibleProjects.length })}
      </p>
      {isEmpty ? (
        <Panel>
          <EmptyProjects canCreate={canCreate} state={state} workspace={workspace} />
        </Panel>
      ) : null}
      {!isEmpty && visibleProjects.length === 0 ? (
        <Panel>
          <EmptyState title={t.projects.noResultsTitle}>{t.projects.noResultsDescription}</EmptyState>
        </Panel>
      ) : null}
      {hasVisibleProjects && (
        <Panel flush title={listTitle}>
          <RowList busy={isSearchPending} label={t.projects.listLabel}>
            {visibleProjects.map((project) => (
              <ProjectRow key={project.id} onDuplicate={setDuplicating} project={project} scope={scope} state={state} />
            ))}
          </RowList>
        </Panel>
      )}
      {hasMore && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="m-0 text-sm text-muted-foreground">{loadMoreHint}</p>
          <Button disabled={isLoadingMore} onClick={() => void loadMore()}>
            {isLoadingMore ? t.projects.loadingMore : t.projects.loadMore}
          </Button>
        </div>
      )}
      {duplicating === undefined ? null : (
        <DuplicateProjectDialog
          onOpenChange={(open) => {
            if (!open) setDuplicating(undefined);
          }}
          open
          returnTo={projectHref(scope, state)}
          source={{
            kind: "project",
            owner: { ownerType: duplicating.ownerType, ownerId: duplicating.ownerId } as ProjectOwner,
            projectId: duplicating.id
          }}
          sourceName={duplicating.name}
          sourceSlug={duplicating.slug}
        />
      )}
      <div className="-ml-4 flex flex-wrap empty:hidden">
        {/* The server lists only directly granted Projects to members, so team Projects need their own way in. */}
        {canCreate ? null : (
          <Link
            className={buttonVariants({ variant: "ghost" })}
            href={`/workspaces/${encodeURIComponent(scope)}/teams`}
          >
            {t.projects.findTeamProjects}
          </Link>
        )}
        {!isSearchable && state === "active" ? (
          <Link className={buttonVariants({ variant: "ghost" })} href={projectHref(scope, "archived")}>
            {t.projects.viewArchived}
          </Link>
        ) : null}
      </div>
    </Page>
  );
}

function ProjectRow({
  onDuplicate,
  project,
  scope,
  state
}: Readonly<{
  onDuplicate: (project: Project) => void;
  project: Project;
  scope: string;
  state: ProjectListState;
}>) {
  const settingsHref = projectDetailHref(scope, state, project.id);
  const isActive = project.state === "active";
  const t = useMessages();
  return (
    <Row
      badges={
        isActive ? undefined : (
          <Badge size="sm" variant="status">
            {t.projects.archivedBadge}
          </Badge>
        )
      }
      end={
        isActive ? (
          <>
            <Button
              aria-label={formatMessage(t.projects.duplicateLabel, { name: project.name })}
              onClick={() => onDuplicate(project)}
              variant="ghost"
            >
              {t.projects.duplicate}
            </Button>
            <Link
              aria-label={formatMessage(t.projects.settingsLabel, { name: project.name })}
              className={buttonVariants({ variant: "ghost" })}
              href={settingsHref}
            >
              {t.projects.settings}
            </Link>
          </>
        ) : undefined
      }
      link={{ href: isActive ? projectStudioHref(scope, project.id) : settingsHref }}
      mark={Array.from(project.name.trim())[0]?.toUpperCase()}
      meta={
        <>
          {project.slug} · <RelativeTime value={project.updatedAt} /> {t.projects.changed}
        </>
      }
      name={project.name}
    />
  );
}

function EmptyProjects({
  canCreate,
  state,
  workspace
}: Readonly<{
  canCreate: boolean;
  state: ProjectListState;
  workspace: Workspace;
}>) {
  const t = useMessages();
  if (state === "archived")
    return <EmptyState title={t.projects.emptyArchivedTitle}>{t.projects.emptyArchivedDescription}</EmptyState>;
  if (!canCreate)
    return <EmptyState title={t.projects.emptyMemberTitle}>{t.projects.emptyMemberDescription}</EmptyState>;
  return <FirstProjectGuide workspace={workspace} />;
}

interface StartOption {
  readonly description: string;
  readonly href: string;
  readonly label: string;
  readonly primary?: boolean;
}

/** The first-run guide: ways to get a first project, and where to read more. */
function FirstProjectGuide({ workspace }: Readonly<{ workspace: Workspace }>) {
  const scope = encodeURIComponent(workspace.storageScopeId);
  const t = useMessages();
  const options: readonly StartOption[] = [
    {
      description: t.projects.startTemplateDescription,
      href: `/workspaces/${scope}/projects/new`,
      label: t.projects.startTemplate,
      primary: true
    },
    {
      description: t.projects.startZipDescription,
      href: `/workspaces/${scope}/projects/new?source=zip`,
      label: t.projects.startZip
    },
    { description: t.projects.startExampleDescription, href: "/examples", label: t.projects.startExample },
    { description: t.projects.startGuideDescription, href: "/help/getting-started", label: t.projects.startGuide }
  ];
  return (
    <div className="grid gap-5 px-6 py-10 max-[48rem]:px-4 max-[48rem]:py-6">
      <div className="grid justify-items-center gap-2 text-center">
        <p className="m-0 text-base font-semibold text-foreground">{t.projects.emptyTitle}</p>
        <p className="m-0 max-w-md text-sm text-muted-foreground">{t.projects.emptyDescription}</p>
      </div>
      <ul
        aria-label={t.projects.startOptionsLabel}
        className="m-0 grid list-none grid-cols-2 gap-3 p-0 max-[60rem]:grid-cols-1"
      >
        {options.map((option) => (
          <li key={option.label}>
            <Link
              className="grid h-full gap-1.5 rounded-lg border border-border bg-surface p-4 text-left no-underline transition-colors hover:border-strong-border hover:bg-hover"
              href={option.href}
            >
              <span
                className={
                  option.primary ? "text-sm font-semibold text-primary" : "text-sm font-semibold text-foreground"
                }
              >
                {option.label}
              </span>
              <span className="text-sm text-muted-foreground">{option.description}</span>
            </Link>
          </li>
        ))}
      </ul>
      {workspace.ownerType === "organization" ? (
        <p className="m-0 text-center text-sm text-muted-foreground">
          {t.projects.inviteQuestion}{" "}
          <Link className="font-medium text-primary" href={`/workspaces/${scope}/members/invite`}>
            {t.projects.inviteMembers}
          </Link>
        </p>
      ) : null}
    </div>
  );
}
