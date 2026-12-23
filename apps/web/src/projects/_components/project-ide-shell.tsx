"use client";

import type { Project, RuntimeEnvironmentVariable } from "@nuriteo/api-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";

import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import {
  DEFAULT_EDITOR_SETTINGS,
  readEditorSettings,
  writeEditorSettings
} from "@/projects/_utils/project-editor-settings.ts";
import type { EditorSettings } from "@/projects/_utils/project-editor-settings.ts";
import { readEditorThemePreference } from "@/projects/_utils/project-editor-theme.ts";
import type { EditorThemePreference } from "@/projects/_utils/project-editor-theme.ts";
import { createEditorDraftState, createEditorTabs } from "@/projects/studio/_utils/editor-tabs.ts";
import type { EditorDraftState, EditorTabs } from "@/projects/studio/_utils/editor-tabs.ts";
import type { StudioConsoleEntry } from "@/projects/studio/_utils/preview-console.ts";
import { visibleStudioExplorerFiles } from "@/projects/studio/_utils/explorer-files.ts";
import { parseEmbedUrlOptions } from "@nuriteo/embed-sdk/options";

import { useStudioEditorActions } from "@/projects/studio/_hooks/studio-editor-actions.ts";
import { useStudioShortcuts } from "@/projects/studio/_hooks/studio-shortcuts.ts";
import { readPreviewViewport, writePreviewViewport } from "@/projects/studio/_utils/preview-viewport-storage.ts";
import type { PreviewViewport } from "@/projects/studio/_utils/preview-viewport.ts";
import { StudioCommandPalette, StudioShortcutSheet } from "@/projects/studio/_components/studio-command-palette.tsx";
import { applyStudioView, useStudioEmbedHost } from "@/projects/studio/_hooks/studio-embed-host.ts";
import type { StudioEmbed } from "@/projects/studio/_hooks/studio-embed-host.ts";
import { useStudioAi } from "@/projects/studio/_hooks/use-studio-ai.ts";
import { ideStyles } from "@/projects/studio/_components/studio-ide-styles.ts";
import { workbenchLayoutClass } from "@/projects/studio/_utils/studio-shell-labels.ts";
import {
  StudioActivityBar,
  StudioEditorColumn,
  StudioFileSidebar
} from "@/projects/studio/_components/studio-shell-chrome.tsx";
import { StudioShellHeader, StudioStatusBar } from "@/projects/studio/_components/studio-shell-header.tsx";
import {
  EMPTY_RUNTIME_STATE,
  EMPTY_WORKSPACE_FILES,
  FILE_LIST_BATCH_SIZE,
  INITIAL_SERVER_SAVE_STATUS,
  createStudioShellSession,
  type BottomPanel,
  type EditorDiagnostic,
  type EditorSelection,
  type EditorPositionRequest,
  type FileOperation,
  type SidebarPanel
} from "@/projects/studio/_utils/studio-shell-session.ts";
import {
  StudioPreviewConsole,
  StudioPreviewConsoleActions,
  StudioPreviewPanel,
  StudioPreviewPorts,
  useStudioPreview
} from "@/projects/studio/_components/studio-preview-session.tsx";
import {
  StudioNotices,
  StudioWorkspaceRecovery,
  bindStudioServerSave
} from "@/projects/studio/_components/studio-server-save.tsx";
import { StudioTerminalDock, bindStudioTerminal } from "@/projects/studio/_components/studio-terminal-session.tsx";
import { useStudioKernel } from "@/projects/studio/_components/studio-kernel-terminal.tsx";
import { useKernelPreview } from "@/projects/studio/_components/studio-kernel-preview.tsx";
import type { VirtualKernelConfiguration } from "@/projects/studio/_components/studio-kernel-terminal.tsx";
import type { StudioKernel } from "#src/runtime/kernel/studio-kernel.ts";
import { StudioWorkspaceStart, bindStudioWorkspace } from "@/projects/studio/_components/studio-workspace-session.tsx";
import { StudioTour } from "@/projects/studio/_components/studio-tour.tsx";
import { StudioMobileTabBar } from "@/projects/studio/_components/studio-mobile-tabs.tsx";
import { useStudioLayout, useVisualViewportStyle } from "@/projects/studio/_hooks/use-studio-layout.ts";
import {
  isStudioEditorReadOnly,
  phonePaneFallback,
  phonePanesFor,
  type StudioMobilePane
} from "@/projects/studio/_utils/studio-layout.ts";
import type { StudioTourTarget } from "@/projects/studio/_utils/studio-tour.ts";
import { UnsavedChangesGuard } from "#src/components/unsaved-changes-guard.tsx";
import { useProjectContentSearch, useProjectFileSearch } from "@/projects/_hooks/use-project-file-search.ts";
import { useProjectTerminalSessions } from "@/projects/_hooks/use-project-terminal-sessions.ts";
import { useStudioCollaboration } from "@/projects/studio/_hooks/use-studio-collaboration.ts";
import type {
  RuntimeAdapter,
  RuntimeRecoveryActionKind,
  RuntimeViewState,
  RuntimeWorkspaceState
} from "#src/runtime/runtime-adapter.ts";
import { createPreviewHistory } from "#src/runtime/preview-address.ts";
import type { PreviewHistory } from "#src/runtime/preview-address.ts";
import type { PreviewOriginConfiguration } from "#src/runtime/preview-origin-contract.ts";
import { createSubdomainPreviewBridge } from "#src/runtime/subdomain-preview-bridge.ts";
import type { SubdomainPreviewBridge } from "#src/runtime/subdomain-preview-bridge.ts";

type RuntimeFeature = typeof import("#src/runtime/runtime-adapter.ts");
type ResumeFeature = typeof import("#src/resume/project-content.ts");

interface Props {
  readonly assetRevision?: string;
  /** Runs the Studio inside an /embed/ page. */
  readonly embed?: StudioEmbed;
  readonly previewConfiguration: PreviewOriginConfiguration;
  readonly previewBridgeFactory?: typeof createSubdomainPreviewBridge;
  readonly project: Project;
  readonly projectEtag?: string;
  readonly onProjectCommit?: (result: { readonly projectEtag: string; readonly projectVersion: number }) => void;
  readonly onProjectReload?: () => Promise<void> | void;
  readonly resumeProjectContentLoader?: () => Promise<Pick<ResumeFeature, "resumeProjectContent">>;
  readonly runtimeFeatureLoader?: () => Promise<RuntimeFeature>;
  /** Joins the project's realtime room for shared editing and presence. */
  readonly realtime?: boolean;
  /** Runs the terminal on the virtual kernel; absent keeps the shipped terminal. */
  readonly virtualKernel?: VirtualKernelConfiguration;
  readonly workspaceScope: string;
}
export function ProjectIdeShell({
  assetRevision,
  embed,
  onProjectCommit,
  onProjectReload,
  previewBridgeFactory,
  previewConfiguration,
  project,
  projectEtag,
  realtime = false,
  resumeProjectContentLoader,
  runtimeFeatureLoader,
  virtualKernel,
  workspaceScope
}: Props) {
  const messages = useMessages();
  const adapterRef = useRef<RuntimeAdapter | undefined>(undefined);
  const kernelRef = useRef<StudioKernel | undefined>(undefined);
  const processEnvironmentRef = useRef<readonly RuntimeEnvironmentVariable[]>([]);
  const saveFormatterRef = useRef<(() => Promise<void>) | undefined>(undefined);
  const previewBridgeRef = useRef<SubdomainPreviewBridge | undefined>(undefined);
  const previewFrameRef = useRef<HTMLIFrameElement | null>(null);
  const previewBridgeOperationRef = useRef(0);
  const previewRecoveryRef = useRef<Promise<void> | null>(null);
  const previewWindowDisposersRef = useRef(new Set<() => void>());
  const previewWindowBridgesRef = useRef(new Set<SubdomainPreviewBridge>());
  const unsubscribeRef = useRef<() => void>(() => undefined);
  const manifestAbortRef = useRef<AbortController | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);
  const fileSearchRef = useRef<HTMLInputElement | null>(null);
  const workbenchRef = useRef<HTMLDivElement | null>(null);
  const unmountedRef = useRef(false);
  const packageSyncGenerationRef = useRef(0);
  const workspaceStartOperationRef = useRef(0);
  const [workspace, setWorkspace] = useState<RuntimeWorkspaceState>();
  const [selectedPath, setSelectedPath] = useState<string>();
  const [editorTabs, setEditorTabs] = useState<EditorTabs>(createEditorTabs);
  const [editorDrafts, setEditorDrafts] = useState<EditorDraftState>(createEditorDraftState);
  const [editorContent, setEditorContent] = useState("");
  const [editorDiagnostics, setEditorDiagnostics] = useState<readonly EditorDiagnostic[]>([]);
  const [editorSelection, setEditorSelection] = useState<EditorSelection>();
  const [previewConsole, setPreviewConsole] = useState<readonly StudioConsoleEntry[]>([]);
  const previewConsoleIdRef = useRef(0);
  const previousServerLogsRef = useRef<readonly string[]>([]);
  const previewCancelRequestedRef = useRef(false);
  const isTerminalOpenRef = useRef(false);
  const [editorPositionRequest, setEditorPositionRequest] = useState<EditorPositionRequest>();
  const [editorFormatRequestId, setEditorFormatRequestId] = useState<number>();
  const [isEditorSplit, setIsEditorSplit] = useState(false);
  const [splitPath, setSplitPath] = useState<string>();
  const [splitContent, setSplitContent] = useState("");
  const openPaths = editorTabs.openPaths;
  const editorDraftsRef = useRef(editorDrafts);
  const editorTabsRef = useRef(editorTabs);
  const selectedPathRef = useRef(selectedPath);
  const editorContentRef = useRef(editorContent);
  const splitPathRef = useRef(splitPath);
  const splitContentRef = useRef(splitContent);
  const appliedEditorContentRef = useRef(editorContent);
  const appliedSplitContentRef = useRef(splitContent);
  const suppressEditorChangeRef = useRef(0);
  const suppressSplitChangeRef = useRef(0);
  editorDraftsRef.current = editorDrafts;
  editorTabsRef.current = editorTabs;
  selectedPathRef.current = selectedPath;
  editorContentRef.current = editorContent;
  splitPathRef.current = splitPath;
  splitContentRef.current = splitContent;
  const [replaceQuery, setReplaceQuery] = useState("");
  const [editorThemePreference, setEditorThemePreference] = useState<EditorThemePreference>("system");
  const terminal = useProjectTerminalSessions();
  const [error, setError] = useState<string>();
  // Read once: the Studio renders only in the browser (ssr: false), and later URL changes are its own.
  const [urlOptions] = useState(() => parseEmbedUrlOptions(new URL(globalThis.location.href).searchParams));
  // Click to load: an embed waits for the viewer before booting a runtime.
  const waitsForClick = embed !== undefined && urlOptions.clickToLoad;
  const [isStarting, setIsStarting] = useState(project.state === "active" && !waitsForClick);
  const [resumeStatus, setResumeStatus] = useState<string>();
  const [isRunningPreview, setIsRunningPreview] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isServerSaving, setIsServerSaving] = useState(false);
  const [serverSaveStatus, setServerSaveStatus] = useState(INITIAL_SERVER_SAVE_STATUS);
  const [serverSaveFailure, setServerSaveFailure] = useState<"retry" | "stale">();
  const [recoveringAction, setRecoveringAction] = useState<RuntimeRecoveryActionKind>();
  const [confirmingWriterTakeover, setConfirmingWriterTakeover] = useState(false);
  const [isolatedPreviewUrl, setIsolatedPreviewUrl] = useState<string>();
  const [previewHistory, setPreviewHistory] = useState<PreviewHistory>(createPreviewHistory);
  const [previewAddress, setPreviewAddress] = useState("/");
  const previewAddressEditingRef = useRef(false);
  const [previewRefreshFailed, setPreviewRefreshFailed] = useState(false);
  const [editorStatus, setEditorStatus] = useState(messages.studioSession.workspace.localDraft);
  const [runtime, setRuntime] = useState<RuntimeViewState>(EMPTY_RUNTIME_STATE);
  const [fileQuery, setFileQuery] = useState("");
  const [fileListLimit, setFileListLimit] = useState(FILE_LIST_BATCH_SIZE);
  const [sidebarPanel, setSidebarPanel] = useState<SidebarPanel>("files");
  const [isQuickOpenOpen, setIsQuickOpenOpen] = useState(false);
  const [quickOpenQuery, setQuickOpenQuery] = useState("");
  const [quickOpenIndex, setQuickOpenIndex] = useState(0);
  const [fileOperation, setFileOperation] = useState<FileOperation>();
  const [fileOperationPath, setFileOperationPath] = useState<string>();
  const [fileOperationValue, setFileOperationValue] = useState("");
  const [confirmingFileDelete, setConfirmingFileDelete] = useState(false);
  const [pendingDeletePath, setPendingDeletePath] = useState<string>();
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [matchFileCase, setMatchFileCase] = useState(false);
  const [useFileRegularExpression, setUseFileRegularExpression] = useState(false);
  const [isPreviewOpen, setIsPreviewOpen] = useState(true);
  const [isEditorOpen, setIsEditorOpen] = useState(true);
  const [isTerminalOpen, setIsTerminalOpen] = useState(false);
  isTerminalOpenRef.current = isTerminalOpen;
  const [bottomPanel, setBottomPanel] = useState<BottomPanel>("terminal");
  const [sidebarWidth, setSidebarWidth] = useState(240);
  const [previewWidth, setPreviewWidth] = useState(420);
  const [bottomPanelHeight, setBottomPanelHeight] = useState(256);
  const [isFocusMode, setIsFocusMode] = useState(false);
  const [hasUnpublishedChanges, setHasUnpublishedChanges] = useState(false);
  const [isShortcutSheetOpen, setIsShortcutSheetOpen] = useState(false);
  const [editorSettings, setEditorSettings] = useState<EditorSettings>(DEFAULT_EDITOR_SETTINGS);
  const updateEditorSettings = useCallback((next: EditorSettings) => {
    setEditorSettings(next);
    writeEditorSettings(next);
  }, []);
  // The shell only renders in the browser (ssr: false), so the stored size can seed the first render.
  const [previewViewport, setPreviewViewport] = useState<PreviewViewport>(() =>
    readPreviewViewport(workspaceScope, project.id)
  );
  const [confirmingWorkspaceStop, setConfirmingWorkspaceStop] = useState(false);
  const layout = useStudioLayout();
  const isPhone = layout === "phone";
  const [mobilePane, setMobilePane] = useState<StudioMobilePane>("editor");
  const [isMobileEditing, setIsMobileEditing] = useState(false);
  const viewportStyle = useVisualViewportStyle(layout !== "desktop");

  const hasWorkspace = workspace?.status === "ready";
  const hasIsolatedPreview = isolatedPreviewUrl !== undefined;
  const remoteApplierRef = useRef<(path: string, content: string) => void>(() => undefined);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const collaboration = useStudioCollaboration({
    // Embeds never join: the embedding page drives the editor through the embed SDK, and a
    // shared room would hand that page other collaborators' live edits and its own write access.
    enabled: realtime && embed === undefined && hasWorkspace && project.state === "active",
    host: {
      applyRemoteText: (path, content) => remoteApplierRef.current(path, content),
      readText: (path) => {
        const pending = editorDraftsRef.current.pending.get(path);
        if (pending !== undefined) return pending;
        const isText = workspaceRef.current?.files.some((file) => file.path === path && file.kind === "text") ?? false;
        return isText ? adapterRef.current?.workspace.readText(path) : undefined;
      }
    },
    openPaths,
    project,
    selectedPath
  });
  // The room's role wins over the local lease: a reader never edits. With the room live, a tab
  // that lost the local lease to another tab still types into the shared files; that tab's own
  // runtime and server save stay with the lease holder.
  const isRoomReader = collaboration.snapshot?.canEdit === false;
  const canWriteLocalDraft = runtime.localDraftAccess === "writer" && !isRoomReader;
  const canEditText = !isRoomReader && (canWriteLocalDraft || collaboration.snapshot?.status === "live");
  const recoveryDiagnostics = runtime.diagnostics.filter((diagnostic) => diagnostic.actions.length > 0);
  const readWorkspaceText = useCallback((path: string) => {
    const pending = editorDraftsRef.current.pending.get(path);
    if (pending !== undefined) return pending;
    return adapterRef.current?.workspace.readText(path) ?? "";
  }, []);
  const explorerFiles = useMemo(
    () => visibleStudioExplorerFiles(workspace?.files ?? EMPTY_WORKSPACE_FILES),
    [workspace]
  );
  const { hasMoreFiles, matchingFiles, visibleFiles } = useProjectFileSearch({
    files: explorerFiles,
    limit: fileListLimit,
    matchCase: matchFileCase,
    query: "",
    useRegularExpression: useFileRegularExpression,
    selectedPath
  });
  const {
    isSearchPending: isContentSearchPending,
    matches: contentSearchMatches,
    searchError: contentSearchError,
    totalMatches: totalContentSearchMatches
  } = useProjectContentSearch({
    files: explorerFiles,
    limit: fileListLimit,
    matchCase: matchFileCase,
    query: sidebarPanel === "search" ? fileQuery : "",
    readText: readWorkspaceText,
    selectedContent: editorContent,
    selectedPath,
    useRegularExpression: useFileRegularExpression
  });
  const activeBufferDirty = editorStatus === messages.studioSession.editor.unsaved;
  const hasUnsavedEditorChange = activeBufferDirty || editorDrafts.dirtyPaths.size > 0;
  const selectedFileName = selectedPath?.split("/").at(-1);
  const editorLineCount = editorContent.length === 0 ? 1 : editorContent.split("\n").length;

  useEffect(() => {
    // An embed's URL is its configuration; the embedding page owns it.
    if (!hasWorkspace || embed !== undefined) return;
    const nextUrl = new URL(globalThis.location.href);
    if (selectedPath) nextUrl.searchParams.set("file", selectedPath);
    else nextUrl.searchParams.delete("file");
    if (isTerminalOpen && bottomPanel === "terminal") nextUrl.searchParams.set("terminal", "dev");
    else nextUrl.searchParams.delete("terminal");
    globalThis.history.replaceState(globalThis.history.state, "", nextUrl);
  }, [bottomPanel, hasWorkspace, isTerminalOpen, selectedPath]);

  const ide = useMessages().projectPanels.ideShell;
  // A phone shows one pane at a time, so the desktop panel toggles do not hide anything there.
  const css = useMemo(
    () =>
      ideStyles(
        isPhone
          ? { editorOpen: true, focus: false, layout, pane: mobilePane, previewOpen: true, sidebarOpen: true }
          : {
              editorOpen: isEditorOpen,
              focus: isFocusMode,
              layout,
              previewOpen: isPreviewOpen,
              sidebarOpen: isSidebarOpen
            }
      ),
    [isEditorOpen, isFocusMode, isPhone, isPreviewOpen, isSidebarOpen, layout, mobilePane]
  );
  const showMobilePane = useCallback((pane: StudioMobilePane) => {
    setMobilePane(pane);
    if (pane === "terminal") setIsTerminalOpen(true);
  }, []);
  // An embed's view decides which panes a phone may show; keep the shown pane among them.
  const phonePanes = phonePanesFor({
    editorOpen: isEditorOpen,
    embedded: embed !== undefined,
    previewOpen: isPreviewOpen
  });
  const allowedPhonePane = phonePaneFallback(mobilePane, phonePanes);
  useEffect(() => {
    if (isPhone && allowedPhonePane !== undefined) setMobilePane(allowedPhonePane);
  }, [allowedPhonePane, isPhone]);
  const editorReadOnly = isStudioEditorReadOnly({ canWrite: canEditText, isMobileEditing, layout });
  const workbenchLayout = workbenchLayoutClass({
    editorOpen: isEditorOpen,
    focusMode: isFocusMode,
    previewOpen: isPreviewOpen,
    sidebarOpen: isSidebarOpen
  });
  const workbenchStyle = {
    "--studio-preview-width": `${previewWidth}px`,
    "--studio-sidebar-width": `${sidebarWidth}px`
  } as CSSProperties;

  const session = createStudioShellSession({
    activeBufferDirty,
    adapterRef,
    appliedEditorContentRef,
    appliedSplitContentRef,
    assetRevision,
    bottomPanel,
    bottomPanelHeight,
    canEditText,
    canWriteLocalDraft,
    collaboration,
    confirmingFileDelete,
    confirmingWorkspaceStop,
    confirmingWriterTakeover,
    contentSearchError,
    contentSearchMatches,
    css,
    editorContent,
    editorContentRef,
    editorDiagnostics,
    editorDrafts,
    editorDraftsRef,
    editorFormatRequestId,
    editorLineCount,
    editorPositionRequest,
    editorReadOnly,
    editorStatus,
    editorTabs,
    editorTabsRef,
    editorThemePreference,
    embed,
    error,
    explorerFiles,
    fileListLimit,
    fileOperation,
    fileOperationPath,
    fileOperationValue,
    fileQuery,
    fileSearchRef,
    hasIsolatedPreview,
    hasMoreFiles,
    hasUnpublishedChanges,
    hasUnsavedEditorChange,
    hasWorkspace,
    isContentSearchPending,
    isEditorOpen,
    isEditorSplit,
    isFocusMode,
    isPreviewOpen,
    isRunningPreview,
    isSaving,
    isServerSaving,
    isSidebarOpen,
    isStarting,
    isTerminalOpen,
    isTerminalOpenRef,
    isolatedPreviewUrl,
    kernelRef,
    processEnvironmentRef,
    manifestAbortRef,
    matchFileCase,
    matchingFiles,
    onProjectCommit: (result) => {
      if (virtualKernel !== undefined) kernelRef.current?.noteSaved();
      collaboration.client?.noteSaved(result.projectVersion);
      onProjectCommit?.(result);
    },
    onProjectReload,
    openPaths,
    packageSyncGenerationRef,
    pendingDeletePath,
    previewAddress,
    previewAddressEditingRef,
    previewBridgeFactory,
    previewBridgeOperationRef,
    previewBridgeRef,
    previewCancelRequestedRef,
    previewConfiguration,
    previewConsole,
    previewConsoleIdRef,
    previewFrameRef,
    previewHistory,
    previewRecoveryRef,
    previewRefreshFailed,
    previewWidth,
    previewWindowBridgesRef,
    previewWindowDisposersRef,
    previousServerLogsRef,
    project,
    projectEtag,
    quickOpenIndex,
    quickOpenQuery,
    readWorkspaceText,
    recoveringAction,
    recoveryDiagnostics,
    replaceQuery,
    resumeProjectContentLoader,
    resumeStatus,
    runtime,
    runtimeFeatureLoader,
    saveAbortRef,
    saveFormatterRef,
    selectedFileName,
    selectedPath,
    selectedPathRef,
    serverSaveFailure,
    serverSaveStatus,
    setBottomPanel,
    setBottomPanelHeight,
    setConfirmingFileDelete,
    setConfirmingWorkspaceStop,
    setConfirmingWriterTakeover,
    setEditorContent,
    setEditorDiagnostics,
    setEditorDrafts,
    setEditorFormatRequestId,
    setEditorPositionRequest,
    setEditorStatus,
    setEditorTabs,
    setEditorThemePreference,
    setError,
    setFileListLimit,
    setFileOperation,
    setFileOperationPath,
    setFileOperationValue,
    setFileQuery,
    setHasUnpublishedChanges,
    setIsEditorOpen,
    setIsEditorSplit,
    setIsFocusMode,
    setIsPreviewOpen,
    setIsRunningPreview,
    setIsSaving,
    setIsServerSaving,
    setIsSidebarOpen,
    setIsStarting,
    setIsTerminalOpen,
    setIsolatedPreviewUrl,
    setMatchFileCase,
    setPendingDeletePath,
    setPreviewAddress,
    setPreviewConsole,
    setPreviewHistory,
    setPreviewRefreshFailed,
    setPreviewWidth,
    setQuickOpenIndex,
    setQuickOpenQuery,
    setRecoveringAction,
    setReplaceQuery,
    setResumeStatus,
    setRuntime,
    setSelectedPath,
    setServerSaveFailure,
    setServerSaveStatus,
    setSidebarPanel,
    setSidebarWidth,
    setSplitContent,
    setSplitPath,
    setUseFileRegularExpression,
    setWorkspace,
    sidebarPanel,
    sidebarWidth,
    splitContent,
    splitContentRef,
    splitPath,
    splitPathRef,
    suppressEditorChangeRef,
    suppressSplitChangeRef,
    terminal,
    totalContentSearchMatches,
    unmountedRef,
    unsubscribeRef,
    urlOptions,
    useFileRegularExpression,
    virtualKernel,
    visibleFiles,
    workbenchLayout,
    workbenchRef,
    workbenchStyle,
    workspace,
    workspaceScope,
    workspaceStartOperationRef,
    isQuickOpenOpen,
    setIsQuickOpenOpen,
    editorSettings,
    updateEditorSettings,
    isShortcutSheetOpen,
    setIsShortcutSheetOpen,
    previewViewport,
    setPreviewViewport,
    isMobileEditing,
    setIsMobileEditing,
    layout,
    mobilePane,
    showMobilePane,
    editorSelection,
    setEditorSelection
  });
  useStudioEditorActions(session);
  remoteApplierRef.current = session.applyRemoteText;
  session.ai = useStudioAi(session);
  useStudioPreview(session);
  bindStudioTerminal(session);
  bindStudioServerSave(session);
  bindStudioWorkspace(session);
  session.kernel = useStudioKernel(session);
  useKernelPreview(session);
  useStudioShortcuts(session);
  useStudioEmbedHost(session);

  function startWorkspace(): Promise<void> {
    return session.startWorkspace();
  }

  useEffect(() => {
    // A theme in the URL applies to this page only; the saved preference stays.
    setEditorThemePreference(
      urlOptions.theme === undefined ? readEditorThemePreference() : `stackblitz-${urlOptions.theme}`
    );
    setEditorSettings(readEditorSettings());
  }, [urlOptions.theme]);

  useEffect(() => {
    // An embed's viewport choice is not this viewer's saved preference.
    if (embed !== undefined) return;
    writePreviewViewport(workspaceScope, project.id, previewViewport);
  }, [embed, previewViewport, project.id, workspaceScope]);

  useEffect(() => {
    unmountedRef.current = false;
    // URL options (?file=, view=, terminal=, theme=, hideExplorer, ctl) set how the Studio first looks.
    const options = urlOptions;
    if (options.terminal === true) {
      setBottomPanel("terminal");
      setIsTerminalOpen(true);
    }
    if (options.hideExplorer) setIsSidebarOpen(false);
    applyStudioView({ setIsEditorOpen, setIsFocusMode, setIsPreviewOpen }, options.view);
    if (project.state === "active" && !waitsForClick) void startWorkspace();
    return () => {
      unmountedRef.current = true;
      workspaceStartOperationRef.current += 1;
      previewBridgeOperationRef.current += 1;
      manifestAbortRef.current?.abort();
      saveAbortRef.current?.abort();
      unsubscribeRef.current();
      const bridge = previewBridgeRef.current;
      previewBridgeRef.current = undefined;
      for (const dispose of previewWindowDisposersRef.current) dispose();
      previewWindowDisposersRef.current.clear();
      previewWindowBridgesRef.current.clear();
      void bridge?.dispose();
      void adapterRef.current?.dispose();
    };
  }, []);

  const { deleteSelectedFile, stopWorkspace } = session;
  const showTourTarget = (target: StudioTourTarget) => {
    setIsFocusMode(false);
    if (target === "files" || target === "editor" || target === "preview" || target === "terminal")
      setMobilePane(target);
    if (target === "files") {
      setSidebarPanel("files");
      setIsSidebarOpen(true);
    }
    if (target === "terminal") {
      setBottomPanel("terminal");
      setIsTerminalOpen(true);
    }
    if (target === "preview") setIsPreviewOpen(true);
  };
  const deletesDirectory =
    pendingDeletePath !== undefined && !workspace?.files.some((file) => file.path === pendingDeletePath);
  return (
    <section
      className={css.shell()}
      aria-labelledby="project-ide-title"
      data-studio-layout={layout}
      style={viewportStyle}
    >
      <StudioShellHeader session={session} />
      <StudioCommandPalette session={session} />
      <StudioShortcutSheet session={session} />
      {hasWorkspace ? <StudioNotices session={session} /> : null}
      <StudioWorkspaceRecovery session={session} />
      {hasWorkspace ? (
        <p className="sr-only" role="status">
          {resumeStatus}
        </p>
      ) : null}
      {hasWorkspace ? (
        <>
          <div className={css.workbench({ className: workbenchLayout })} ref={workbenchRef} style={workbenchStyle}>
            <StudioActivityBar session={session} />
            <StudioFileSidebar session={session} />
            <StudioEditorColumn session={session}>
              <StudioTerminalDock
                consoleActions={<StudioPreviewConsoleActions session={session} />}
                consolePanel={<StudioPreviewConsole session={session} />}
                portList={<StudioPreviewPorts session={session} />}
                session={session}
              />
            </StudioEditorColumn>
            <StudioPreviewPanel session={session} />
          </div>
          <StudioStatusBar session={session} />
          {isPhone && <StudioMobileTabBar session={session} />}
          <StudioTour onShowTarget={showTourTarget} />
        </>
      ) : (
        <StudioWorkspaceStart session={session} />
      )}
      {/* An embedded copy of a published source has nothing to save, so leaving needs no warning. */}
      {embed?.readOnlySource === true ? null : (
        <UnsavedChangesGuard
          description={ide.leaveDescription}
          when={hasUnpublishedChanges || hasUnsavedEditorChange}
        />
      )}
      <ConfirmationDialog
        confirmLabel={deletesDirectory ? ide.deleteFolder : ide.deleteFile}
        description={formatMessage(ide.deleteDescription, {
          path: pendingDeletePath ?? selectedPath ?? ide.selectedFile
        })}
        open={confirmingFileDelete}
        title={deletesDirectory ? ide.deleteFolderTitle : ide.deleteFileTitle}
        onCancel={() => {
          setConfirmingFileDelete(false);
          setPendingDeletePath(undefined);
        }}
        onConfirm={deleteSelectedFile}
      />
      <ConfirmationDialog
        confirmLabel={ide.discardAndExit}
        description={ide.discardDescription}
        open={confirmingWorkspaceStop}
        title={ide.discardTitle}
        onCancel={() => setConfirmingWorkspaceStop(false)}
        onConfirm={() => void stopWorkspace()}
      />
    </section>
  );
}
