"use client";

import type { Project } from "@nuriteo/api-client";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { useProjectHistoryPanel } from "@/projects/_hooks/use-project-history-panel.ts";
import type { HistoryReference, ProjectHistoryState, RestoredProjectHead } from "@/projects/_hooks/use-project-history-panel.ts";
import { VERSION_PAGE_SIZE, formatBytes, formatTimestamp, historyLoadedStatus } from "@/projects/_utils/project-history.ts";

export type { ProjectHistoryState, RestoredProjectHead };

interface Props {
  readonly hasLocalDraft: boolean;
  readonly onProjectCommit: (result: { readonly projectEtag: string; readonly projectVersion: number }) => void;
  readonly onReloadProject: () => void;
  readonly onResumeRestoredSave: (head: RestoredProjectHead) => void;
  readonly initialState?: ProjectHistoryState | undefined;
  readonly project: Project;
  readonly projectEtag?: string;
}

export function ProjectHistoryPanel({ hasLocalDraft, onProjectCommit, onReloadProject, onResumeRestoredSave, initialState, project, projectEtag }: Props) {
  const {
    closeRestore,
    confirmRestore,
    createVersion,
    cursor,
    error,
    isLoading,
    isLoadingMore,
    isMutating,
    loadMore,
    openRestore,
    pendingRestore,
    recovery,
    restoredHead,
    stale,
    status,
    versions
  } = useProjectHistoryPanel({ initialState, onProjectCommit, project, projectEtag });
  const archived = project.state === "archived";
  // The lists already show their counts, so only screen readers need the initial summary.
  const isInitialSummary = status === historyLoadedStatus(versions.length, recovery.length);

  const reloadAction = stale ? <Button onClick={onReloadProject}>최신 프로젝트 다시 불러오기</Button> : undefined;
  const resumeRestoredAction = restoredHead !== undefined && !archived && hasLocalDraft
    ? <Button onClick={() => onResumeRestoredSave(restoredHead)}>로컬 초안을 복구한 서버 저장본으로 교체</Button>
    : undefined;
  const draftNotice = hasLocalDraft ? "현재 로컬 초안은 열린 상태로 그대로 유지됩니다." : "Studio를 열면 복구한 파일로 작업을 이어갈 수 있습니다.";
  const createLabel = isMutating ? "처리 중…" : "버전 만들기";
  const loadMoreLabel = isLoadingMore ? "불러오는 중…" : `버전 ${VERSION_PAGE_SIZE}개 더 보기`;
  const moreVersions = cursor === null ? undefined : <Button className="w-full" disabled={isLoadingMore} onClick={() => void loadMore()}>{loadMoreLabel}</Button>;

  return (
    <>
      {archived ? <Badge className="justify-self-start" variant="status">보관됨 · 읽기 전용</Badge> : null}
      <p className={isInitialSummary ? "sr-only" : "m-0 rounded-lg bg-subtle px-4 py-3 text-sm text-foreground"} role="status">{status}</p>
      {error !== undefined && <Feedback action={reloadAction} tone="error">{error}</Feedback>}
      {restoredHead !== undefined && <Feedback action={resumeRestoredAction} tone="success">{draftNotice}</Feedback>}

      {!archived && (
        <Panel description="중요한 변경 전에 서버에 저장된 현재 상태를 이름 붙여 남겨 두세요." title="새 버전">
          <form aria-busy={isMutating} className="grid items-start gap-3 sm:[&>[data-slot=button]]:mt-[1.5625rem] sm:grid-cols-[minmax(0,1fr)_auto]" onSubmit={createVersion}>
            <TextField autoComplete="off" disabled={isMutating || projectEtag === undefined} label="버전 이름" maxLength={200} name="versionName" placeholder="출시 전 점검" required />
            <Button disabled={isMutating || projectEtag === undefined} type="submit">{createLabel}</Button>
          </form>
        </Panel>
      )}

      <div className="grid min-w-0 items-start gap-6 lg:grid-cols-2">
        <HistoryList
          archived={archived}
          emptyText="위에서 이름을 붙여 버전을 만들면 언제든 그 시점으로 돌아갈 수 있습니다."
          heading="버전"
          isLoading={isLoading}
          isMutating={isMutating}
          items={versions.map((version) => ({
            id: version.id,
            kind: "version" as const,
            label: version.name,
            createdAt: version.createdAt,
            detail: `파일 ${version.fileCount}개 · ${formatBytes(version.physicalBytes)}`
          }))}
          more={moreVersions}
          onRestore={openRestore}
        />
        <HistoryList
          archived={archived}
          emptyText="Studio에서 서버에 저장하면 자동으로 쌓입니다."
          heading="복구 지점"
          isLoading={isLoading}
          isMutating={isMutating}
          items={recovery.map((checkpoint) => ({
            id: checkpoint.id,
            kind: "recovery" as const,
            label: `복구 지점 ${checkpoint.position}`,
            createdAt: checkpoint.createdAt,
            detail: `파일 ${checkpoint.fileCount}개 · ${formatBytes(checkpoint.physicalBytes)}`
          }))}
          onRestore={openRestore}
        />
      </div>

      <ConfirmationDialog
        busy={isMutating}
        confirmLabel={isMutating ? "복구 중…" : "이 시점으로 복구"}
        description={pendingRestore === undefined ? "" : restoreConsequence(pendingRestore, hasLocalDraft)}
        open={pendingRestore !== undefined}
        title={pendingRestore === undefined ? "버전을 복구할까요?" : `“${pendingRestore.label}” 시점으로 복구할까요?`}
        tone="danger"
        onCancel={closeRestore}
        onConfirm={() => void confirmRestore()}
      />
    </>
  );
}

function restoreConsequence(reference: HistoryReference, hasLocalDraft: boolean): string {
  const draft = hasLocalDraft
    ? "직접 교체하기 전까지 열린 로컬 초안은 그대로 유지됩니다."
    : "이 브라우저에 저장하지 않은 로컬 초안이 있어도 덮어쓰지 않습니다.";
  return `서버에 저장된 프로젝트 파일이 ${formatTimestamp(reference.createdAt)} 상태로 바뀝니다. ${draft}`;
}

interface HistoryListItem extends HistoryReference { readonly detail: string }

function HistoryList({ archived, emptyText, heading, isLoading, isMutating, items, more, onRestore }: {
  readonly archived: boolean;
  readonly emptyText: string;
  readonly heading: string;
  readonly isLoading: boolean;
  readonly isMutating: boolean;
  readonly items: readonly HistoryListItem[];
  readonly more?: ReactNode;
  readonly onRestore: (item: HistoryReference, trigger: HTMLButtonElement) => void;
}) {
  return (
    <Panel actions={<Badge size="sm">{items.length}개</Badge>} flush footer={more} title={heading}>
      {isLoading ? <p className="m-0 px-5 py-4 text-sm text-muted-foreground">불러오는 중…</p> : null}
      {!isLoading && items.length === 0 ? <EmptyState title={`아직 ${heading}이 없습니다`}>{emptyText}</EmptyState> : null}
      {items.length > 0 && (
        <ol className="m-0 grid max-h-[32rem] list-none overflow-y-auto p-0">
          {items.map((item) => (
            <li className="flex min-h-16 items-center justify-between gap-4 px-5 py-3 max-[48rem]:px-4 [&+&]:border-t [&+&]:border-muted-border" key={item.id}>
              <div className="grid min-w-0 gap-0.5">
                <strong className="truncate text-sm font-semibold text-foreground" title={item.label}>{item.label}</strong>
                <p className="m-0 text-xs text-muted-foreground">{formatTimestamp(item.createdAt)} · {item.detail}</p>
              </div>
              {archived ? null : <Button disabled={isMutating} onClick={(event) => onRestore(item, event.currentTarget)}>복구</Button>}
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}
