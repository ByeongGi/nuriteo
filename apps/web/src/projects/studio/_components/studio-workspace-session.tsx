"use client";

import { useContext } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { createRetryableLazyFeature } from "#src/lib/retryable-lazy-feature.ts";
import { StudioBootPanel } from "@/projects/studio/_components/studio-boot-panel.tsx";
import { StudioNavigationContext } from "@/projects/studio/_components/studio-navigation.ts";
import { createEditorDraftState, createEditorTabs } from "@/projects/studio/_utils/editor-tabs.ts";
import { initialStudioFiles } from "@/projects/studio/_utils/explorer-files.ts";
import { openStudioFiles } from "@/projects/studio/_hooks/studio-embed-host.ts";
import { environmentRecord, loadStudioEnvironment } from "@/projects/studio/_utils/studio-environment.ts";
import {
  projectContentErrorCode,
  projectTemplateLabel,
  resumeErrorMessage,
  runtimeErrorCode
} from "@/projects/studio/_utils/studio-shell-labels.ts";
import {
  EMPTY_RUNTIME_STATE,
  FILE_LIST_BATCH_SIZE,
  INITIAL_SERVER_SAVE_STATUS,
  RUNTIME_BOOT_TIMEOUT_MS,
  RUNTIME_MEMORY_LIMIT_BYTES,
  RUNTIME_RELAY_TIMEOUT_MS,
  type StudioShellSession
} from "@/projects/studio/_utils/studio-shell-session.ts";
import { resolveRuntimeAssetRevision } from "#src/runtime/runtime-assets.ts";
import type { RuntimeWorkspaceState } from "#src/runtime/runtime-adapter.ts";
import { awaitWorkspaceStart } from "#src/runtime/workspace-start.ts";

type RuntimeFeature = typeof import("#src/runtime/runtime-adapter.ts");
const runtimeFeature = createRetryableLazyFeature<RuntimeFeature>(() => import("#src/runtime/runtime-adapter.ts"));
type ResumeFeature = typeof import("#src/resume/project-content.ts");
const resumeFeature = createRetryableLazyFeature<ResumeFeature>(() => import("#src/resume/project-content.ts"));

export function bindStudioWorkspace(session: StudioShellSession): void {
  const {
    adapterRef,
    assetRevision,
    editorDraftsRef,
    manifestAbortRef,
    previewBridgeOperationRef,
    previewBridgeRef,
    previewConfiguration,
    processEnvironmentRef,
    project,
    resumeProjectContentLoader,
    runtimeFeatureLoader,
    saveAbortRef,
    setBottomPanel,
    setConfirmingWorkspaceStop,
    setEditorDiagnostics,
    setEditorDrafts,
    setEditorPositionRequest,
    setEditorStatus,
    setEditorTabs,
    setError,
    setFileListLimit,
    setFileOperation,
    setFileOperationValue,
    setFileQuery,
    setHasUnpublishedChanges,
    setIsEditorSplit,
    setIsFocusMode,
    setIsPreviewOpen,
    setIsSidebarOpen,
    setIsStarting,
    setIsTerminalOpen,
    setIsolatedPreviewUrl,
    setMatchFileCase,
    setPreviewConsole,
    setReplaceQuery,
    setResumeStatus,
    setRuntime,
    setSelectedPath,
    setServerSaveFailure,
    setServerSaveStatus,
    setSidebarPanel,
    setSplitPath,
    setUseFileRegularExpression,
    setWorkspace,
    terminal,
    unmountedRef,
    unsubscribeRef,
    workspaceScope,
    workspaceStartOperationRef
  } = session;
  // Runs during the shell's render, like the hooks beside it, so it can read the dictionary.
  const t = useMessages();
  const w = t.studioSession.workspace;
  async function startWorkspace() {
    if (adapterRef.current !== undefined) {
      setError(w.notReleased);
      return;
    }
    const operation = workspaceStartOperationRef.current + 1;
    workspaceStartOperationRef.current = operation;
    setError(undefined);
    setServerSaveFailure(undefined);
    setServerSaveStatus(INITIAL_SERVER_SAVE_STATUS);
    setIsStarting(true);
    setResumeStatus(w.checking);
    try {
      manifestAbortRef.current?.abort();
      const manifestAbort = new AbortController();
      manifestAbortRef.current = manifestAbort;
      const runtimePromise = runtimeFeatureLoader?.() ?? runtimeFeature.load();
      const revisionPromise = resolveRuntimeAssetRevision(assetRevision, manifestAbort.signal);
      const savedContentPromise = (resumeProjectContentLoader?.() ?? resumeFeature.load())
        .then(({ resumeProjectContent }) =>
          resumeProjectContent(
            {
              ownerType: project.ownerType,
              ownerId: project.ownerId,
              projectId: project.id,
              storageScopeId: project.storageScopeId
            },
            { signal: manifestAbort.signal }
          )
        )
        .catch((caught: unknown) => {
          if (projectContentErrorCode(caught) === "RESUME_NOT_SAVED") return undefined;
          throw caught;
        });
      const environmentPromise = loadStudioEnvironment(project, manifestAbort.signal);
      const [{ createRuntimeAdapter }, revision, savedContent] = await awaitWorkspaceStart(manifestAbort, {
        runtime: runtimePromise,
        revision: revisionPromise,
        content: savedContentPromise
      });
      processEnvironmentRef.current = await environmentPromise;
      if (unmountedRef.current || workspaceStartOperationRef.current !== operation) return;
      const source = savedContent === undefined ? "template" : "saved";
      setResumeStatus(source === "saved" ? w.openingSaved : w.creatingTemplate);
      const adapter = createRuntimeAdapter();
      adapterRef.current = adapter;
      unsubscribeRef.current();
      unsubscribeRef.current = adapter.subscribe(setRuntime);
      const origin = globalThis.location.origin;
      const base = `/runtime/${revision}`;
      await adapter.mount({
        project: {
          id: project.id,
          storageScopeId: project.storageScopeId,
          workspaceScopeId: workspaceScope,
          displayName: project.name
        },
        assets: {
          systemWorkerUrl: new URL(`${base}/system-worker.js`, origin),
          processWorkerUrl: new URL(`${base}/process-worker.js`, origin),
          systemWasmUrl: new URL(`${base}/system.wasm`, origin),
          previewServiceWorkerUrl: new URL(`${base}/preview-sw.js`, origin)
        },
        policy: {
          bootTimeoutMs: RUNTIME_BOOT_TIMEOUT_MS,
          relayTimeoutMs: RUNTIME_RELAY_TIMEOUT_MS,
          memoryLimitBytes: RUNTIME_MEMORY_LIMIT_BYTES
        },
        devServerChangeDiagnostics: session.virtualKernel === undefined,
        processEnvironment: () => environmentRecord(processEnvironmentRef.current),
        reportDiagnostic(diagnostic) {
          if (diagnostic.severity === "error") setError(diagnostic.message);
        }
      });
      let materialized: RuntimeWorkspaceState;
      if (source === "template" && session.virtualKernel !== undefined) {
        const { kernelStarterFiles } = await import("#src/runtime/kernel/kernel-starter.ts");
        materialized = await adapter.workspace.materializeBundle(kernelStarterFiles(project.templateId));
      } else if (source === "template") {
        if (project.templateId !== "vite-react" && project.templateId !== "next-app")
          throw Object.assign(new Error(`${project.templateId} runs only on the virtual kernel`), {
            code: "RUNTIME_TEMPLATE_NEEDS_KERNEL"
          });
        materialized = await adapter.workspace.materializeTemplate(project.templateId);
      } else {
        if (savedContent === undefined) throw new Error("Saved project content is unavailable.");
        materialized = await adapter.workspace.materializeBundle(savedContent.files);
      }
      const initialFiles = initialStudioFiles(materialized.files, session.urlOptions.files);
      setWorkspace(materialized);
      const freshDrafts = createEditorDraftState();
      editorDraftsRef.current = freshDrafts;
      setEditorDrafts(freshDrafts);
      setEditorTabs(createEditorTabs());
      if (source === "template") {
        setHasUnpublishedChanges(true);
        setEditorStatus(w.localDraft);
        setResumeStatus(w.templateReady);
      } else {
        if (savedContent === undefined) throw new Error("Saved project content is unavailable.");
        setHasUnpublishedChanges(false);
        const version = savedContent.descriptor.projectVersion;
        // An embedded published example is a copy of a published version, not a saved project.
        const label = formatMessage(session.embed?.readOnlySource === true ? w.publishedVersion : w.savedVersion, {
          version
        });
        setEditorStatus(formatMessage(w.restoredLabel, { label }));
        setResumeStatus(formatMessage(w.readyLabel, { label }));
      }
      openStudioFiles(session, initialFiles, materialized);
      // With the virtual kernel the pane follows the kernel's listeners (studio-kernel-preview.tsx), not the shipped runtime.
      if (previewConfiguration.status === "enabled" && session.virtualKernel === undefined)
        void session.startPreview(adapter);
    } catch (caught) {
      if (workspaceStartOperationRef.current !== operation) return;
      const contentCode = projectContentErrorCode(caught);
      const runtimeCode = runtimeErrorCode(caught);
      const runtimeCodeSuffix = runtimeCode ? ` (${runtimeCode})` : "";
      if (runtimeCode === "RUNTIME_TEMPLATE_NEEDS_KERNEL") {
        setError(formatMessage(w.needsKernel, { template: projectTemplateLabel(project.templateId) }));
      } else {
        setError(contentCode === null ? `${w.startFailed}${runtimeCodeSuffix}` : resumeErrorMessage(contentCode, t));
      }
      setResumeStatus(undefined);
      await releaseAdapter();
    } finally {
      if (workspaceStartOperationRef.current === operation) {
        manifestAbortRef.current = null;
        setIsStarting(false);
      }
    }
  }

  async function stopWorkspace() {
    saveAbortRef.current?.abort();
    const adapter = adapterRef.current;
    await releaseAdapter();
    if (adapter?.getState().lifecycle === "failed") {
      setError(w.stopFailed);
      return;
    }
    setWorkspace(undefined);
    setSelectedPath(undefined);
    const freshDrafts = createEditorDraftState();
    editorDraftsRef.current = freshDrafts;
    setEditorDrafts(freshDrafts);
    setEditorTabs(createEditorTabs());
    session.showEditorText("");
    setEditorDiagnostics([]);
    setPreviewConsole([]);
    setIsEditorSplit(false);
    setSplitPath(undefined);
    session.showSplitText("");
    setReplaceQuery("");
    setEditorPositionRequest(undefined);
    terminal.reset();
    setEditorStatus(w.localDraft);
    setResumeStatus(undefined);
    setFileQuery("");
    setFileListLimit(FILE_LIST_BATCH_SIZE);
    setSidebarPanel("files");
    setFileOperation(undefined);
    setFileOperationValue("");
    setIsSidebarOpen(true);
    setMatchFileCase(false);
    setUseFileRegularExpression(false);
    setIsPreviewOpen(true);
    setIsTerminalOpen(false);
    setBottomPanel("terminal");
    setIsFocusMode(false);
    setHasUnpublishedChanges(false);
    setError(undefined);
    setServerSaveFailure(undefined);
    setServerSaveStatus(INITIAL_SERVER_SAVE_STATUS);
    setConfirmingWorkspaceStop(false);
  }

  async function releaseAdapter() {
    previewBridgeOperationRef.current += 1;
    const bridge = previewBridgeRef.current;
    previewBridgeRef.current = undefined;
    if (!unmountedRef.current) setIsolatedPreviewUrl(undefined);
    await bridge?.dispose();
    const adapter = adapterRef.current;
    if (!adapter) return;
    await adapter.dispose();
    if (adapter.getState().lifecycle !== "failed") {
      unsubscribeRef.current();
      unsubscribeRef.current = () => undefined;
      adapterRef.current = undefined;
      setRuntime(EMPTY_RUNTIME_STATE);
    }
  }
  session.startWorkspace = startWorkspace;
  session.stopWorkspace = stopWorkspace;
  session.releaseAdapter = releaseAdapter;
}

export function StudioWorkspaceStart({ session }: { readonly session: StudioShellSession }) {
  const { error, isStarting, project, resumeStatus, startWorkspace } = session;
  const navigation = useContext(StudioNavigationContext);
  const t = useMessages();
  const w = t.studioSession.workspace;
  if (isStarting) {
    return (
      <StudioBootPanel busy title={w.preparingTitle}>
        <p role="status" aria-live="polite">
          {resumeStatus}
        </p>
        <p>{formatMessage(w.templateNote, { template: projectTemplateLabel(project.templateId) })}</p>
      </StudioBootPanel>
    );
  }
  if (project.state !== "active") {
    return (
      <StudioBootPanel title={w.archivedTitle}>
        <p>{w.archivedBody}</p>
        {navigation?.restoreLink}
      </StudioBootPanel>
    );
  }
  if (session.embed !== undefined && !error) {
    return (
      <StudioBootPanel title={project.name}>
        <p>{w.embedLoadHint}</p>
        <Button
          className="mt-3 justify-self-center"
          type="button"
          variant="primary"
          onClick={() => void startWorkspace()}
        >
          {w.embedLoad}
        </Button>
      </StudioBootPanel>
    );
  }
  if (error) {
    return (
      <StudioBootPanel title={w.failedTitle}>
        <p role="alert">{error}</p>
        <Button
          className="mt-3 justify-self-center"
          type="button"
          variant="primary"
          onClick={() => void startWorkspace()}
        >
          {t.common.retry}
        </Button>
      </StudioBootPanel>
    );
  }
  return (
    <StudioBootPanel title={w.closedTitle}>
      <p>{w.closedBody}</p>
      <Button
        className="mt-3 justify-self-center"
        type="button"
        variant="primary"
        onClick={() => void startWorkspace()}
      >
        {w.open}
      </Button>
    </StudioBootPanel>
  );
}
