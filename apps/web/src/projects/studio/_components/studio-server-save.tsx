"use client";

import { useState } from "react";

import { getProject } from "@/services/projects/api.ts";
import { Button } from "#src/components/ui/button.tsx";
import { createBrowserApiClient } from "#src/lib/api/browser-client.ts";
import { readCsrfCredential } from "#src/lib/api/browser-security.ts";
import { createRetryableLazyFeature } from "#src/lib/retryable-lazy-feature.ts";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { StudioIconButton } from "@/projects/studio/_components/studio-icon-button.tsx";
import { noticeTones } from "@/projects/studio/_components/studio-ide-styles.ts";
import { recoveryActionLabel, runtimeDiagnosticCopy, serverSaveFailureMessage, serverSavePhaseLabel } from "@/projects/studio/_utils/studio-shell-labels.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import type { RuntimeRecoveryActionKind } from "#src/runtime/runtime-adapter.ts";

type SaveFeature = typeof import("#src/save/project-save.ts");
const saveFeature = createRetryableLazyFeature<SaveFeature>(() => import("#src/save/project-save.ts"));

export function bindStudioServerSave(session: StudioShellSession): void {
  const {
    adapterRef,
    confirmingWriterTakeover,
    editorDraftsRef,
    isServerSaving,
    onProjectCommit,
    previewConfiguration,
    project,
    projectEtag,
    recoveringAction,
    runtime,
    saveAbortRef,
    setConfirmingWriterTakeover,
    setEditorStatus,
    setError,
    setHasUnpublishedChanges,
    setIsServerSaving,
    setRecoveringAction,
    setRuntime,
    setServerSaveFailure,
    setServerSaveStatus,
    unmountedRef
  } = session;
  async function executeRecovery(kind: RuntimeRecoveryActionKind) {
    if (kind === "resolve-writer-conflict" && !confirmingWriterTakeover) {
      setConfirmingWriterTakeover(true);
      return;
    }
    const adapter = adapterRef.current;
    if (!adapter || recoveringAction) return;
    setError(undefined);
    setRecoveringAction(kind);
    try {
      const next = await adapter.recovery.run(kind);
      setRuntime(next);
      setConfirmingWriterTakeover(false);
      if (kind === "clear-cache") {
        setEditorStatus("패키지 캐시 삭제됨 · 로컬 초안 보존됨");
      } else if (kind === "resolve-writer-conflict") {
        setEditorStatus("편집 권한 획득 · 로컬 초안 보존됨");
      }
      if (
        next.previewUrl
        && previewConfiguration.status === "enabled"
        && (kind === "retry" || kind === "reset-runtime" || kind === "restart-dev-server")
      ) {
        await session.swapPreviewBridge(adapter, next.previewUrl);
      }
    } catch (error) {
      if (!unmountedRef.current && adapterRef.current === adapter) {
        const cause = error instanceof Error ? error.message.trim() : "";
        if (cause === "Preview controller operation cancelled") setError(undefined);
        else setError(cause || "복구를 완료하지 못했습니다. 로컬 초안은 유지되므로 작업을 확인한 뒤 다시 시도하세요.");
      }
    } finally {
      if (!unmountedRef.current) setRecoveringAction(undefined);
    }
  }

  async function saveToServer({ replaceServerContent = false }: { readonly replaceServerContent?: boolean } = {}) {
    const adapter = adapterRef.current;
    if (!adapter || !projectEtag || isServerSaving || runtime.localDraftAccess !== "writer") return;
    const controller = new AbortController();
    saveAbortRef.current?.abort();
    saveAbortRef.current = controller;
    setError(undefined);
    setServerSaveFailure(undefined);
    setIsServerSaving(true);
    setServerSaveStatus("서버 저장을 준비하는 중…");
    try {
      await session.saveFormatterRef.current?.().catch(() => undefined);
      const hadPendingDraft = editorDraftsRef.current.pending.size > 0;
      session.flushPendingDrafts(adapter);
      if (hadPendingDraft) setEditorStatus("서버 저장을 위해 로컬 초안에 적용됨");
      const { saveCurrentProject } = await saveFeature.load();
      const client = createBrowserApiClient();
      const owner = { ownerType: project.ownerType, ownerId: project.ownerId };
      const baseEtag = replaceServerContent
        ? (await getProject(client, { owner, projectId: project.id }, { signal: controller.signal })).etag
        : projectEtag;
      const result = await saveCurrentProject({
        client,
        csrfToken: readCsrfCredential(),
        owner,
        projectId: project.id,
        storageScopeId: project.storageScopeId,
        projectEtag: baseEtag,
        snapshotCurrentTree: () => adapter.workspace.snapshotBundleFiles(),
        currentRevision: () => adapter.workspace.currentRevision(),
        signal: controller.signal,
        onProgress(progress) {
          if (controller.signal.aborted) return;
          const percentage = progress.totalBytes && progress.uploadedBytes > 0
            ? ` ${Math.floor(progress.uploadedBytes * 100 / progress.totalBytes)}%`
            : "";
          setServerSaveStatus(`${serverSavePhaseLabel(progress.phase)}${percentage} · 로컬 초안 보존됨`);
        }
      });
      onProjectCommit?.({ projectEtag: result.projectEtag, projectVersion: result.projectVersion });
      setServerSaveStatus(result.snapshotCurrent
        ? `서버 저장 v${result.projectVersion} 완료 · 로컬 초안과 일치`
        : `서버 저장 v${result.projectVersion} 완료 · 더 최신 로컬 변경 남음`);
      setHasUnpublishedChanges(!result.snapshotCurrent);
    } catch (cause) {
      if (!controller.signal.aborted) {
        const stale = cause instanceof Error && "status" in cause && (cause as { status?: unknown }).status === 412;
        setServerSaveFailure(stale ? "stale" : "retry");
        setError(serverSaveFailureMessage(stale ? "stale" : "retry"));
        setServerSaveStatus("서버 저장 실패 · 로컬 초안 보존됨");
      }
    } finally {
      if (saveAbortRef.current === controller) saveAbortRef.current = null;
      if (!unmountedRef.current) setIsServerSaving(false);
    }
  }
  session.executeRecovery = executeRecovery;
  session.saveToServer = saveToServer;
}

export function StudioNotices({ session }: { readonly session: StudioShellSession }) {
  const {
    canWriteLocalDraft,
    css,
    error,
    isServerSaving,
    recoveryDiagnostics,
    runtime,
    saveToServer,
    serverSaveFailure,
    setError
  } = session;
  const saveFailureMessage = serverSaveFailure ? serverSaveFailureMessage(serverSaveFailure) : undefined;
  const isShownElsewhere = error === saveFailureMessage || recoveryDiagnostics.some((diagnostic) => diagnostic.message === error);
  const errorDiagnostic = runtime.diagnostics.find((diagnostic) => diagnostic.message === error);
  const errorMessage = errorDiagnostic ? runtimeDiagnosticCopy(errorDiagnostic).message : error;
  return (
    <>
      {serverSaveFailure !== undefined && (
        <div className={css.notice({ className: noticeTones.danger })}>
          <StudioIcon name="error" />
          <p role="alert">{saveFailureMessage}</p>
          {serverSaveFailure === "retry"
            ? <Button type="button" size="sm" disabled={isServerSaving || !canWriteLocalDraft} onClick={() => void saveToServer()}>서버 저장 다시 시도</Button>
            : <SaveConflictActions session={session} />}
        </div>
      )}
      {error && !isShownElsewhere ? (
        <div className={css.notice({ className: noticeTones.danger })}>
          <StudioIcon name="error" />
          <p role="alert">{errorMessage}</p>
          <StudioIconButton icon="close" label="알림 닫기" onClick={() => setError(undefined)} />
        </div>
      ) : null}
    </>
  );
}

function SaveConflictActions({ session }: { readonly session: StudioShellSession }) {
  const { canWriteLocalDraft, isServerSaving, onProjectReload, saveToServer, setError } = session;
  const [choice, setChoice] = useState<"discard" | "replace">();
  const [isReopening, setIsReopening] = useState(false);

  async function reopenServerProject() {
    setIsReopening(true);
    try {
      await onProjectReload?.();
    } catch {
      setError("서버 최신본을 불러오지 못했습니다. 편집 중인 내용은 그대로 있습니다. 잠시 후 다시 시도하세요.");
    } finally {
      setIsReopening(false);
      setChoice(undefined);
    }
  }

  return (
    <>
      <Button type="button" size="sm" disabled={isServerSaving || isReopening || !canWriteLocalDraft} onClick={() => setChoice("replace")}>내 내용으로 저장</Button>
      <Button type="button" size="sm" disabled={isServerSaving || isReopening} onClick={() => setChoice("discard")}>서버 최신본 열기</Button>
      <ConfirmationDialog
        confirmLabel="서버 내용을 바꿔 저장"
        description="지금 편집 중인 내용이 서버 저장본이 됩니다. 다른 곳에서 저장한 파일 내용은 ‘버전과 복구’의 복구 지점에서 되돌릴 수 있습니다."
        open={choice === "replace"}
        title="내 내용으로 서버에 저장할까요?"
        tone="primary"
        onCancel={() => setChoice(undefined)}
        onConfirm={() => {
          setChoice(undefined);
          void saveToServer({ replaceServerContent: true });
        }}
      />
      <ConfirmationDialog
        busy={isReopening}
        confirmLabel="초안을 버리고 최신본 열기"
        description="이 탭에서 서버에 저장하지 않은 변경이 모두 사라지고 되돌릴 수 없습니다."
        open={choice === "discard"}
        title="내 초안을 버리고 서버 최신본을 열까요?"
        onCancel={() => setChoice(undefined)}
        onConfirm={() => void reopenServerProject()}
      />
    </>
  );
}

export function StudioWorkspaceRecovery({ session }: { readonly session: StudioShellSession }) {
  const {
    confirmingWriterTakeover,
    css,
    executeRecovery,
    recoveringAction,
    recoveryDiagnostics,
    setConfirmingWriterTakeover
  } = session;
  return (
    <>
      {recoveryDiagnostics.length > 0 && (
        <section className={css.recovery()} aria-label="워크스페이스 복구">
          {recoveryDiagnostics.map((diagnostic) => {
            const copy = runtimeDiagnosticCopy(diagnostic);
            return (
              <div className={css.recoveryItem()} key={diagnostic.code}>
                <StudioIcon className="size-4 shrink-0 text-warning" name="warning" />
                <p role="alert">{copy.message} <span className="break-words font-mono text-xs text-muted-foreground">{copy.detail}</span></p>
                {diagnostic.actions.map((action) => (
                  <Button
                    type="button"
                    size="sm"
                    key={action.kind}
                    disabled={recoveringAction !== undefined}
                    onClick={() => void executeRecovery(action.kind)}
                  >
                    {recoveringAction === action.kind ? "복구 중…" : recoveryActionLabel(action.kind)}
                  </Button>
                ))}
              </div>
            );
          })}
        </section>
      )}
      <ConfirmationDialog
        confirmLabel="이 탭에서 편집 시작"
        description="다른 탭은 읽기 전용으로 바뀝니다. 그 탭에서 편집하던 내용은 이 탭으로 옮겨지지 않으므로, 필요하면 먼저 그 탭에서 서버에 저장하세요."
        open={confirmingWriterTakeover}
        title="다른 탭의 편집 권한을 가져올까요?"
        tone="primary"
        onCancel={() => setConfirmingWriterTakeover(false)}
        onConfirm={() => {
          setConfirmingWriterTakeover(false);
          void executeRecovery("resolve-writer-conflict");
        }}
      />
    </>
  );
}
