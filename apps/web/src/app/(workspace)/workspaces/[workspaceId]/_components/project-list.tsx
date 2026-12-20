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
  const showToolbar = isSearchable || state !== "active";
  const hasVisibleProjects = visibleProjects.length > 0;
  const listTitle = `${state === "archived" ? "보관된 프로젝트" : "프로젝트"} ${visibleProjects.length}개${hasMore ? " 이상" : ""}`;
  const loadMoreHint = projectQuery.trim() === "" ? "아직 불러오지 않은 프로젝트가 있습니다." : "검색은 현재 불러온 프로젝트에 적용됩니다. 더 불러오면 검색 범위가 넓어집니다.";
  const newProject = canCreate
    ? <Link className={buttonVariants({ variant: "primary" })} href={`/workspaces/${encodeURIComponent(scope)}/projects/new`}>새 프로젝트</Link>
    : undefined;

  return (
    <Page>
      <PageHeader actions={newProject} description="프로젝트를 선택하면 Studio에서 바로 이어서 작업합니다." title="프로젝트" />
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
        <Panel><EmptyProjects canCreate={canCreate} state={state} workspace={workspace} /></Panel>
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

function EmptyProjects({ canCreate, state, workspace }: Readonly<{
  canCreate: boolean;
  state: ProjectListState;
  workspace: Workspace;
}>) {
  if (state === "archived") return <EmptyState title="보관된 프로젝트가 없습니다">프로젝트 설정에서 보관한 프로젝트가 여기에 모입니다. 언제든 복원할 수 있습니다.</EmptyState>;
  if (!canCreate) return <EmptyState title="볼 수 있는 프로젝트가 없습니다">소유자가 나에게 직접 권한을 준 프로젝트가 여기에 표시됩니다. 팀으로 받은 프로젝트는 팀 화면에서 열 수 있습니다.</EmptyState>;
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
  const options: readonly StartOption[] = [
    { description: "Vite + React나 Next.js 템플릿을 고르면 바로 실행되는 프로젝트가 만들어집니다.", href: `/workspaces/${scope}/projects/new`, label: "템플릿으로 시작", primary: true },
    { description: "내 컴퓨터에 있는 프로젝트를 zip 파일로 올려 이어서 작업합니다.", href: `/workspaces/${scope}/projects/new?source=zip`, label: "zip 파일 가져오기" },
    { description: "다른 사람이 공개한 예제를 내 워크스페이스로 복제해 고쳐 봅니다.", href: "/examples", label: "공개 예제에서 복제" },
    { description: "프로젝트 만들기, 편집기·터미널·미리보기, 저장까지 한 번에 훑어봅니다.", href: "/help/getting-started", label: "시작하기 안내 읽기" }
  ];
  return (
    <div className="grid gap-5 px-6 py-10 max-[48rem]:px-4 max-[48rem]:py-6">
      <div className="grid justify-items-center gap-2 text-center">
        <p className="m-0 text-base font-semibold text-foreground">첫 프로젝트를 만들어 보세요</p>
        <p className="m-0 max-w-md text-sm text-muted-foreground">브라우저에서 바로 코드를 쓰고 실행합니다. 설치할 것은 없습니다.</p>
      </div>
      <ul aria-label="시작하는 방법" className="m-0 grid list-none grid-cols-2 gap-3 p-0 max-[60rem]:grid-cols-1">
        {options.map((option) => (
          <li key={option.label}>
            <Link className="grid h-full gap-1.5 rounded-lg border border-border bg-surface p-4 text-left no-underline transition-colors hover:border-strong-border hover:bg-hover" href={option.href}>
              <span className={option.primary ? "text-sm font-semibold text-primary" : "text-sm font-semibold text-foreground"}>{option.label}</span>
              <span className="text-sm text-muted-foreground">{option.description}</span>
            </Link>
          </li>
        ))}
      </ul>
      {workspace.ownerType === "organization" ? (
        <p className="m-0 text-center text-sm text-muted-foreground">
          함께 쓸 사람이 있나요? <Link className="font-medium text-primary" href={`/workspaces/${scope}/members/invite`}>멤버 초대</Link>
        </p>
      ) : null}
    </div>
  );
}
