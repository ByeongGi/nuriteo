"use client";

import type { Project } from "@nuriteo/api-client";
import type { FormEvent, ReactNode } from "react";

import { formatMessage } from "#src/i18n/format.ts";
import { useLocale, useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Locale } from "#src/i18n/locale.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";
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
import type {
  HistoryReference,
  ProjectHistoryState,
  RestoredProjectHead
} from "@/projects/_hooks/use-project-history-panel.ts";
import { changeSummary } from "@/projects/_utils/project-changes.ts";
import {
  VERSION_PAGE_SIZE,
  formatBytes,
  formatTimestamp,
  historyLoadedStatus,
  parseTreeReferenceValue,
  treeReferenceValue
} from "@/projects/_utils/project-history.ts";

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

export function ProjectHistoryPanel({
  hasLocalDraft,
  onProjectCommit,
  onReloadProject,
  onResumeRestoredSave,
  initialState,
  project,
  projectEtag
}: Props) {
  const t = useMessages();
  const locale = useLocale();
  const h = t.projectPanels.history;
  const c = useMessages().gitWorkflow.history;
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
    { label: c.current, value: treeReferenceValue({ kind: "current" }) },
    ...versions.map((version) => ({
      label: formatMessage(c.versionChoice, { name: version.name }),
      value: treeReferenceValue({ kind: "version", id: version.id })
    })),
    ...recovery.map((checkpoint) => ({
      label: formatMessage(c.recoveryChoice, {
        position: checkpoint.position,
        time: formatTimestamp(checkpoint.createdAt, locale)
      }),
      value: treeReferenceValue({ kind: "recovery", id: checkpoint.id })
    }))
  ];
  const labelFor = (value: string) => compareChoices.find((choice) => choice.value === value)?.label ?? value;
  const compareWithCurrent = (item: HistoryReference) => {
    const value = treeReferenceValue({ kind: item.kind, id: item.id });
    void history.compare(
      { reference: { kind: item.kind, id: item.id }, label: labelFor(value) },
      { reference: { kind: "current" }, label: c.current }
    );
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
  const compareLabel = history.comparing ? c.comparing : c.compare;
  const archived = project.state === "archived";
  // The lists already show their counts, so only screen readers need the initial summary.
  const isInitialSummary = status === historyLoadedStatus(versions.length, recovery.length, t);

  const reloadAction = stale ? <Button onClick={onReloadProject}>{h.reloadLatest}</Button> : undefined;
  const resumeRestoredAction =
    restoredHead !== undefined && !archived && hasLocalDraft ? (
      <Button onClick={() => onResumeRestoredSave(restoredHead)}>{h.resumeRestored}</Button>
    ) : undefined;
  const draftNotice = hasLocalDraft ? h.draftKept : h.openStudioToContinue;
  const createLabel = isMutating ? h.working : h.createVersion;
  const loadMoreLabel = isLoadingMore
    ? t.projectPanels.common.loading
    : formatMessage(h.loadMore, { count: VERSION_PAGE_SIZE });
  const moreVersions =
    cursor === null ? undefined : (
      <Button className="w-full" disabled={isLoadingMore} onClick={() => void loadMore()}>
        {loadMoreLabel}
      </Button>
    );

  return (
    <>
      {archived ? (
        <Badge className="justify-self-start" variant="status">
          {h.archived}
        </Badge>
      ) : null}
      <p
        className={isInitialSummary ? "sr-only" : "m-0 rounded-lg bg-subtle px-4 py-3 text-sm text-foreground"}
        role="status"
      >
        {status}
      </p>
      {error !== undefined && (
        <Feedback action={reloadAction} tone="error">
          {error}
        </Feedback>
      )}
      {restoredHead !== undefined && (
        <Feedback action={resumeRestoredAction} tone="success">
          {draftNotice}
        </Feedback>
      )}

      {!archived && (
        <Panel description={h.newVersionDescription} title={h.newVersionTitle}>
          <form
            aria-busy={isMutating}
            className="grid items-start gap-3 sm:[&>[data-slot=button]]:mt-[1.5625rem] sm:grid-cols-[minmax(0,1fr)_auto]"
            onSubmit={createVersion}
          >
            <TextField
              autoComplete="off"
              disabled={isMutating || projectEtag === undefined}
              label={h.versionName}
              maxLength={200}
              name="versionName"
              placeholder={h.versionNamePlaceholder}
              required
            />
            <Button disabled={isMutating || projectEtag === undefined} type="submit">
              {createLabel}
            </Button>
          </form>
        </Panel>
      )}

      <div className="grid min-w-0 items-start gap-6 lg:grid-cols-2">
        <HistoryList
          archived={archived}
          emptyText={h.versionsEmpty}
          emptyTitle={h.versionsEmptyTitle}
          heading={h.versionsHeading}
          isLoading={isLoading}
          isMutating={isMutating}
          items={versions.map((version) => ({
            id: version.id,
            kind: "version" as const,
            label: version.name,
            createdAt: version.createdAt,
            detail: formatMessage(h.fileSummary, { count: version.fileCount, size: formatBytes(version.physicalBytes) })
          }))}
          more={moreVersions}
          onCompare={compareWithCurrent}
          onRestore={openRestore}
        />
        <HistoryList
          archived={archived}
          emptyText={h.recoveryEmpty}
          emptyTitle={h.recoveryEmptyTitle}
          heading={h.recoveryHeading}
          isLoading={isLoading}
          isMutating={isMutating}
          items={recovery.map((checkpoint) => ({
            id: checkpoint.id,
            kind: "recovery" as const,
            label: formatMessage(h.recoveryLabel, { position: checkpoint.position }),
            createdAt: checkpoint.createdAt,
            detail: formatMessage(h.fileSummary, {
              count: checkpoint.fileCount,
              size: formatBytes(checkpoint.physicalBytes)
            })
          }))}
          onCompare={compareWithCurrent}
          onRestore={openRestore}
        />
      </div>

      <Panel description={c.panelDescription} title={c.panelTitle}>
        {compareChoices.length < 2 ? (
          <p className="m-0 text-sm text-muted-foreground">{c.needsHistory}</p>
        ) : (
          <form
            aria-busy={history.comparing}
            className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
            key={compareChoices.map((choice) => choice.value).join()}
            onSubmit={submitCompare}
          >
            <SelectField
              defaultValue={compareChoices[1]?.value ?? ""}
              disabled={history.comparing}
              label={c.from}
              name="compareFrom"
              options={compareChoices}
              required
            />
            <SelectField
              defaultValue={compareChoices[0]?.value ?? ""}
              disabled={history.comparing}
              label={c.to}
              name="compareTo"
              options={compareChoices}
              required
            />
            <Button disabled={history.comparing} type="submit">
              {compareLabel}
            </Button>
          </form>
        )}
        {history.error === undefined ? null : <Feedback tone="error">{history.error}</Feedback>}
        {history.comparison === undefined ? null : (
          <>
            <p className="m-0 text-sm text-foreground" role="status">
              {history.comparison.fromLabel} → {history.comparison.toLabel} ·{" "}
              {changeSummary(history.comparison.files, t)}
            </p>
            <ProjectChangesView
              emptyText={c.same}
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
        confirmLabel={isMutating ? h.restoring : h.restoreHere}
        description={pendingRestore === undefined ? "" : restoreConsequence(pendingRestore, hasLocalDraft, t, locale)}
        open={pendingRestore !== undefined}
        title={
          pendingRestore === undefined
            ? h.restoreTitle
            : formatMessage(h.restoreNamedTitle, { label: pendingRestore.label })
        }
        tone="danger"
        onCancel={closeRestore}
        onConfirm={() => void confirmRestore()}
      />
    </>
  );
}

function restoreConsequence(reference: HistoryReference, hasLocalDraft: boolean, t: Messages, locale: Locale): string {
  const h = t.projectPanels.history;
  const draft = hasLocalDraft ? h.restoreKeepsOpenDraft : h.restoreKeepsUnsavedDraft;
  return formatMessage(h.restoreConsequence, { draft, time: formatTimestamp(reference.createdAt, locale) });
}

interface HistoryListItem extends HistoryReference {
  readonly detail: string;
}

function HistoryList({
  archived,
  emptyText,
  emptyTitle,
  heading,
  isLoading,
  isMutating,
  items,
  more,
  onCompare,
  onRestore
}: {
  readonly archived: boolean;
  readonly emptyText: string;
  readonly emptyTitle: string;
  readonly heading: string;
  readonly isLoading: boolean;
  readonly isMutating: boolean;
  readonly items: readonly HistoryListItem[];
  readonly more?: ReactNode;
  readonly onCompare: (item: HistoryReference) => void;
  readonly onRestore: (item: HistoryReference, trigger: HTMLButtonElement) => void;
}) {
  const t = useMessages();
  const locale = useLocale();
  const h = t.projectPanels.history;
  return (
    <Panel
      actions={<Badge size="sm">{formatMessage(h.itemCount, { count: items.length })}</Badge>}
      flush
      footer={more}
      title={heading}
    >
      {isLoading ? (
        <p className="m-0 px-5 py-4 text-sm text-muted-foreground">{t.projectPanels.common.loading}</p>
      ) : null}
      {!isLoading && items.length === 0 ? <EmptyState title={emptyTitle}>{emptyText}</EmptyState> : null}
      {items.length > 0 && (
        <ol className="m-0 grid max-h-[32rem] list-none overflow-y-auto p-0">
          {items.map((item) => (
            <li
              className="flex min-h-16 items-center justify-between gap-4 px-5 py-3 max-[48rem]:px-4 [&+&]:border-t [&+&]:border-muted-border"
              key={item.id}
            >
              <div className="grid min-w-0 gap-0.5">
                <strong className="truncate text-sm font-semibold text-foreground" title={item.label}>
                  {item.label}
                </strong>
                <p className="m-0 text-xs text-muted-foreground">
                  {formatTimestamp(item.createdAt, locale)} · {item.detail}
                </p>
              </div>
              <span className="flex shrink-0 gap-2">
                <Button
                  aria-label={formatMessage(h.compareLabel, { label: item.label })}
                  variant="ghost"
                  onClick={() => onCompare(item)}
                >
                  {h.compare}
                </Button>
                {archived ? null : (
                  <Button disabled={isMutating} onClick={(event) => onRestore(item, event.currentTarget)}>
                    {h.restore}
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}
