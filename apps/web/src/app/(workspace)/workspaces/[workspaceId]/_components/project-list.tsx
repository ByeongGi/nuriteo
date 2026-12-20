"use client";

import type { Project, ProjectCollection, ProjectListState, ProjectOwner, Workspace } from "@nuriteo/api-client";
import Link from "next/link";
import { useState, type ReactNode } from "react";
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
import { DuplicateProjectDialog } from "@/projects/_components/duplicate-project-dialog.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { projectDetailHref, projectHref, projectStudioHref } from "@/projects/_utils/project-links.ts";

const projectListStyles = tv({
  slots: {
    toolbar: "flex items-center gap-3 max-[48rem]:flex-col max-[48rem]:items-stretch",
    filters: "flex w-fit max-w-full shrink-0 gap-1 overflow-x-auto rounded-lg bg-subtle p-1",
    filter: "inline-flex min-h-10 items-center rounded-md px-3 text-sm font-medium whitespace-nowrap text-muted-foreground no-underline hover:text-foreground aria-[current=page]:bg-surface aria-[current=page]:font-semibold aria-[current=page]:text-foreground aria-[current=page]:shadow-xs"
  }
});

const STATE_FILTERS = [
  { label: "활성", state: "active" },
  { label: "보관됨", state: "archived" },
  { label: "전체", state: "all" }
] as const;

interface ProjectListProps {
  readonly canCreate: boolean;
  readonly initialCollection: ProjectCollection;
  readonly state: ProjectListState;
  readonly workspace: Workspace;
}

export function ProjectList({ canCreate, initialCollection, state, workspace }: ProjectListProps) {
  const { error, hasMore, isLoadingMore, isSearchPending, loadMore, projectCount, projectQuery, setProjectQuery, visibleProjects } = useProjectList(initialCollection, state, workspace);
  const styles = projectListStyles();
  const [duplicating, setDuplicating] = useState<Project>();
  const scope = workspace.storageScopeId;
  const isEmpty = projectCount === 0;
  const isSearchable = projectCount >= SEARCHABLE_LIST_SIZE || hasMore;
  const isFirstProject = isEmpty && state !== "archived";
  const showToolbar = isSearchable || state !== "active";
  const hasVisibleProjects = visibleProjects.length > 0;
  const listTitle = `${state === "archived" ? "보관된 프로젝트" : "프로젝트"} ${visibleProjects.length}개${hasMore ? " 이상" : ""}`;
  const loadMoreHint = projectQuery.trim() === "" ? "아직 불러오지 않은 프로젝트가 있습니다." : "검색은 현재 불러온 프로젝트에 적용됩니다. 더 불러오면 검색 범위가 넓어집니다.";
  const newProject = canCreate
    ? <Link className={buttonVariants({ variant: "primary" })} href={`/workspaces/${encodeURIComponent(scope)}/projects/new`}>새 프로젝트</Link>
    : undefined;

  return (
    <Page>
      <PageHeader actions={isFirstProject ? undefined : newProject} description="프로젝트를 선택하면 Studio에서 바로 이어서 작업합니다." title="프로젝트" />
      {showToolbar && (
        <section aria-label="프로젝트 검색 및 상태 필터" className={styles.toolbar()}>
          {isSearchable && <SearchField autoComplete="off" className="flex-1" label="프로젝트 검색" placeholder="이름 또는 주소로 검색" value={projectQuery} onChange={(event) => setProjectQuery(event.currentTarget.value)} />}
          <nav aria-label="프로젝트 상태" className={styles.filters()}>
            {STATE_FILTERS.map((filter) => (
              <Link aria-current={state === filter.state ? "page" : undefined} className={styles.filter()} href={projectHref(scope, filter.state)} key={filter.state}>{filter.label}</Link>
            ))}
          </nav>
        </section>
      )}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      <p className="sr-only" role="status">{isSearchPending ? "검색 결과를 갱신하는 중" : `${visibleProjects.length}개 프로젝트 표시 중`}</p>
      {isEmpty ? (
        <Panel><EmptyProjects canCreate={canCreate} newProject={newProject} state={state} workspace={workspace} /></Panel>
      ) : null}
      {!isEmpty && visibleProjects.length === 0 ? (
        <Panel><EmptyState title="검색 결과가 없습니다">다른 이름이나 주소로 검색하세요.</EmptyState></Panel>
      ) : null}
      {hasVisibleProjects && (
        <Panel flush title={listTitle}>
          <RowList busy={isSearchPending} label="프로젝트">
            {visibleProjects.map((project) => <ProjectRow key={project.id} onDuplicate={setDuplicating} project={project} scope={scope} state={state} />)}
          </RowList>
        </Panel>
      )}
      {hasMore && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="m-0 text-sm text-muted-foreground">{loadMoreHint}</p>
          <Button disabled={isLoadingMore} onClick={() => void loadMore()}>{isLoadingMore ? "불러오는 중…" : "프로젝트 더 불러오기"}</Button>
        </div>
      )}
      {duplicating === undefined ? null : (
        <DuplicateProjectDialog
          onOpenChange={(open) => { if (!open) setDuplicating(undefined); }}
          open
          returnTo={projectHref(scope, state)}
          source={{ kind: "project", owner: { ownerType: duplicating.ownerType, ownerId: duplicating.ownerId } as ProjectOwner, projectId: duplicating.id }}
          sourceName={duplicating.name}
          sourceSlug={duplicating.slug}
        />
      )}
      <div className="-ml-4 flex flex-wrap empty:hidden">
        {/* The server lists only directly granted Projects to members, so team Projects need their own way in. */}
        {canCreate ? null : <Link className={buttonVariants({ variant: "ghost" })} href={`/workspaces/${encodeURIComponent(scope)}/teams`}>팀으로 받은 프로젝트 찾기</Link>}
        {!isSearchable && state === "active" ? <Link className={buttonVariants({ variant: "ghost" })} href={projectHref(scope, "archived")}>보관된 프로젝트 보기</Link> : null}
      </div>
    </Page>
  );
}

function ProjectRow({ onDuplicate, project, scope, state }: Readonly<{
  onDuplicate: (project: Project) => void;
  project: Project;
  scope: string;
  state: ProjectListState;
}>) {
  const settingsHref = projectDetailHref(scope, state, project.id);
  const isActive = project.state === "active";
  return (
    <Row
      badges={isActive ? undefined : <Badge size="sm" variant="status">보관됨</Badge>}
      end={isActive ? (
        <>
          <Button aria-label={`${project.name} 프로젝트 복제`} onClick={() => onDuplicate(project)} variant="ghost">복제</Button>
          <Link aria-label={`${project.name} 프로젝트 설정`} className={buttonVariants({ variant: "ghost" })} href={settingsHref}>설정</Link>
        </>
      ) : undefined}
      link={{ href: isActive ? projectStudioHref(scope, project.id) : settingsHref }}
      mark={Array.from(project.name.trim())[0]?.toUpperCase()}
      meta={<>{project.slug} · <RelativeTime value={project.updatedAt} /> 변경</>}
      name={project.name}
    />
  );
}

function EmptyProjects({ canCreate, newProject, state, workspace }: Readonly<{
  canCreate: boolean;
  newProject: ReactNode;
  state: ProjectListState;
  workspace: Workspace;
}>) {
  if (state === "archived") return <EmptyState title="보관된 프로젝트가 없습니다">프로젝트 설정에서 보관한 프로젝트가 여기에 모입니다. 언제든 복원할 수 있습니다.</EmptyState>;
  if (!canCreate) return <EmptyState title="볼 수 있는 프로젝트가 없습니다">소유자가 나에게 직접 권한을 준 프로젝트가 여기에 표시됩니다. 팀으로 받은 프로젝트는 팀 화면에서 열 수 있습니다.</EmptyState>;
  const inviteHref = `/workspaces/${encodeURIComponent(workspace.storageScopeId)}/members/invite`;
  return (
    <EmptyState
      action={(
        <>
          {newProject}
          {workspace.ownerType === "organization" ? <Link className={buttonVariants()} href={inviteHref}>멤버 초대</Link> : null}
        </>
      )}
      title="첫 프로젝트를 만들어 보세요"
    >
      이름과 템플릿만 고르면 브라우저에서 바로 코드를 쓰고 실행할 수 있습니다.
    </EmptyState>
  );
}
