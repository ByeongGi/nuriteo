"use client";

import { useState } from "react";

import { getProject } from "@/services/projects/api.ts";
import { Button } from "#src/components/ui/button.tsx";
import { createBrowserApiClient } from "#src/lib/api/browser-client.ts";
import { readCsrfCredential } from "#src/lib/api/browser-security.ts";
import { createRetryableLazyFeature } from "#src/lib/retryable-lazy-feature.ts";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { StudioIconButton } from "@/projects/studio/_components/studio-icon-button.tsx";
import { noticeTones } from "@/projects/studio/_components/studio-ide-styles.ts";
import {
  recoveryActionLabel,
  runtimeDiagnosticCopy,
  serverSaveFailureMessage,
  serverSavePhaseLabel
} from "@/projects/studio/_utils/studio-shell-labels.ts";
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
  // Runs during the shell's render, like the hooks beside it, so it can read the dictionary.
  const t = useMessages();
  const s = t.studioSession.save;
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
        setEditorStatus(s.cacheCleared);
      } else if (kind === "resolve-writer-conflict") {
        setEditorStatus(s.editingTaken);
      }
      if (
        next.previewUrl &&
        previewConfiguration.status === "enabled" &&
        (kind === "retry" || kind === "reset-runtime" || kind === "restart-dev-server")
      ) {
        await session.swapPreviewBridge(adapter, next.previewUrl);
      }
    } catch (error) {
      if (!unmountedRef.current && adapterRef.current === adapter) {
        const cause = error instanceof Error ? error.message.trim() : "";
        if (cause === "Preview controller operation cancelled") setError(undefined);
        else setError(cause || s.recoveryFailed);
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
    setServerSaveStatus(s.preparing);
    try {
      await session.saveFormatterRef.current?.().catch(() => undefined);
      const hadPendingDraft = editorDraftsRef.current.pending.size > 0;
      session.flushPendingDrafts(adapter);
      if (hadPendingDraft) setEditorStatus(s.appliedForSave);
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
          const percentage =
            progress.totalBytes && progress.uploadedBytes > 0
              ? ` ${Math.floor((progress.uploadedBytes * 100) / progress.totalBytes)}%`
              : "";
          setServerSaveStatus(
            formatMessage(s.progress, { percentage, phase: serverSavePhaseLabel(progress.phase, t) })
          );
        }
      });
      onProjectCommit?.({ projectEtag: result.projectEtag, projectVersion: result.projectVersion });
      setServerSaveStatus(
        result.snapshotCurrent
          ? formatMessage(s.doneInSync, { version: result.projectVersion })
          : formatMessage(s.doneNewer, { version: result.projectVersion })
      );
      setHasUnpublishedChanges(!result.snapshotCurrent);
    } catch (cause) {
      if (!controller.signal.aborted) {
        const stale = cause instanceof Error && "status" in cause && (cause as { status?: unknown }).status === 412;
        setServerSaveFailure(stale ? "stale" : "retry");
        setError(serverSaveFailureMessage(stale ? "stale" : "retry", t));
        setServerSaveStatus(s.failed);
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
  const t = useMessages();
  const s = t.studioSession.save;
  const saveFailureMessage = serverSaveFailure ? serverSaveFailureMessage(serverSaveFailure, t) : undefined;
  const isShownElsewhere =
    error === saveFailureMessage || recoveryDiagnostics.some((diagnostic) => diagnostic.message === error);
  const errorDiagnostic = runtime.diagnostics.find((diagnostic) => diagnostic.message === error);
  const errorMessage = errorDiagnostic ? runtimeDiagnosticCopy(errorDiagnostic, t).message : error;
  return (
    <>
      {serverSaveFailure !== undefined && (
        <div className={css.notice({ className: noticeTones.danger })}>
          <StudioIcon name="error" />
          <p role="alert">{saveFailureMessage}</p>
          {serverSaveFailure === "retry" ? (
            <Button
              type="button"
              size="sm"
              disabled={isServerSaving || !canWriteLocalDraft}
              onClick={() => void saveToServer()}
            >
              {s.retry}
            </Button>
          ) : (
            <SaveConflictActions session={session} />
          )}
        </div>
      )}
      {error && !isShownElsewhere ? (
        <div className={css.notice({ className: noticeTones.danger })}>
          <StudioIcon name="error" />
          <p role="alert">{errorMessage}</p>
          <StudioIconButton icon="close" label={s.dismiss} onClick={() => setError(undefined)} />
        </div>
      ) : null}
    </>
  );
}

function SaveConflictActions({ session }: { readonly session: StudioShellSession }) {
  const { canWriteLocalDraft, isServerSaving, onProjectReload, saveToServer, setError } = session;
  const s = useMessages().studioSession.save;
  const [choice, setChoice] = useState<"discard" | "replace">();
  const [isReopening, setIsReopening] = useState(false);

  async function reopenServerProject() {
    setIsReopening(true);
    try {
      await onProjectReload?.();
    } catch {
      setError(s.reloadFailed);
    } finally {
      setIsReopening(false);
      setChoice(undefined);
    }
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        disabled={isServerSaving || isReopening || !canWriteLocalDraft}
        onClick={() => setChoice("replace")}
      >
        {s.keepMine}
      </Button>
      <Button type="button" size="sm" disabled={isServerSaving || isReopening} onClick={() => setChoice("discard")}>
        {s.openLatest}
      </Button>
      <ConfirmationDialog
        confirmLabel={s.replaceConfirm}
        description={s.replaceDescription}
        open={choice === "replace"}
        title={s.replaceTitle}
        tone="primary"
        onCancel={() => setChoice(undefined)}
        onConfirm={() => {
          setChoice(undefined);
          void saveToServer({ replaceServerContent: true });
        }}
      />
      <ConfirmationDialog
        busy={isReopening}
        confirmLabel={s.discardConfirm}
        description={s.discardDescription}
        open={choice === "discard"}
        title={s.discardTitle}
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
  const t = useMessages();
  const s = t.studioSession.save;
  return (
    <>
      {recoveryDiagnostics.length > 0 && (
        <section className={css.recovery()} aria-label={s.recoveryRegion}>
          {recoveryDiagnostics.map((diagnostic) => {
            const copy = runtimeDiagnosticCopy(diagnostic, t);
            return (
              <div className={css.recoveryItem()} key={diagnostic.code}>
                <StudioIcon className="size-4 shrink-0 text-warning" name="warning" />
                <p role="alert">
                  {copy.message}{" "}
                  <span className="break-words font-mono text-xs text-muted-foreground">{copy.detail}</span>
                </p>
                {diagnostic.actions.map((action) => (
                  <Button
                    type="button"
                    size="sm"
                    key={action.kind}
                    disabled={recoveringAction !== undefined}
                    onClick={() => void executeRecovery(action.kind)}
                  >
                    {recoveringAction === action.kind ? s.recovering : recoveryActionLabel(action.kind, t)}
                  </Button>
                ))}
              </div>
            );
          })}
        </section>
      )}
      <ConfirmationDialog
        confirmLabel={s.takeoverConfirm}
        description={s.takeoverDescription}
        open={confirmingWriterTakeover}
        title={s.takeoverTitle}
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
