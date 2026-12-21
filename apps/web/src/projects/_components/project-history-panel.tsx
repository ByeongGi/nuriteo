"use client";

import type { Project } from "@nuriteo/api-client";
import type { FormEvent, ReactNode } from "react";

import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectChangesView } from "@/projects/_components/project-changes-view.tsx";
import { useProjectHistoryCompare } from "@/projects/_hooks/use-project-history-compare.ts";
import { useProjectHistoryPanel } from "@/projects/_hooks/use-project-history-panel.ts";
import type { HistoryReference, ProjectHistoryState, RestoredProjectHead } from "@/projects/_hooks/use-project-history-panel.ts";
import { changeSummary } from "@/projects/_utils/project-changes.ts";
import { CURRENT_TREE_LABEL, VERSION_PAGE_SIZE, formatBytes, formatTimestamp, historyLoadedStatus, parseTreeReferenceValue, treeReferenceValue } from "@/projects/_utils/project-history.ts";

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
  const history = useProjectHistoryCompare(project.id);
  const compareChoices = [
    { label: CURRENT_TREE_LABEL, value: treeReferenceValue({ kind: "current" }) },
    ...versions.map((version) => ({ label: `버전 · ${version.name}`, value: treeReferenceValue({ kind: "version", id: version.id }) })),
    ...recovery.map((checkpoint) => ({ label: `복구 지점 ${checkpoint.position} · ${formatTimestamp(checkpoint.createdAt)}`, value: treeReferenceValue({ kind: "recovery", id: checkpoint.id }) }))
  ];
  const labelFor = (value: string) => compareChoices.find((choice) => choice.value === value)?.label ?? value;
  const compareWithCurrent = (item: HistoryReference) => {
    const value = treeReferenceValue({ kind: item.kind, id: item.id });
    void history.compare({ reference: { kind: item.kind, id: item.id }, label: labelFor(value) }, { reference: { kind: "current" }, label: CURRENT_TREE_LABEL });
  };
  const submitCompare = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    const fromValue = String(input.get("compareFrom") ?? "");
    const toValue = String(input.get("compareTo") ?? "");
    const from = parseTreeReferenceValue(fromValue);
    const to = parseTreeReferenceValue(toValue);
    if (from === undefined || to === undefined) return;
    void history.compare({ reference: from, label: labelFor(fromValue) }, { reference: to, label: labelFor(toValue) });
  };
  const compareLabel = history.comparing ? "비교하는 중…" : "비교";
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
          onCompare={compareWithCurrent}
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
          onCompare={compareWithCurrent}
          onRestore={openRestore}
        />
      </div>

      <Panel description="두 시점의 파일을 줄 단위로 비교합니다. 목록의 “비교” 버튼은 그 시점과 현재 서버 저장본을 비교합니다." title="버전 비교">
        {compareChoices.length < 2 ? (
          <p className="m-0 text-sm text-muted-foreground">비교하려면 버전이나 복구 지점이 하나 이상 있어야 합니다.</p>
        ) : (
          <form aria-busy={history.comparing} className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]" key={compareChoices.map((choice) => choice.value).join()} onSubmit={submitCompare}>
            <SelectField defaultValue={compareChoices[1]?.value ?? ""} disabled={history.comparing} label="기준" name="compareFrom" options={compareChoices} required />
            <SelectField defaultValue={compareChoices[0]?.value ?? ""} disabled={history.comparing} label="비교 대상" name="compareTo" options={compareChoices} required />
            <Button disabled={history.comparing} type="submit">{compareLabel}</Button>
          </form>
        )}
        {history.error === undefined ? null : <Feedback tone="error">{history.error}</Feedback>}
        {history.comparison === undefined ? null : (
          <>
            <p className="m-0 text-sm text-foreground" role="status">{history.comparison.fromLabel} → {history.comparison.toLabel} · {changeSummary(history.comparison.files)}</p>
            <ProjectChangesView
              emptyText="두 시점의 파일이 같습니다."
              files={history.comparison.files}
              key={`${history.comparison.fromLabel}:${history.comparison.toLabel}`}
              loadFile={history.loadFile}
              sideLabels={[history.comparison.fromLabel, history.comparison.toLabel]}
            />
          </>
        )}
      </Panel>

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

function HistoryList({ archived, emptyText, heading, isLoading, isMutating, items, more, onCompare, onRestore }: {
  readonly archived: boolean;
  readonly emptyText: string;
  readonly heading: string;
  readonly isLoading: boolean;
  readonly isMutating: boolean;
  readonly items: readonly HistoryListItem[];
  readonly more?: ReactNode;
  readonly onCompare: (item: HistoryReference) => void;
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
              <span className="flex shrink-0 gap-2">
                <Button aria-label={`${item.label}과 현재 서버 저장본 비교`} variant="ghost" onClick={() => onCompare(item)}>비교</Button>
                {archived ? null : <Button disabled={isMutating} onClick={(event) => onRestore(item, event.currentTarget)}>복구</Button>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}
