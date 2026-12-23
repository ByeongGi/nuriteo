"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";
import type { Project, Team, TeamProjectRole } from "@nuriteo/api-client";
import Link from "next/link";

import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { SEARCHABLE_LIST_SIZE } from "@/app/(workspace)/_utils/searchable-list.ts";
import { useTeamProjectManager } from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/projects/_hooks/use-team-project-manager.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { projectStudioHref } from "@/projects/_utils/project-links.ts";
import { projectRoleHelp, projectRoleLabel, projectRoleOptions } from "@/projects/_utils/project-roles.ts";

export function TeamProjectManager({
  canManage,
  grants,
  organizationId,
  projects,
  team,
  workspaceId
}: Readonly<{
  canManage: boolean;
  grants: readonly TeamProjectRole[];
  organizationId: string;
  projects: readonly Project[];
  team: Team;
  workspaceId: string;
}>) {
  const {
    add,
    availableProjects,
    changeRole,
    error,
    isPending,
    pendingRemoval,
    projectById,
    query,
    remove,
    setPendingRemoval,
    setQuery,
    status,
    visibleGrants
  } = useTeamProjectManager({ grants, organizationId, projects, team });
  const messages = useMessages();
  const w = useMessages().workspacePages;
  const roleOptions = projectRoleOptions(messages);
  const p = useMessages().workspacePages.teams.projects;
  const nameOf = (grant: TeamProjectRole) => projectById.get(grant.projectId)?.name ?? p.unknownProject;

  const studioLink = (grant: TeamProjectRole) =>
    projectById.has(grant.projectId) ? { href: projectStudioHref(workspaceId, grant.projectId) } : undefined;

  const createProjectAction =
    canManage && projects.length === 0 ? (
      <Link
        className={buttonVariants({ variant: "primary" })}
        href={`/workspaces/${encodeURIComponent(workspaceId)}/projects/new`}
      >
        {p.newProject}
      </Link>
    ) : undefined;

  return (
    <>
      <SectionHeader description={formatMessage(p.description, { help: projectRoleHelp(messages) })} title={p.title} />
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      {canManage && availableProjects.length > 0 ? (
        <Panel title={p.connect}>
          <form
            aria-busy={isPending}
            className="grid items-start gap-3 sm:[&>[data-slot=button]]:mt-[1.5625rem] sm:grid-cols-[minmax(0,1fr)_minmax(8rem,.35fr)_auto]"
            onSubmit={add}
          >
            <SelectField
              disabled={isPending}
              label={p.projectLabel}
              name="projectId"
              options={availableProjects.map((project) => ({
                value: project.id,
                label: `${project.name} · ${project.slug}`
              }))}
              placeholder={p.selectProject}
              required
            />
            <SelectField
              defaultValue="read"
              disabled={isPending}
              label={p.projectRole}
              name="role"
              options={roleOptions}
            />
            <Button disabled={isPending} type="submit" variant="primary">
              {p.connect}
            </Button>
          </form>
        </Panel>
      ) : null}
      {grants.length >= SEARCHABLE_LIST_SIZE ? (
        <SearchField
          label={p.searchLabel}
          placeholder={w.common.searchByNameOrAddress}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      ) : null}
      {grants.length === 0 && (
        <Panel>
          <EmptyState action={createProjectAction} title={p.emptyTitle}>
            {emptyReason(canManage, projects.length, w)}
          </EmptyState>
        </Panel>
      )}
      {grants.length > 0 && visibleGrants.length === 0 ? (
        <Panel>
          <EmptyState title={w.common.noSearchResults}>{w.teams.directory.noResultsDescription}</EmptyState>
        </Panel>
      ) : null}
      {visibleGrants.length > 0 && (
        <Panel
          flush
          footer={canManage && availableProjects.length === 0 ? p.allConnected : undefined}
          title={formatMessage(p.countTitle, { count: visibleGrants.length })}
        >
          <RowList label={p.listLabel}>
            {visibleGrants.map((grant) => (
              <Row
                end={
                  canManage ? (
                    <>
                      <SelectField
                        className="min-w-28"
                        disabled={isPending}
                        label={formatMessage(p.rowRoleLabel, { name: nameOf(grant) })}
                        labelHidden
                        options={roleOptions}
                        value={grant.role}
                        onValueChange={(value) => void changeRole(grant, value)}
                      />
                      <Button
                        aria-label={formatMessage(p.rowDisconnectLabel, { name: nameOf(grant) })}
                        disabled={isPending}
                        variant="ghost"
                        onClick={() => setPendingRemoval(grant)}
                      >
                        {p.disconnect}
                      </Button>
                    </>
                  ) : (
                    <span className="text-sm text-muted-foreground">{projectRoleLabel(grant.role, messages)}</span>
                  )
                }
                key={grant.projectId}
                link={studioLink(grant)}
                meta={projectById.get(grant.projectId)?.slug}
                name={nameOf(grant)}
                wide={canManage}
              />
            ))}
          </RowList>
        </Panel>
      )}
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={p.disconnect}
        description={p.disconnectDescription}
        open={pendingRemoval !== undefined}
        title={
          pendingRemoval === undefined
            ? p.disconnectTitle
            : formatMessage(p.disconnectNamedTitle, { name: nameOf(pendingRemoval) })
        }
        onCancel={() => setPendingRemoval(undefined)}
        onConfirm={() => void remove()}
      />
    </>
  );
}

function emptyReason(canManage: boolean, projectCount: number, w: WorkspacePagesMessages): string {
  if (!canManage) return w.teams.projects.emptyNoManage;
  if (projectCount === 0) return w.teams.projects.emptyNoProjects;
  return w.teams.projects.emptyPick;
}
