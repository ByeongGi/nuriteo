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
import { workspaceOwnerLabel } from "@/lib/workspace-selection.ts";

export function WorkspaceScreen({ invitationStatus, workspaces }: Readonly<{
  invitationStatus?: string | undefined;
  workspaces: readonly Workspace[];
}>) {
  return (
    <Page>
      <PageHeader
        actions={<Link className={buttonVariants({ variant: "primary" })} href="/workspaces/new/organization">공유 워크스페이스 만들기</Link>}
        description="일할 공간을 선택하면 프로젝트 목록이 열립니다."
        title="워크스페이스"
      />
      {invitationStatus === undefined ? null : <Feedback tone="success">{invitationStatus}</Feedback>}
      <WorkspaceCatalog workspaces={workspaces} />
    </Page>
  );
}

export function EmptyWorkspaceScreen() {
  return (
    <Page>
      <PageHeader title="첫 워크스페이스를 준비하세요" />
      <Panel>
        <EmptyState
          action={(
            <>
              <Link className={buttonVariants({ variant: "primary" })} href="/workspaces/new/organization">공유 워크스페이스 만들기</Link>
              <Link className={buttonVariants({ variant: "ghost" })} href="/workspaces">접근 권한 다시 확인</Link>
            </>
          )}
          title="참여 중인 워크스페이스가 없습니다"
        >
          함께 쓸 공간을 새로 만들거나, 초대를 받았다면 접근 권한을 다시 확인하세요.
        </EmptyState>
      </Panel>
    </Page>
  );
}

function WorkspaceCatalog({ workspaces }: Readonly<{ workspaces: readonly Workspace[] }>) {
  const { catalog, filter, isFiltering, query, setFilter, setQuery, showFilters } = useWorkspaceCatalog(workspaces);

  return (
    <>
      {showFilters ? (
        <section aria-label="워크스페이스 검색 및 필터" className="flex items-center gap-3 max-[48rem]:flex-col max-[48rem]:items-stretch">
          <SearchField className="flex-1" label="워크스페이스 검색" placeholder="이름으로 검색" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
          <SegmentedControl
            aria-label="워크스페이스 유형"
            options={[
              { value: "all", label: `전체 ${workspaces.length}` },
              { value: "user", label: `개인 ${catalog.personalCount}` },
              { value: "organization", label: `조직 ${catalog.organizationCount}` }
            ]}
            value={filter}
            onValueChange={setFilter}
          />
        </section>
      ) : null}
      {catalog.filteredWorkspaces.length === 0 ? (
        <Panel><EmptyState title="일치하는 워크스페이스가 없습니다">검색어를 지우거나 다른 유형을 선택하세요.</EmptyState></Panel>
      ) : (
        <Panel flush title={`내 워크스페이스 ${catalog.filteredWorkspaces.length}개`}>
          <RowList busy={isFiltering} label="워크스페이스">
            {catalog.filteredWorkspaces.map((workspace) => <WorkspaceRow key={workspace.storageScopeId} workspace={workspace} />)}
          </RowList>
        </Panel>
      )}
    </>
  );
}

function WorkspaceRow({ workspace }: Readonly<{ workspace: Workspace }>) {
  const usage = workspace.ownerType === "user" ? "나만 사용" : "멤버와 공유";
  return (
    <Row
      link={{
        href: `/workspaces/${encodeURIComponent(workspace.storageScopeId)}`,
        label: `${workspace.displayLabel} 워크스페이스 열기`
      }}
      mark={Array.from(workspace.displayLabel.trim())[0]?.toUpperCase()}
      meta={`${workspaceOwnerLabel(workspace)} 워크스페이스 · ${usage}`}
      name={workspace.displayLabel}
    />
  );
}
