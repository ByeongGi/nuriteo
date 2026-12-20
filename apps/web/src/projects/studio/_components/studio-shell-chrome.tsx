"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { Input } from "#src/components/ui/input.tsx";
import { MenuGroupLabel, MenuItem, MenuPopup, MenuPortal, MenuPositioner, MenuRadioGroup, MenuRadioItem, MenuRadioItemIndicator, MenuRoot, MenuSeparator, MenuTrigger } from "#src/components/ui/menu.tsx";
import { SearchField } from "#src/components/ui/search-field.tsx";
import { DEFAULT_EDITOR_SETTINGS, EDITOR_FONT_SIZES, parseEditorFontSize, readEditorSettings, writeEditorSettings } from "@/projects/_utils/project-editor-settings.ts";
import type { EditorSettings } from "@/projects/_utils/project-editor-settings.ts";
import { EDITOR_THEME_OPTIONS } from "@/projects/_utils/project-editor-theme.ts";
import { ProjectFileTree } from "@/projects/_components/project-file-tree.tsx";
import { carriesOsFiles, collectDroppedFiles } from "@/projects/_utils/dropped-files.ts";
import { StudioFileUploadControls, useStudioFileUpload, type StudioFileUpload } from "@/projects/studio/_components/studio-file-upload.tsx";
import { StudioIconButton } from "@/projects/studio/_components/studio-icon-button.tsx";
import { StudioFileIcon, StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { commandKeyLabel } from "@/projects/studio/_utils/studio-shell-labels.ts";
import { FILE_LIST_BATCH_SIZE, type FileOperation, type StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

const NO_DIRECTORIES: readonly string[] = [];
const QUICK_OPEN_LIMIT = 40;

const FILE_OPERATION_COPY = {
  create: { label: "새 파일 경로", submit: "만들기" },
  directory: { label: "새 폴더 경로", submit: "만들기" },
  rename: { label: "바꿀 파일 경로", submit: "변경" }
} satisfies Record<FileOperation, { readonly label: string; readonly submit: string }>;

const ON_OFF_OPTIONS = [
  { label: "끄기", value: "off" },
  { label: "켜기", value: "on" }
] as const;

const ProjectMonacoEditor = dynamic(
  () => import("@/projects/_components/project-monaco-editor.tsx").then((module) => module.ProjectMonacoEditor),
  {
    loading: () => <div className="grid h-full min-h-0 place-items-center bg-surface text-sm text-muted-foreground" role="status">코드 편집기를 준비하는 중…</div>,
    ssr: false
  }
);

function EditorBreadcrumbs({ className, path }: Readonly<{ className: string; path: string }>) {
  const parts = path.split("/");
  return (
    <nav aria-label="파일 경로" className={className}>
      {parts.map((part, index) => (
        <span className="flex min-w-0 items-center gap-1" key={parts.slice(0, index + 1).join("/")}>
          {index > 0 ? <StudioIcon className="size-3 shrink-0" name="chevronRight" /> : null}
          <span className={index === parts.length - 1 ? "truncate text-foreground" : "truncate"}>{part}</span>
        </span>
      ))}
    </nav>
  );
}

function EditorMenuGroup({ label, onValueChange, options, value }: Readonly<{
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
          <MenuRadioItemIndicator className="data-[unchecked]:invisible" keepMounted aria-hidden="true"><StudioIcon name="check" /></MenuRadioItemIndicator>
          <span className="tabular-nums">{option.label}</span>
        </MenuRadioItem>
      ))}
    </MenuRadioGroup>
  );
}

export function StudioQuickOpen({ session }: { readonly session: StudioShellSession }) {
  const {
    css,
    isQuickOpenOpen,
    matchingFiles,
    project,
    quickOpenIndex,
    quickOpenQuery,
    selectFile,
    setIsQuickOpenOpen,
    setQuickOpenIndex,
    setQuickOpenQuery
  } = session;
  if (!isQuickOpenOpen) return null;
  const results = matchingFiles.slice(0, QUICK_OPEN_LIMIT);
  return (
    <>
      <div className="absolute inset-0 z-40" aria-hidden="true" onPointerDown={() => setIsQuickOpenOpen(false)} />
      <section className={css.quickOpen()} aria-label="빠른 파일 열기">
        <label className="sr-only" htmlFor={`quick-open-${project.id}`}>빠른 파일 열기</label>
        <Input className={css.quickOpenInput()} id={`quick-open-${project.id}`} autoFocus autoComplete="off" value={quickOpenQuery} placeholder="파일 이름을 입력하세요" onChange={(event) => { setQuickOpenQuery(event.currentTarget.value); setQuickOpenIndex(0); }} onKeyDown={(event) => {
          if (event.key === "Escape") setIsQuickOpenOpen(false);
          if (event.key === "ArrowDown" && results.length > 0) { event.preventDefault(); setQuickOpenIndex((current) => (current + 1) % results.length); }
          if (event.key === "ArrowUp" && results.length > 0) { event.preventDefault(); setQuickOpenIndex((current) => (current - 1 + results.length) % results.length); }
          if (event.key === "Enter" && matchingFiles[quickOpenIndex]) { selectFile(matchingFiles[quickOpenIndex].path); setIsQuickOpenOpen(false); }
        }} />
        {results.length > 0 && (
          <ul className={css.quickOpenList()}>
            {results.map((file, index) => (
              <li key={file.path}>
                <Button className={css.quickOpenItem()} type="button" size="sm" variant="ghost" aria-current={index === quickOpenIndex ? "true" : undefined} onMouseEnter={() => setQuickOpenIndex(index)} onClick={() => { selectFile(file.path); setIsQuickOpenOpen(false); }}>
                  <StudioFileIcon path={file.path} /><strong>{file.name}</strong><small>{file.path}</small>
                </Button>
              </li>
            ))}
          </ul>
        )}
        {results.length === 0 && <p className="m-0 p-4 text-sm text-muted-foreground">이름이 일치하는 파일이 없습니다.</p>}
      </section>
    </>
  );
}

export function StudioActivityBar({ session }: { readonly session: StudioShellSession }) {
  const {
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
    <aside className={css.activity()} aria-label="Studio 도구">
      <StudioIconButton
        icon="files"
        label="프로젝트 파일"
        shortcut={commandKeyLabel("B")}
        aria-pressed={isSidebarOpen && sidebarPanel === "files"}
        onClick={() => {
          setIsSidebarOpen((current) => sidebarPanel === "files" ? !current : true);
          setSidebarPanel("files");
          setFileListLimit(FILE_LIST_BATCH_SIZE);
        }}
      />
      <StudioIconButton
        icon="search"
        label="프로젝트 파일 검색"
        aria-pressed={isSidebarOpen && sidebarPanel === "search"}
        onClick={() => {
          setIsSidebarOpen((current) => sidebarPanel === "search" ? !current : true);
          setSidebarPanel("search");
          setFileListLimit(FILE_LIST_BATCH_SIZE);
          globalThis.requestAnimationFrame(() => fileSearchRef.current?.focus());
        }}
      />
      <StudioIconButton
        icon="focus"
        label={isFocusMode ? "전체 패널 표시" : "편집기에 집중"}
        aria-pressed={isFocusMode}
        onClick={() => setIsFocusMode((current) => !current)}
      />
    </aside>
  );
}

function FileOperationForm({ operation, session }: Readonly<{ operation: FileOperation; session: StudioShellSession }>) {
  const { commitFileOperation, css, fileOperationValue, project, setFileOperation, setFileOperationValue } = session;
  const copy = FILE_OPERATION_COPY[operation];
  return (
    <form className={css.fileOperation()} onSubmit={commitFileOperation}>
      <label htmlFor={`file-operation-${project.id}`}>{copy.label}</label>
      <Input className={css.sidebarInput()} id={`file-operation-${project.id}`} autoFocus autoComplete="off" spellCheck={false} value={fileOperationValue} onChange={(event) => setFileOperationValue(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Escape") setFileOperation(undefined); }} />
      <Button className="min-h-8 px-2.5" type="submit" size="sm">{copy.submit}</Button>
      <StudioIconButton icon="close" label="취소" onClick={() => setFileOperation(undefined)} />
    </form>
  );
}

// Typing re-renders the whole shell, so the tree gets stable props and skips those renders.
function SessionFileTree({ session, upload }: { readonly session: StudioShellSession; readonly upload: StudioFileUpload }) {
  const { canWriteLocalDraft, editorDrafts, selectedPath, visibleFiles, workspace } = session;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const uploadRef = useRef(upload);
  uploadRef.current = upload;
  const [handlers] = useState(() => ({
    dropFiles: (targetDirectory: string, candidates: Parameters<StudioFileUpload["dropFiles"]>[1]) => uploadRef.current.dropFiles(targetDirectory, candidates),
    uploadInDirectory: (directoryPath: string) => uploadRef.current.pickFiles(directoryPath, "files"),
    beginCreate: (path: string) => sessionRef.current.beginCreate(path),
    beginCreateDirectory: (path: string) => sessionRef.current.beginCreateDirectory(path),
    beginRename: (path: string) => sessionRef.current.beginRename(path),
    copyExplorerPath: (path: string) => sessionRef.current.copyExplorerPath(path),
    moveExplorerPath: (from: string, targetDirectory: string) => sessionRef.current.moveExplorerPath(from, targetDirectory),
    openInSplit: (path: string) => sessionRef.current.openInSplit(path),
    pinFile: (path: string) => sessionRef.current.selectFile(path, sessionRef.current.workspace, "pin"),
    requestDelete: (path: string) => sessionRef.current.requestDelete(path),
    selectFile: (path: string) => sessionRef.current.selectFile(path)
  }));
  const { beginCreate, beginCreateDirectory, beginRename, copyExplorerPath, dropFiles, moveExplorerPath, openInSplit, pinFile, requestDelete, selectFile, uploadInDirectory } = handlers;
  const dirtyKey = [...editorDrafts.dirtyPaths].join("\n");
  const dirtyPaths = useMemo(() => new Set(dirtyKey.split("\n")), [dirtyKey]);
  return <ProjectFileTree canWrite={canWriteLocalDraft} directories={workspace?.directories ?? NO_DIRECTORIES} dirtyPaths={dirtyPaths} files={visibleFiles} onCopyPath={copyExplorerPath} onCreateDirectory={beginCreateDirectory} onCreateInDirectory={beginCreate} onDelete={requestDelete} onDropFiles={dropFiles} onMove={moveExplorerPath} onOpenInSplit={openInSplit} onPin={pinFile} onRename={beginRename} onSelect={selectFile} onUploadInDirectory={uploadInDirectory} selectedPath={selectedPath} />;
}

function ProjectFilesPanel({ session }: { readonly session: StudioShellSession }) {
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
        <h2 className={css.panelTitle()}>파일 {explorerFiles.length}개</h2>
        <div className={css.fileActions()}>
          <StudioIconButton icon="newFile" label="새 파일" disabled={!canWriteLocalDraft} onClick={() => beginCreate()} />
          <StudioIconButton icon="newFolder" label="새 폴더" disabled={!canWriteLocalDraft} onClick={() => beginCreateDirectory()} />
          <MenuRoot>
            <MenuTrigger className={css.menuTrigger()} type="button" aria-label="업로드" title="파일이나 폴더를 프로젝트 맨 위에 올립니다. 파일 트리에 끌어다 놓아도 됩니다." disabled={!canWriteLocalDraft || upload.isUploading}><StudioIcon name="upload" /></MenuTrigger>
            <MenuPortal>
              <MenuPositioner align="end" side="bottom" sideOffset={4}>
                <MenuPopup className="w-48">
                  <MenuItem onClick={() => upload.pickFiles("", "files")}><StudioIcon name="newFile" /><span>파일 올리기</span></MenuItem>
                  <MenuItem onClick={() => upload.pickFiles("", "folder")}><StudioIcon name="folder" /><span>폴더 올리기</span></MenuItem>
                </MenuPopup>
              </MenuPositioner>
            </MenuPortal>
          </MenuRoot>
          <StudioIconButton icon="rename" label="선택한 파일 이름 변경" disabled={!selectedPath || !canWriteLocalDraft} onClick={() => beginFileOperation("rename")} />
          <StudioIconButton icon="trash" label="선택한 파일 삭제" disabled={!selectedPath || !canWriteLocalDraft} onClick={() => { setPendingDeletePath(selectedPath); setConfirmingFileDelete(true); }} />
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
        {hasTree
          ? <SessionFileTree session={session} upload={upload} />
          : <p className={css.fileEmpty()}>파일이 없습니다. 위의 새 파일 버튼으로 시작하거나 파일을 여기에 끌어다 놓으세요.</p>}
        {hasMoreFiles ? <Button className={css.fileMore()} variant="ghost" type="button" onClick={() => setFileListLimit((current) => current + FILE_LIST_BATCH_SIZE)}>다음 {Math.min(FILE_LIST_BATCH_SIZE, matchingFiles.length - visibleFiles.length)}개 보기</Button> : null}
      </div>
    </>
  );
}

function CodeSearchPanel({ session }: { readonly session: StudioShellSession }) {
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
    totalContentSearchMatches,
    useFileRegularExpression
  } = session;
  const hasQuery = fileQuery.trim().length > 0;
  const emptyMessage = hasQuery ? "일치하는 코드를 찾지 못했습니다." : "검색어를 입력하면 프로젝트 전체 코드를 찾습니다.";
  return (
    <>
      <div className={css.panelHeading()}><h2 className={css.panelTitle()}>코드 검색</h2></div>
      <div className={css.searchArea()}>
        <div className={css.searchRow()}>
          <SearchField density="compact" label="코드 검색" aria-busy={isContentSearchPending} aria-invalid={contentSearchError !== undefined} ref={fileSearchRef} value={fileQuery} onChange={(event) => { setFileQuery(event.currentTarget.value); setFileListLimit(FILE_LIST_BATCH_SIZE); }} placeholder="프로젝트 코드 검색" autoComplete="off" />
          <Button className={css.searchOption()} type="button" variant="ghost" aria-label="대소문자 구분" title="대소문자 구분" aria-pressed={matchFileCase} onClick={() => setMatchFileCase((current) => !current)}>Aa</Button>
          <Button className={css.searchOption()} type="button" variant="ghost" aria-label="정규식 사용" title="정규식 사용" aria-pressed={useFileRegularExpression} onClick={() => setUseFileRegularExpression((current) => !current)}>.*</Button>
        </div>
        <form className="grid grid-cols-[minmax(0,1fr)_auto] gap-1" onSubmit={(event) => { event.preventDefault(); replaceInProject(); }}>
          <Input className={css.sidebarInput()} aria-label="바꿀 내용" value={replaceQuery} onChange={(event) => setReplaceQuery(event.currentTarget.value)} placeholder="바꿀 내용" autoComplete="off" />
          <Button className="min-h-8 px-2.5" type="submit" size="sm" disabled={!canWriteLocalDraft || fileQuery.length === 0 || totalContentSearchMatches === 0}>모두 바꾸기</Button>
        </form>
        <p className={css.searchCount()} aria-live="polite">{contentSearchError ?? (hasQuery ? `검색 결과 ${totalContentSearchMatches}개` : null)}</p>
      </div>
      <div className={css.fileList()}>
        {contentSearchMatches.length > 0 ? (
          <ul className={css.searchResults()}>
            {contentSearchMatches.map((match, index) => (
              <li key={`${match.path}:${match.line}:${match.column}:${index}`}>
                <Button className={css.searchResult()} type="button" size="sm" variant="ghost" onClick={() => { selectFile(match.path); setEditorPositionRequest({ column: match.column, line: match.line, requestId: Date.now() }); }}>
                  <strong>{match.path}</strong><small>{match.line}:{match.column}</small><span>{match.snippet || "빈 줄"}</span>
                </Button>
              </li>
            ))}
          </ul>
        ) : <p className={css.fileEmpty()}>{emptyMessage}</p>}
        {contentSearchMatches.length < totalContentSearchMatches ? <Button className={css.fileMore()} variant="ghost" type="button" onClick={() => setFileListLimit((current) => current + FILE_LIST_BATCH_SIZE)}>검색 결과 더 보기</Button> : null}
      </div>
    </>
  );
}

export function StudioFileSidebar({ session }: { readonly session: StudioShellSession }) {
  const { beginHorizontalResize, css, sidebarPanel, sidebarWidth } = session;
  return (
    <nav className={css.files()} aria-label="프로젝트 파일" data-studio-tour="files">
      <div className="absolute inset-y-0 right-[-0.25rem] z-20 w-2 cursor-col-resize touch-none max-[72rem]:hidden" role="separator" aria-label="파일 패널 너비 조절" aria-orientation="vertical" aria-valuemin={192} aria-valuemax={360} aria-valuenow={sidebarWidth} onPointerDown={(event) => beginHorizontalResize("files", event)} />
      {sidebarPanel === "search" ? <CodeSearchPanel session={session} /> : <ProjectFilesPanel session={session} />}
    </nav>
  );
}

function EditorTabs({ session }: { readonly session: StudioShellSession }) {
  const { closeFile, css, editorDrafts, editorTabs, openPaths, selectFile, selectedPath, workspace } = session;
  if (openPaths.length === 0) return <span className={css.editorTabHint()}>열린 파일이 없습니다</span>;
  return openPaths.map((path) => {
    const fileName = path.split("/").at(-1) ?? path;
    const isActive = path === selectedPath;
    const isPreview = editorTabs.previewPath === path && !editorTabs.pinnedPaths.has(path);
    const tabClass = [isActive ? "is-active" : "", isPreview ? "is-preview" : ""].filter(Boolean).join(" ");
    return (
      <div className={css.editorTab({ className: tabClass })} key={path}>
        <Button className={css.editorTabSelect()} type="button" size="sm" variant="ghost" aria-pressed={isActive} title={isPreview ? `${path} · 두 번 누르면 탭을 고정합니다` : path} onClick={() => selectFile(path, workspace, "activate")} onDoubleClick={() => selectFile(path, workspace, "pin")}>
          <StudioFileIcon path={path} />
          <strong>{fileName}</strong>
          {editorDrafts.dirtyPaths.has(path) ? <span className={css.dirtyMark()} role="img" aria-label="저장하지 않은 변경 사항" /> : null}
        </Button>
        <StudioIconButton className={css.editorTabClose()} icon="close" label={`${fileName} 닫기`} onClick={() => closeFile(path)} />
      </div>
    );
  });
}

export function StudioEditorColumn({ children, session }: { readonly children: ReactNode; readonly session: StudioShellSession }) {
  const {
    canWriteLocalDraft,
    changeEditorThemePreference,
    closeAllFiles,
    closeSavedFiles,
    closeSplit,
    css,
    editorContent,
    editorFormatRequestId,
    editorPositionRequest,
    editorThemePreference,
    handlePrimaryEditorChange,
    handleSplitEditorChange,
    isEditorSplit,
    openPaths,
    project,
    readWorkspaceText,
    selectedPath,
    setEditorDiagnostics,
    setEditorFormatRequestId,
    splitContent,
    splitPath,
    toggleSplit,
    workspace,
    workspaceScope
  } = session;
  const [editorSettings, setEditorSettings] = useState<EditorSettings>(DEFAULT_EDITOR_SETTINGS);
  useEffect(() => {
    setEditorSettings(readEditorSettings());
  }, []);
  function updateEditorSettings(next: EditorSettings): void {
    setEditorSettings(next);
    writeEditorSettings(next);
  }
  const projectKey = `${workspaceScope}:${project.id}`;
  const priorityPaths = splitPath ? [...openPaths, splitPath] : openPaths;
  const splitValue = splitPath === selectedPath ? editorContent : splitContent;
  const splitPane = isEditorSplit && splitPath ? (
    <div className={css.splitPane()}>
      <div className={css.splitPaneBar()}><span title={splitPath}>{splitPath}</span><StudioIconButton className={css.editorTabClose()} icon="close" label="분할 편집기 닫기" onClick={closeSplit} /></div>
      <ProjectMonacoEditor editorSettings={editorSettings} path={splitPath} projectKey={projectKey} readOnly={!canWriteLocalDraft} themePreference={editorThemePreference} value={splitValue} onChange={handleSplitEditorChange} />
    </div>
  ) : null;
  return (
    <div className={css.editorStack()}>
      <section className={css.editor()} aria-label="텍스트 편집기" data-studio-tour="editor">
        <div className={css.editorTabs()}>
          <div className={css.editorTabList()} role="toolbar" aria-label="열린 파일"><EditorTabs session={session} /></div>
          <div className={css.editorActions()} role="group" aria-label="편집기 작업">
            <StudioIconButton icon="format" label="문서 서식 정리" disabled={!selectedPath || !canWriteLocalDraft} onClick={() => setEditorFormatRequestId(Date.now())} />
            <StudioIconButton icon="split" label={isEditorSplit ? "편집기 분할 닫기" : "편집기 분할"} shortcut={commandKeyLabel("\\")} aria-pressed={isEditorSplit} disabled={!selectedPath} onClick={toggleSplit} />
            <MenuRoot>
              <MenuTrigger className={css.menuTrigger()} type="button" aria-label="편집기 작업 더 보기" title="편집기 설정"><StudioIcon name="more" /></MenuTrigger>
              <MenuPortal>
                <MenuPositioner align="end" side="bottom" sideOffset={4}>
                  <MenuPopup className="max-h-[var(--available-height)] w-56 overflow-auto">
                    <MenuItem disabled={openPaths.length === 0} onClick={closeSavedFiles}><span aria-hidden="true" /><span>변경 없는 탭 닫기</span></MenuItem>
                    <MenuItem disabled={openPaths.length === 0} onClick={closeAllFiles}><span aria-hidden="true" /><span>모든 탭 닫기</span></MenuItem>
                    <MenuSeparator />
                    <EditorMenuGroup label="편집기 테마" options={EDITOR_THEME_OPTIONS} value={editorThemePreference} onValueChange={changeEditorThemePreference} />
                    <MenuSeparator />
                    <EditorMenuGroup label="글자 크기" options={EDITOR_FONT_SIZES.map((size) => ({ label: String(size), value: String(size) }))} value={String(editorSettings.fontSize)} onValueChange={(value) => updateEditorSettings({ ...editorSettings, fontSize: parseEditorFontSize(value) })} />
                    <MenuSeparator />
                    <EditorMenuGroup label="줄바꿈" options={ON_OFF_OPTIONS} value={editorSettings.wordWrap} onValueChange={(value) => updateEditorSettings({ ...editorSettings, wordWrap: value === "on" ? "on" : "off" })} />
                    <MenuSeparator />
                    <EditorMenuGroup label="미니맵" options={ON_OFF_OPTIONS} value={editorSettings.minimap ? "on" : "off"} onValueChange={(value) => updateEditorSettings({ ...editorSettings, minimap: value === "on" })} />
                  </MenuPopup>
                </MenuPositioner>
              </MenuPortal>
            </MenuRoot>
          </div>
        </div>
        {selectedPath?.includes("/") ? <EditorBreadcrumbs className={css.editorBreadcrumbs()} path={selectedPath} /> : null}
        {selectedPath ? (
          <div className={css.editorHost()}>
            <div className={css.editorPanes()} data-split={isEditorSplit}>
              <ProjectMonacoEditor editorSettings={editorSettings} formatRequestId={editorFormatRequestId} path={selectedPath} priorityPaths={priorityPaths} projectKey={projectKey} readOnly={!canWriteLocalDraft} readWorkspaceText={readWorkspaceText} revealPosition={editorPositionRequest} themePreference={editorThemePreference} value={editorContent} workspaceFiles={workspace?.files} onDiagnosticsChange={setEditorDiagnostics} onChange={handlePrimaryEditorChange} />
              {splitPane}
            </div>
          </div>
        ) : (
          <div className={css.empty()}>
            <strong>편집할 파일을 선택하세요</strong>
            <p>왼쪽 파일 목록에서 고르거나 <kbd className="font-sans">{commandKeyLabel("P")}</kbd>를 눌러 이름으로 찾으세요.</p>
          </div>
        )}
      </section>
      {children}
    </div>
  );
}
