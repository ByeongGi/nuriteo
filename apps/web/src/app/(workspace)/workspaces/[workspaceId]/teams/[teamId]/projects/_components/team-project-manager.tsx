"use client";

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
import { PROJECT_ROLE_HELP, PROJECT_ROLE_OPTIONS, projectRoleLabel } from "@/projects/_utils/project-roles.ts";

export function TeamProjectManager({ canManage, grants, organizationId, projects, team, workspaceId }: Readonly<{
  canManage: boolean;
  grants: readonly TeamProjectRole[];
  organizationId: string;
  projects: readonly Project[];
  team: Team;
  workspaceId: string;
}>) {
  const { add, availableProjects, changeRole, error, isPending, pendingRemoval, projectById, query, remove, setPendingRemoval, setQuery, status, visibleGrants } = useTeamProjectManager({ grants, organizationId, projects, team });
  const nameOf = (grant: TeamProjectRole) => projectById.get(grant.projectId)?.name ?? "보관되었거나 볼 수 없는 프로젝트";

  const studioLink = (grant: TeamProjectRole) => projectById.has(grant.projectId) ? { href: projectStudioHref(workspaceId, grant.projectId) } : undefined;

  const createProjectAction = canManage && projects.length === 0
    ? <Link className={buttonVariants({ variant: "primary" })} href={`/workspaces/${encodeURIComponent(workspaceId)}/projects/new`}>새 프로젝트</Link>
    : undefined;

  return (
    <>
      <SectionHeader description={`연결한 프로젝트의 권한을 팀원 모두가 함께 받습니다. ${PROJECT_ROLE_HELP}`} title="프로젝트 접근" />
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      {canManage && availableProjects.length > 0 ? (
        <Panel title="프로젝트 연결">
          <form aria-busy={isPending} className="grid items-start gap-3 sm:[&>[data-slot=button]]:mt-[1.5625rem] sm:grid-cols-[minmax(0,1fr)_minmax(8rem,.35fr)_auto]" onSubmit={add}>
            <SelectField disabled={isPending} label="프로젝트" name="projectId" options={availableProjects.map((project) => ({ value: project.id, label: `${project.name} · ${project.slug}` }))} placeholder="프로젝트 선택" required />
            <SelectField defaultValue="read" disabled={isPending} label="프로젝트 권한" name="role" options={PROJECT_ROLE_OPTIONS} />
            <Button disabled={isPending} type="submit" variant="primary">프로젝트 연결</Button>
          </form>
        </Panel>
      ) : null}
      {grants.length >= SEARCHABLE_LIST_SIZE ? (
        <SearchField label="연결된 프로젝트 검색" placeholder="이름 또는 주소로 검색" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
      ) : null}
      {grants.length === 0 && (
        <Panel>
          <EmptyState
            action={createProjectAction}
            title="연결된 프로젝트가 없습니다"
          >
            {emptyReason(canManage, projects.length)}
          </EmptyState>
        </Panel>
      )}
      {grants.length > 0 && visibleGrants.length === 0 ? (
        <Panel><EmptyState title="검색 결과가 없습니다">다른 이름이나 주소로 검색하세요.</EmptyState></Panel>
      ) : null}
      {visibleGrants.length > 0 && (
        <Panel flush footer={canManage && availableProjects.length === 0 ? "워크스페이스의 모든 활성 프로젝트가 연결되어 있습니다." : undefined} title={`연결된 프로젝트 ${visibleGrants.length}개`}>
          <RowList label="팀 프로젝트 권한">
            {visibleGrants.map((grant) => (
              <Row
                end={canManage ? (
                  <>
                    <SelectField className="min-w-28" disabled={isPending} label={`${nameOf(grant)} 권한`} labelHidden options={PROJECT_ROLE_OPTIONS} value={grant.role} onValueChange={(value) => void changeRole(grant, value)} />
                    <Button aria-label={`${nameOf(grant)} 연결 해제`} disabled={isPending} variant="ghost" onClick={() => setPendingRemoval(grant)}>연결 해제</Button>
                  </>
                ) : <span className="text-sm text-muted-foreground">{projectRoleLabel(grant.role)}</span>}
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
        confirmLabel="연결 해제"
        description="팀원이 이 팀을 통해 받은 프로젝트 권한이 바로 사라집니다. 프로젝트는 그대로 남고 나중에 다시 연결할 수 있습니다."
        open={pendingRemoval !== undefined}
        title={pendingRemoval === undefined ? "연결을 해제할까요?" : `${nameOf(pendingRemoval)} 연결을 해제할까요?`}
        onCancel={() => setPendingRemoval(undefined)}
        onConfirm={() => void remove()}
      />
    </>
  );
}

function emptyReason(canManage: boolean, projectCount: number): string {
  if (!canManage) return "소유자가 프로젝트를 연결하면 여기에 표시됩니다.";
  if (projectCount === 0) return "워크스페이스에 아직 프로젝트가 없습니다. 프로젝트를 만든 다음 이 팀에 연결하세요.";
  return "위에서 프로젝트와 권한을 선택해 연결하세요.";
}
