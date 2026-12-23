"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { Input } from "#src/components/ui/input.tsx";
import {
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuRoot,
  MenuSeparator,
  MenuTrigger
} from "#src/components/ui/menu.tsx";
import { SearchField } from "#src/components/ui/search-field.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";
import {
  EDITOR_FONT_SIZES,
  editorKeybindingOptions,
  parseEditorFontSize,
  parseEditorKeybindings
} from "@/projects/_utils/project-editor-settings.ts";
import {
  editorThemeOptions,
  readStoredEditorTheme,
  writeStoredEditorTheme
} from "@/projects/_utils/project-editor-theme.ts";
import { ProjectFileTree } from "@/projects/_components/project-file-tree.tsx";
import { carriesOsFiles, collectDroppedFiles } from "@/projects/_utils/dropped-files.ts";
import { StudioAiPanel } from "@/projects/studio/_components/studio-ai-panel.tsx";
import {
  StudioFileUploadControls,
  useStudioFileUpload,
  type StudioFileUpload
} from "@/projects/studio/_components/studio-file-upload.tsx";
import { StudioIconButton } from "@/projects/studio/_components/studio-icon-button.tsx";
import { StudioMobileEditToggle } from "@/projects/studio/_components/studio-mobile-tabs.tsx";
import { StudioFileIcon, StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { shortcutLabel } from "@/projects/studio/_utils/studio-shortcuts.ts";
import { studioSplitterStyles } from "@/projects/studio/_components/studio-ide-styles.ts";
import {
  FILE_LIST_BATCH_SIZE,
  type FileOperation,
  type StudioShellSession
} from "@/projects/studio/_utils/studio-shell-session.ts";

const NO_DIRECTORIES: readonly string[] = [];

type ChromeMessages = Messages["studio"]["chrome"];

const FILE_OPERATION_COPY = {
  create: { label: "newFilePath", submit: "create" },
  directory: { label: "newFolderPath", submit: "create" },
  rename: { label: "renamePath", submit: "rename" }
} satisfies Record<FileOperation, { readonly label: keyof ChromeMessages; readonly submit: keyof ChromeMessages }>;

function onOffOptions(c: ChromeMessages) {
  return [
    { label: c.off, value: "off" },
    { label: c.on, value: "on" }
  ] as const;
}

function EditorLoading() {
  const c = useMessages().studio.chrome;
  return (
    <div className="grid h-full min-h-0 place-items-center bg-surface text-sm text-muted-foreground" role="status">
      {c.loadingEditor}
    </div>
  );
}

const ProjectMonacoEditor = dynamic(
  () => import("@/projects/_components/project-monaco-editor.tsx").then((module) => module.ProjectMonacoEditor),
  {
    loading: () => <EditorLoading />,
    ssr: false
  }
);

function EditorBreadcrumbs({ className, path }: Readonly<{ className: string; path: string }>) {
  const c = useMessages().studio.chrome;
  const parts = path.split("/");
  return (
    <nav aria-label={c.filePath} className={className}>
      {parts.map((part, index) => (
        <span className="flex min-w-0 items-center gap-1" key={parts.slice(0, index + 1).join("/")}>
          {index > 0 ? <StudioIcon className="size-3 shrink-0" name="chevronRight" /> : null}
          <span className={index === parts.length - 1 ? "truncate text-foreground" : "truncate"}>{part}</span>
        </span>
      ))}
    </nav>
  );
}

function EditorMenuGroup({
  label,
  onValueChange,
  options,
  value
}: Readonly<{
  label: string;
  onValueChange: (value: unknown) => void;
  options: readonly { readonly label: string; readonly value: string }[];
  value: string;
}>) {
  return (
    <MenuRadioGroup value={value} onValueChange={onValueChange}>
      <MenuGroupLabel>{label}</MenuGroupLabel>
      {options.map((option) => (
        <MenuRadioItem closeOnClick key={option.value} value={option.value}>
          <MenuRadioItemIndicator className="data-[unchecked]:invisible" keepMounted aria-hidden="true">
            <StudioIcon name="check" />
          </MenuRadioItemIndicator>
          <span className="tabular-nums">{option.label}</span>
        </MenuRadioItem>
      ))}
    </MenuRadioGroup>
  );
}

export function StudioActivityBar({ session }: { readonly session: StudioShellSession }) {
  const c = useMessages().studio.chrome;
  const f = useMessages().studioFeatures.editor;
  const {
    ai,
    css,
    fileSearchRef,
    isFocusMode,
    isSidebarOpen,
    setFileListLimit,
    setIsFocusMode,
    setIsSidebarOpen,
    setSidebarPanel,
    sidebarPanel
  } = session;
  return (
    <aside className={css.activity()} aria-label={c.tools}>
      <StudioIconButton
        icon="files"
        label={c.projectFiles}
        shortcut={shortcutLabel("toggleSidebar")}
        aria-pressed={isSidebarOpen && sidebarPanel === "files"}
        onClick={() => {
          setIsSidebarOpen((current) => (sidebarPanel === "files" ? !current : true));
          setSidebarPanel("files");
          setFileListLimit(FILE_LIST_BATCH_SIZE);
        }}
      />
      <StudioIconButton
        icon="search"
        label={c.searchProjectFiles}
        aria-pressed={isSidebarOpen && sidebarPanel === "search"}
        onClick={() => {
          setIsSidebarOpen((current) => (sidebarPanel === "search" ? !current : true));
          setSidebarPanel("search");
          setFileListLimit(FILE_LIST_BATCH_SIZE);
          globalThis.requestAnimationFrame(() => fileSearchRef.current?.focus());
        }}
      />
      {ai.status?.enabled === true && (
        <StudioIconButton
          icon="ai"
          label={f.aiAssistant}
          aria-pressed={isSidebarOpen && sidebarPanel === "ai"}
          onClick={() => {
            setIsSidebarOpen((current) => sidebarPanel !== "ai" || !current);
            setSidebarPanel("ai");
          }}
        />
      )}
      <StudioIconButton
        icon="focus"
        label={isFocusMode ? c.showAllPanels : c.focusEditor}
        aria-pressed={isFocusMode}
        onClick={() => setIsFocusMode((current) => !current)}
      />
    </aside>
  );
}

function FileOperationForm({
  operation,
  session
}: Readonly<{ operation: FileOperation; session: StudioShellSession }>) {
  const t = useMessages();
  const c = t.studio.chrome;
  const { commitFileOperation, css, fileOperationValue, project, setFileOperation, setFileOperationValue } = session;
  const copy = FILE_OPERATION_COPY[operation];
  return (
    <form className={css.fileOperation()} onSubmit={commitFileOperation}>
      <label htmlFor={`file-operation-${project.id}`}>{c[copy.label]}</label>
      <Input
        className={css.sidebarInput()}
        id={`file-operation-${project.id}`}
        autoFocus
        autoComplete="off"
        spellCheck={false}
        value={fileOperationValue}
        onChange={(event) => setFileOperationValue(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setFileOperation(undefined);
        }}
      />
      <Button className="min-h-8 px-2.5" type="submit" size="sm">
        {c[copy.submit]}
      </Button>
      <StudioIconButton icon="close" label={t.common.cancel} onClick={() => setFileOperation(undefined)} />
    </form>
  );
}

// Typing re-renders the whole shell, so the tree gets stable props and skips those renders.
function SessionFileTree({
  session,
  upload
}: {
  readonly session: StudioShellSession;
  readonly upload: StudioFileUpload;
}) {
  const { canWriteLocalDraft, editorDrafts, layout, selectedPath, visibleFiles, workspace } = session;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const uploadRef = useRef(upload);
  uploadRef.current = upload;
  const [handlers] = useState(() => ({
    dropFiles: (targetDirectory: string, candidates: Parameters<StudioFileUpload["dropFiles"]>[1]) =>
      uploadRef.current.dropFiles(targetDirectory, candidates),
    uploadInDirectory: (directoryPath: string) => uploadRef.current.pickFiles(directoryPath, "files"),
    beginCreate: (path: string) => sessionRef.current.beginCreate(path),
    beginCreateDirectory: (path: string) => sessionRef.current.beginCreateDirectory(path),
    beginRename: (path: string) => sessionRef.current.beginRename(path),
    copyExplorerPath: (path: string) => sessionRef.current.copyExplorerPath(path),
    moveExplorerPath: (from: string, targetDirectory: string) =>
      sessionRef.current.moveExplorerPath(from, targetDirectory),
    openInSplit: (path: string) => sessionRef.current.openInSplit(path),
    pinFile: (path: string) => {
      sessionRef.current.selectFile(path, sessionRef.current.workspace, "pin");
      sessionRef.current.showMobilePane("editor");
    },
    requestDelete: (path: string) => sessionRef.current.requestDelete(path),
    selectFile: (path: string) => {
      sessionRef.current.selectFile(path);
      sessionRef.current.showMobilePane("editor");
    }
  }));
  const {
    beginCreate,
    beginCreateDirectory,
    beginRename,
    copyExplorerPath,
    dropFiles,
    moveExplorerPath,
    openInSplit,
    pinFile,
    requestDelete,
    selectFile,
    uploadInDirectory
  } = handlers;
  const dirtyKey = [...editorDrafts.dirtyPaths].join("\n");
  const dirtyPaths = useMemo(() => new Set(dirtyKey.split("\n")), [dirtyKey]);
  return (
    <ProjectFileTree
      canWrite={canWriteLocalDraft}
      touch={layout !== "desktop"}
      directories={workspace?.directories ?? NO_DIRECTORIES}
      dirtyPaths={dirtyPaths}
      files={visibleFiles}
      onCopyPath={copyExplorerPath}
      onCreateDirectory={beginCreateDirectory}
      onCreateInDirectory={beginCreate}
      onDelete={requestDelete}
      onDropFiles={dropFiles}
      onMove={moveExplorerPath}
      onOpenInSplit={openInSplit}
      onPin={pinFile}
      onRename={beginRename}
      onSelect={selectFile}
      onUploadInDirectory={uploadInDirectory}
      selectedPath={selectedPath}
    />
  );
}

function ProjectFilesPanel({ session }: { readonly session: StudioShellSession }) {
  const c = useMessages().studio.chrome;
  const {
    beginCreate,
    beginCreateDirectory,
    beginFileOperation,
    canWriteLocalDraft,
    css,
    explorerFiles,
    fileOperation,
    hasMoreFiles,
    matchingFiles,
    selectedPath,
    setConfirmingFileDelete,
    setFileListLimit,
    setPendingDeletePath,
    visibleFiles
  } = session;
  const hasTree = visibleFiles.length > 0 || (session.workspace?.directories.length ?? 0) > 0;
  const uploadControls = useStudioFileUpload(session);
  const { upload } = uploadControls;
  return (
    <>
      <div className={css.panelHeading()}>
        <h2 className={css.panelTitle()}>{formatMessage(c.fileCount, { count: explorerFiles.length })}</h2>
        <div className={css.fileActions()}>
          <StudioIconButton
            icon="newFile"
            label={c.newFile}
            disabled={!canWriteLocalDraft}
            onClick={() => beginCreate()}
          />
          <StudioIconButton
            icon="newFolder"
            label={c.newFolder}
            disabled={!canWriteLocalDraft}
            onClick={() => beginCreateDirectory()}
          />
          <MenuRoot>
            <MenuTrigger
              className={css.menuTrigger()}
              type="button"
              aria-label={c.upload}
              title={c.uploadTitle}
              disabled={!canWriteLocalDraft || upload.isUploading}
            >
              <StudioIcon name="upload" />
            </MenuTrigger>
            <MenuPortal>
              <MenuPositioner align="end" side="bottom" sideOffset={4}>
                <MenuPopup className="w-48">
                  <MenuItem onClick={() => upload.pickFiles("", "files")}>
                    <StudioIcon name="newFile" />
                    <span>{c.uploadFiles}</span>
                  </MenuItem>
                  <MenuItem onClick={() => upload.pickFiles("", "folder")}>
                    <StudioIcon name="folder" />
                    <span>{c.uploadFolder}</span>
                  </MenuItem>
                </MenuPopup>
              </MenuPositioner>
            </MenuPortal>
          </MenuRoot>
          <StudioIconButton
            icon="rename"
            label={c.renameSelected}
            disabled={!selectedPath || !canWriteLocalDraft}
            onClick={() => beginFileOperation("rename")}
          />
          <StudioIconButton
            icon="trash"
            label={c.deleteSelected}
            disabled={!selectedPath || !canWriteLocalDraft}
            onClick={() => {
              setPendingDeletePath(selectedPath);
              setConfirmingFileDelete(true);
            }}
          />
        </div>
      </div>
      {fileOperation ? <FileOperationForm operation={fileOperation} session={session} /> : null}
      <StudioFileUploadControls controls={uploadControls} />
      <div
        className={css.fileList()}
        data-testid="studio-file-drop-zone"
        onDragOver={(event) => {
          if (!carriesOsFiles(event.dataTransfer)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = canWriteLocalDraft ? "copy" : "none";
        }}
        onDrop={(event) => {
          if (!carriesOsFiles(event.dataTransfer)) return;
          event.preventDefault();
          if (canWriteLocalDraft) upload.dropFiles("", collectDroppedFiles(event.dataTransfer));
        }}
      >
        {hasTree ? (
          <SessionFileTree session={session} upload={upload} />
        ) : (
          <p className={css.fileEmpty()}>{c.noFiles}</p>
        )}
        {hasMoreFiles ? (
          <Button
            className={css.fileMore()}
            variant="ghost"
            type="button"
            onClick={() => setFileListLimit((current) => current + FILE_LIST_BATCH_SIZE)}
          >
            {formatMessage(c.showNext, {
              count: Math.min(FILE_LIST_BATCH_SIZE, matchingFiles.length - visibleFiles.length)
            })}
          </Button>
        ) : null}
      </div>
    </>
  );
}

function CodeSearchPanel({ session }: { readonly session: StudioShellSession }) {
  const c = useMessages().studio.chrome;
  const {
    canWriteLocalDraft,
    contentSearchError,
    contentSearchMatches,
    css,
    fileQuery,
    fileSearchRef,
    isContentSearchPending,
    matchFileCase,
    replaceInProject,
    replaceQuery,
    selectFile,
    setEditorPositionRequest,
    setFileListLimit,
    setFileQuery,
    setMatchFileCase,
    setReplaceQuery,
    setUseFileRegularExpression,
    showMobilePane,
    totalContentSearchMatches,
    useFileRegularExpression
  } = session;
  const hasQuery = fileQuery.trim().length > 0;
  const emptyMessage = hasQuery ? c.noCodeMatch : c.codeSearchHint;
  return (
    <>
      <div className={css.panelHeading()}>
        <h2 className={css.panelTitle()}>{c.codeSearch}</h2>
      </div>
      <div className={css.searchArea()}>
        <div className={css.searchRow()}>
          <SearchField
            density="compact"
            label={c.codeSearch}
            aria-busy={isContentSearchPending}
            aria-invalid={contentSearchError !== undefined}
            ref={fileSearchRef}
            value={fileQuery}
            onChange={(event) => {
              setFileQuery(event.currentTarget.value);
              setFileListLimit(FILE_LIST_BATCH_SIZE);
            }}
            placeholder={c.codeSearchPlaceholder}
            autoComplete="off"
          />
          <Button
            className={css.searchOption()}
            type="button"
            variant="ghost"
            aria-label={c.matchCase}
            title={c.matchCase}
            aria-pressed={matchFileCase}
            onClick={() => setMatchFileCase((current) => !current)}
          >
            Aa
          </Button>
          <Button
            className={css.searchOption()}
            type="button"
            variant="ghost"
            aria-label={c.useRegularExpression}
            title={c.useRegularExpression}
            aria-pressed={useFileRegularExpression}
            onClick={() => setUseFileRegularExpression((current) => !current)}
          >
            .*
          </Button>
        </div>
        <form
          className="grid grid-cols-[minmax(0,1fr)_auto] gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            replaceInProject();
          }}
        >
          <Input
            className={css.sidebarInput()}
            aria-label={c.replaceWith}
            value={replaceQuery}
            onChange={(event) => setReplaceQuery(event.currentTarget.value)}
            placeholder={c.replaceWith}
            autoComplete="off"
          />
          <Button
            className="min-h-8 px-2.5"
            type="submit"
            size="sm"
            disabled={!canWriteLocalDraft || fileQuery.length === 0 || totalContentSearchMatches === 0}
          >
            {c.replaceAll}
          </Button>
        </form>
        <p className={css.searchCount()} aria-live="polite">
          {contentSearchError ?? (hasQuery ? formatMessage(c.resultCount, { count: totalContentSearchMatches }) : null)}
        </p>
      </div>
      <div className={css.fileList()}>
        {contentSearchMatches.length > 0 ? (
          <ul className={css.searchResults()}>
            {contentSearchMatches.map((match, index) => (
              <li key={`${match.path}:${match.line}:${match.column}:${index}`}>
                <Button
                  className={css.searchResult()}
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    selectFile(match.path);
                    showMobilePane("editor");
                    setEditorPositionRequest({ column: match.column, line: match.line, requestId: Date.now() });
                  }}
                >
                  <strong>{match.path}</strong>
                  <small>
                    {match.line}:{match.column}
                  </small>
                  <span>{match.snippet || c.emptyLine}</span>
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className={css.fileEmpty()}>{emptyMessage}</p>
        )}
        {contentSearchMatches.length < totalContentSearchMatches ? (
          <Button
            className={css.fileMore()}
            variant="ghost"
            type="button"
            onClick={() => setFileListLimit((current) => current + FILE_LIST_BATCH_SIZE)}
          >
            {c.moreResults}
          </Button>
        ) : null}
      </div>
    </>
  );
}

export function StudioFileSidebar({ session }: { readonly session: StudioShellSession }) {
  const c = useMessages().studio.chrome;
  const { beginHorizontalResize, css, sidebarWidth } = session;
  return (
    <nav className={css.files()} aria-label={c.projectFiles} data-studio-tour="files">
      <div
        className={studioSplitterStyles({ edge: "right" })}
        role="separator"
        aria-label={c.resizeFiles}
        aria-orientation="vertical"
        aria-valuemin={192}
        aria-valuemax={360}
        aria-valuenow={sidebarWidth}
        onPointerDown={(event) => beginHorizontalResize("files", event)}
      />
      <SidebarPanelContent session={session} />
    </nav>
  );
}

function SidebarPanelContent({ session }: { readonly session: StudioShellSession }) {
  switch (session.sidebarPanel) {
    case "ai":
      return <StudioAiPanel session={session} />;
    case "search":
      return <CodeSearchPanel session={session} />;
    case "files":
      return <ProjectFilesPanel session={session} />;
  }
}

function EditorTabs({ session }: { readonly session: StudioShellSession }) {
  const c = useMessages().studio.chrome;
  const { closeFile, css, editorDrafts, editorTabs, openPaths, selectFile, selectedPath, workspace } = session;
  if (openPaths.length === 0) return <span className={css.editorTabHint()}>{c.noOpenFiles}</span>;
  return openPaths.map((path) => {
    const fileName = path.split("/").at(-1) ?? path;
    const isActive = path === selectedPath;
    const isPreview = editorTabs.previewPath === path && !editorTabs.pinnedPaths.has(path);
    const tabClass = [isActive ? "is-active" : "", isPreview ? "is-preview" : ""].filter(Boolean).join(" ");
    return (
      <div className={css.editorTab({ className: tabClass })} key={path}>
        <Button
          className={css.editorTabSelect()}
          type="button"
          size="sm"
          variant="ghost"
          aria-pressed={isActive}
          title={isPreview ? formatMessage(c.pinTabHint, { path }) : path}
          onClick={() => selectFile(path, workspace, "activate")}
          onDoubleClick={() => selectFile(path, workspace, "pin")}
        >
          <StudioFileIcon path={path} />
          <strong>{fileName}</strong>
          {editorDrafts.dirtyPaths.has(path) ? (
            <span className={css.dirtyMark()} role="img" aria-label={c.unsavedChanges} />
          ) : null}
        </Button>
        <StudioIconButton
          className={css.editorTabClose()}
          icon="close"
          label={formatMessage(c.closeFile, { name: fileName })}
          onClick={() => closeFile(path)}
        />
      </div>
    );
  });
}

export function StudioEditorColumn({
  children,
  session
}: {
  readonly children: ReactNode;
  readonly session: StudioShellSession;
}) {
  const messages = useMessages();
  const c = messages.studio.chrome;
  const {
    collaboration,
    ai,
    changeEditorThemePreference,
    closeAllFiles,
    closeSavedFiles,
    closeSplit,
    css,
    editorContent,
    editorFormatRequestId,
    editorSettings,
    editorPositionRequest,
    editorThemePreference,
    handlePrimaryEditorChange,
    handleSplitEditorChange,
    editorReadOnly,
    isEditorSplit,
    layout,
    openPaths,
    project,
    readWorkspaceText,
    saveFormatterRef,
    selectedPath,
    setEditorDiagnostics,
    setEditorFormatRequestId,
    setEditorSelection,
    setEditorStatus,
    setError,
    splitContent,
    splitPath,
    toggleSplit,
    updateEditorSettings,
    workspace,
    workspaceScope
  } = session;
  const [importedThemeName, setImportedThemeName] = useState<string | undefined>(undefined);
  useEffect(() => {
    setImportedThemeName(readStoredEditorTheme()?.name);
  }, []);
  const themeFileInputRef = useRef<HTMLInputElement>(null);
  async function importVsCodeTheme(file: File): Promise<void> {
    const { parseVsCodeTheme } = await import("@/projects/_utils/project-vscode-theme.ts");
    const result = parseVsCodeTheme(await file.text(), file.name.replace(/\.jsonc?$/u, ""), messages);
    if (!result.ok) {
      setError(formatMessage(messages.studioFeatures.editor.themeImportFailed, { message: result.message }));
      return;
    }
    writeStoredEditorTheme(result.theme);
    setImportedThemeName(result.theme.name);
    changeEditorThemePreference("custom");
    setEditorStatus(formatMessage(messages.studioFeatures.editor.themeApplied, { name: result.theme.name }));
  }
  const projectKey = `${workspaceScope}:${project.id}`;
  const priorityPaths = splitPath ? [...openPaths, splitPath] : openPaths;
  const splitValue = splitPath === selectedPath ? editorContent : splitContent;
  // Both panes on one file share a Monaco model, which the primary editor already binds.
  const splitCollaboration = splitPath === selectedPath ? undefined : collaboration.client;
  const splitPane =
    isEditorSplit && splitPath ? (
      <div className={css.splitPane()}>
        <div className={css.splitPaneBar()}>
          <span title={splitPath}>{splitPath}</span>
          <StudioIconButton className={css.editorTabClose()} icon="close" label={c.closeSplit} onClick={closeSplit} />
        </div>
        <ProjectMonacoEditor
          collaboration={splitCollaboration}
          editorSettings={editorSettings}
          layout={layout}
          path={splitPath}
          projectKey={projectKey}
          readOnly={editorReadOnly}
          themePreference={editorThemePreference}
          value={splitValue}
          onChange={handleSplitEditorChange}
        />
      </div>
    ) : null;
  return (
    <div className={css.editorStack()}>
      <section className={css.editor()} aria-label={c.textEditor} data-studio-tour="editor">
        <div className={css.editorTabs()}>
          <div className={css.editorTabList()} role="toolbar" aria-label={c.openFiles}>
            <EditorTabs session={session} />
          </div>
          <StudioMobileEditToggle session={session} />
          <div className={css.editorActions()} role="group" aria-label={c.editorActions}>
            <StudioIconButton
              icon="format"
              label={c.formatDocument}
              shortcut={shortcutLabel("formatDocument")}
              disabled={!selectedPath || editorReadOnly}
              onClick={() => setEditorFormatRequestId(Date.now())}
            />
            {layout !== "phone" && (
              <StudioIconButton
                icon="split"
                label={isEditorSplit ? c.closeSplitEditor : c.splitEditor}
                shortcut={shortcutLabel("toggleSplit")}
                aria-pressed={isEditorSplit}
                disabled={!selectedPath}
                onClick={toggleSplit}
              />
            )}
            <MenuRoot>
              <MenuTrigger
                className={css.menuTrigger()}
                type="button"
                aria-label={c.moreEditorActions}
                title={c.editorSettings}
              >
                <StudioIcon name="more" />
              </MenuTrigger>
              <MenuPortal>
                <MenuPositioner align="end" side="bottom" sideOffset={4}>
                  <MenuPopup className="max-h-[var(--available-height)] w-56 overflow-auto">
                    <MenuItem disabled={openPaths.length === 0} onClick={closeSavedFiles}>
                      <span aria-hidden="true" />
                      <span>{c.closeSavedTabs}</span>
                    </MenuItem>
                    <MenuItem disabled={openPaths.length === 0} onClick={closeAllFiles}>
                      <span aria-hidden="true" />
                      <span>{c.closeAllTabs}</span>
                    </MenuItem>
                    <MenuItem onClick={() => session.setIsShortcutSheetOpen(true)}>
                      <span aria-hidden="true" />
                      <span>{c.keyboardShortcuts}</span>
                    </MenuItem>
                    <MenuSeparator />
                    <EditorMenuGroup
                      label={c.editorTheme}
                      options={editorThemeOptions(messages, importedThemeName)}
                      value={editorThemePreference}
                      onValueChange={changeEditorThemePreference}
                    />
                    <MenuItem onClick={() => themeFileInputRef.current?.click()}>
                      <span aria-hidden="true" />
                      <span>{c.importVsCodeTheme}</span>
                    </MenuItem>
                    <MenuSeparator />
                    <EditorMenuGroup
                      label={c.fontSize}
                      options={EDITOR_FONT_SIZES.map((size) => ({ label: String(size), value: String(size) }))}
                      value={String(editorSettings.fontSize)}
                      onValueChange={(value) =>
                        updateEditorSettings({ ...editorSettings, fontSize: parseEditorFontSize(value) })
                      }
                    />
                    <MenuSeparator />
                    <EditorMenuGroup
                      label={c.wordWrap}
                      options={onOffOptions(c)}
                      value={editorSettings.wordWrap}
                      onValueChange={(value) =>
                        updateEditorSettings({ ...editorSettings, wordWrap: value === "on" ? "on" : "off" })
                      }
                    />
                    <MenuSeparator />
                    <EditorMenuGroup
                      label={c.minimap}
                      options={onOffOptions(c)}
                      value={editorSettings.minimap ? "on" : "off"}
                      onValueChange={(value) => updateEditorSettings({ ...editorSettings, minimap: value === "on" })}
                    />
                    <MenuSeparator />
                    <EditorMenuGroup
                      label={c.formatOnSave}
                      options={onOffOptions(c)}
                      value={editorSettings.formatOnSave ? "on" : "off"}
                      onValueChange={(value) =>
                        updateEditorSettings({ ...editorSettings, formatOnSave: value === "on" })
                      }
                    />
                    <MenuSeparator />
                    <EditorMenuGroup
                      label={c.eslintDiagnostics}
                      options={onOffOptions(c)}
                      value={editorSettings.lint ? "on" : "off"}
                      onValueChange={(value) => updateEditorSettings({ ...editorSettings, lint: value === "on" })}
                    />
                    <MenuSeparator />
                    <EditorMenuGroup
                      label={c.keybindings}
                      options={editorKeybindingOptions(messages)}
                      value={editorSettings.keybindings}
                      onValueChange={(value) =>
                        updateEditorSettings({ ...editorSettings, keybindings: parseEditorKeybindings(value) })
                      }
                    />
                  </MenuPopup>
                </MenuPositioner>
              </MenuPortal>
            </MenuRoot>
            <Input
              accept=".json,.jsonc,application/json"
              aria-hidden="true"
              className="hidden"
              ref={themeFileInputRef}
              tabIndex={-1}
              type="file"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file !== undefined) void importVsCodeTheme(file);
              }}
            />
          </div>
        </div>
        {selectedPath?.includes("/") ? (
          <EditorBreadcrumbs className={css.editorBreadcrumbs()} path={selectedPath} />
        ) : null}
        {selectedPath ? (
          <div className={css.editorHost()}>
            <div className={css.editorPanes()} data-split={isEditorSplit}>
              <ProjectMonacoEditor
                collaboration={collaboration.client}
                editorSettings={editorSettings}
                formatRequestId={editorFormatRequestId}
                layout={layout}
                path={selectedPath}
                priorityPaths={priorityPaths}
                projectKey={projectKey}
                readOnly={editorReadOnly}
                readWorkspaceText={readWorkspaceText}
                revealPosition={editorPositionRequest}
                saveFormatterRef={saveFormatterRef}
                themePreference={editorThemePreference}
                value={editorContent}
                workspaceFiles={workspace?.files}
                inlineCompletion={ai.inlineCompletion}
                onDiagnosticsChange={setEditorDiagnostics}
                onSelectionChange={(selection) => setEditorSelection(selection && { ...selection, path: selectedPath })}
                onChange={handlePrimaryEditorChange}
              />
              {splitPane}
            </div>
          </div>
        ) : (
          <div className={css.empty()}>
            <strong>{c.selectFileTitle}</strong>
            <p>
              {c.selectFileBefore}
              <kbd className="font-sans">{shortcutLabel("quickOpen")}</kbd>
              {c.selectFileAfter}
            </p>
          </div>
        )}
      </section>
      {children}
    </div>
  );
}
