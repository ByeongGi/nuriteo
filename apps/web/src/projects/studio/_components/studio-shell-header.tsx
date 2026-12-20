"use client";

import { memo, useContext, useState } from "react";

import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { MenuItem, MenuPopup, MenuPortal, MenuPositioner, MenuRoot, MenuSeparator, MenuTrigger } from "#src/components/ui/menu.tsx";
import { PopoverPopup, PopoverPortal, PopoverPositioner, PopoverRoot, PopoverTitle, PopoverTrigger } from "#src/components/ui/popover.tsx";
import { EmbedCodeDialog } from "#src/embed/_components/embed-code-dialog.tsx";
import { editorLanguageLabel } from "@/projects/_utils/project-editor-language.ts";
import { StudioIcon, type StudioIconName } from "@/projects/studio/_components/studio-icon.tsx";
import { runtimeDot, studioBarStyles } from "@/projects/studio/_components/studio-ide-styles.ts";
import { StudioNavigationContext } from "@/projects/studio/_components/studio-navigation.ts";
import { StudioPresence } from "@/projects/studio/_components/studio-presence.tsx";
import { StudioDeployDialog } from "@/projects/studio/_components/studio-deploy-dialog.tsx";
import { StudioProjectDownloadDialog } from "@/projects/studio/_components/studio-project-download.tsx";
import { useStudioTour } from "@/projects/studio/_components/studio-tour.tsx";
import { openStudioPalette, togglePreview } from "@/projects/studio/_hooks/studio-commands.ts";
import { shortcutLabel } from "@/projects/studio/_utils/studio-shortcuts.ts";
import { studioRunState, studioSaveState, type StudioSaveState } from "@/projects/studio/_utils/studio-shell-labels.ts";
import { INITIAL_SERVER_SAVE_STATUS, type StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

const barStyles = studioBarStyles();

const SAVE_STATE_ICONS = {
  danger: "error",
  progress: "refresh",
  success: "check",
  warning: "warning"
} satisfies Record<StudioSaveState["tone"], StudioIconName>;

const SAVE_STATE_COLORS = {
  danger: "text-danger",
  progress: "text-muted-foreground",
  success: "text-success",
  warning: "text-warning"
} satisfies Record<StudioSaveState["tone"], string>;

const SAVE_STATE_BADGES = {
  danger: "danger",
  progress: "neutral",
  success: "success",
  warning: "warning"
} as const satisfies Record<StudioSaveState["tone"], string>;

const StudioSaveStatus = memo(function StudioSaveStatus({ css, hasLocalOnlyChanges, hasUnsavedEditorChange, isSaving, saveFailed, serverSaveStatus }: Readonly<{
  css: StudioShellSession["css"];
  hasLocalOnlyChanges: boolean;
  hasUnsavedEditorChange: boolean;
  isSaving: boolean;
  saveFailed: boolean;
  serverSaveStatus: string;
}>) {
  const saveState = studioSaveState({ hasLocalOnlyChanges, isSaving, saveFailed });
  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">{serverSaveStatus === INITIAL_SERVER_SAVE_STATUS ? null : serverSaveStatus}</span>
      <PopoverRoot>
        <PopoverTrigger className={css.saveState({ className: SAVE_STATE_COLORS[saveState.tone] })} title="저장 상태 자세히 보기">
          <StudioIcon name={SAVE_STATE_ICONS[saveState.tone]} />
          <span>{saveState.label}</span>
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverPositioner align="end" side="bottom">
            <PopoverPopup className="w-96">
              <PopoverTitle className="m-0">저장은 두 단계입니다</PopoverTitle>
              <ol className="m-0 mt-3 grid list-none gap-3 p-0 text-sm [&_p]:m-0 [&_p]:mt-1 [&_p]:text-xs [&_p]:leading-relaxed [&_p]:text-muted-foreground">
                <li>
                  <div className="flex items-center justify-between gap-2">
                    <strong className="font-medium">1. 로컬 초안에 적용</strong>
                    <Badge size="sm" tone={hasUnsavedEditorChange ? "warning" : "success"}>{hasUnsavedEditorChange ? "적용하는 중" : "적용됨"}</Badge>
                  </div>
                  <p>편집하면 자동으로 적용되어 미리보기에 보입니다. 이 탭에만 있으므로 새로고침하거나 탭을 닫으면 사라집니다.</p>
                </li>
                <li className="border-t border-border pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <strong className="font-medium">2. 서버에 저장</strong>
                    <Badge size="sm" tone={SAVE_STATE_BADGES[saveState.tone]}>{saveState.label}</Badge>
                  </div>
                  <p>위의 ‘서버에 저장’ 버튼이나 {shortcutLabel("saveToServer")}를 눌러야 프로젝트에 남습니다. 다음에 열면 서버에 저장한 내용이 나옵니다.</p>
                </li>
              </ol>
            </PopoverPopup>
          </PopoverPositioner>
        </PopoverPortal>
      </PopoverRoot>
    </>
  );
});

function StudioMenu({ session }: { readonly session: StudioShellSession }) {
  const {
    canWriteLocalDraft,
    css,
    embed,
    hasUnpublishedChanges,
    hasUnsavedEditorChange,
    hasWorkspace,
    isFocusMode,
    project,
    setConfirmingWorkspaceStop,
    setIsFocusMode,
    setIsShortcutSheetOpen,
    stopWorkspace,
    workspaceScope
  } = session;
  const navigation = useContext(StudioNavigationContext);
  const [isDownloadOpen, setIsDownloadOpen] = useState(false);
  const [isDeployOpen, setIsDeployOpen] = useState(false);
  const tour = useStudioTour();
  const [isEmbedDialogOpen, setIsEmbedDialogOpen] = useState(false);
  if (!hasWorkspace && !navigation) return null;
  return (
    <>
    {embed === undefined ? (
      <EmbedCodeDialog
        audience="signed-in"
        open={isEmbedDialogOpen}
        source={{ workspaceId: workspaceScope, projectId: project.id }}
        title={project.name}
        onOpenChange={setIsEmbedDialogOpen}
      />
    ) : null}
    <MenuRoot>
      <MenuTrigger className={css.menuTrigger()} aria-label="Studio 메뉴" title="Studio 메뉴"><StudioIcon name="more" /></MenuTrigger>
      <MenuPortal>
        <MenuPositioner align="end" side="bottom">
          <MenuPopup className="w-60">
            {hasWorkspace && (
              <>
                {session.layout !== "phone" && (
                  <MenuItem onClick={() => setIsFocusMode((current) => !current)}>
                    <StudioIcon name="focus" />
                    <span>{isFocusMode ? "집중 모드 끝내기" : "집중 모드"}</span>
                  </MenuItem>
                )}
                <MenuItem onClick={() => openStudioPalette(session, ">")}>
                  <StudioIcon name="command" />
                  <span>명령 팔레트</span>
                  <kbd className="font-sans text-xs text-muted-foreground">{shortcutLabel("commandPalette")}</kbd>
                </MenuItem>
                <MenuItem onClick={() => openStudioPalette(session, "")}>
                  <StudioIcon name="search" />
                  <span>파일 빨리 열기</span>
                  <kbd className="font-sans text-xs text-muted-foreground">{shortcutLabel("quickOpen")}</kbd>
                </MenuItem>
                <MenuItem onClick={() => setIsShortcutSheetOpen(true)}>
                  <StudioIcon name="keyboard" />
                  <span>키보드 단축키</span>
                  <kbd className="font-sans text-xs text-muted-foreground">?</kbd>
                </MenuItem>
                {tour ? (
                  <MenuItem onClick={() => tour.dispatch("start")}>
                    <StudioIcon name="help" />
                    <span>Studio 둘러보기</span>
                  </MenuItem>
                ) : null}
              </>
            )}
            {hasWorkspace && canWriteLocalDraft ? (
              <MenuItem onClick={() => setIsDeployOpen(true)}>
                <StudioIcon name="globe" />
                <span>배포</span>
              </MenuItem>
            ) : null}
            <MenuItem onClick={() => setIsDownloadOpen(true)}>
              <StudioIcon name="download" />
              <span>zip으로 내려받기</span>
            </MenuItem>
            {hasWorkspace && navigation ? <MenuSeparator /> : null}
            {navigation?.menuLinks}
            {embed === undefined ? (
              <MenuItem onClick={() => setIsEmbedDialogOpen(true)}>
                <StudioIcon name="external" />
                <span>임베드 코드</span>
              </MenuItem>
            ) : null}
            {hasWorkspace ? (
              <>
                <MenuSeparator />
                <MenuItem className="text-danger" onClick={() => {
                  if (hasUnpublishedChanges || hasUnsavedEditorChange) setConfirmingWorkspaceStop(true);
                  else void stopWorkspace();
                }}>
                  <StudioIcon name="power" />
                  <span>워크스페이스 종료</span>
                </MenuItem>
              </>
            ) : null}
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
    {isDownloadOpen ? <StudioProjectDownloadDialog open onOpenChange={setIsDownloadOpen} session={session} /> : null}
    {isDeployOpen ? <StudioDeployDialog open onOpenChange={setIsDeployOpen} session={session} /> : null}
    </>
  );
}

export function StudioShellHeader({ session }: { readonly session: StudioShellSession }) {
  const {
    canEditText,
    canWriteLocalDraft,
    collaboration,
    css,
    embed,
    error,
    hasIsolatedPreview,
    hasUnpublishedChanges,
    hasUnsavedEditorChange,
    hasWorkspace,
    isEditorOpen,
    isFocusMode,
    isPreviewOpen,
    isRunningPreview,
    isServerSaving,
    isStarting,
    isTerminalOpen,
    layout,
    previewRefreshFailed,
    project,
    projectEtag,
    saveToServer,
    selectFile,
    serverSaveFailure,
    serverSaveStatus,
    setIsEditorOpen,
    setIsFocusMode,
    setIsPreviewOpen,
    setIsTerminalOpen
  } = session;
  const canSave = embed?.readOnlySource !== true;
  const navigation = useContext(StudioNavigationContext);
  const runState = studioRunState({
    hasError: error !== undefined,
    hasWorkspace,
    isArchived: project.state !== "active",
    isPreviewReady: hasIsolatedPreview,
    isRunningPreview,
    isServerStopped: previewRefreshFailed,
    isStarting
  });
  return (
    <header className={barStyles.bar()}>
      {navigation?.back}
      <h1 className={barStyles.title()} id="project-ide-title" title={project.name}>{project.name}</h1>
      {navigation?.origin}
      <span className={css.runState()}>
        <span className={runtimeDot({ tone: runState.tone })} aria-hidden="true" />
        <span>{runState.label}</span>
      </span>
      {hasWorkspace && !canEditText ? <Badge size="sm" tone="warning">읽기 전용</Badge> : null}
      {hasWorkspace && canEditText && !canWriteLocalDraft ? <Badge size="sm" tone="warning" title="이 브라우저의 다른 탭이 실행과 서버 저장을 맡고 있습니다. 여기서 고친 내용은 공동 편집으로 그 탭에 반영됩니다.">공동 편집만</Badge> : null}
      {hasWorkspace && canWriteLocalDraft ? <span className="sr-only">편집 가능</span> : null}
      <div className={css.headerActions()}>
        {hasWorkspace && (
          <>
            <StudioPresence snapshot={collaboration.snapshot} onFollow={(path) => selectFile(path, undefined, "activate")} />
            {canSave ? <StudioSaveStatus css={css} hasLocalOnlyChanges={hasUnpublishedChanges || hasUnsavedEditorChange} hasUnsavedEditorChange={hasUnsavedEditorChange} isSaving={isServerSaving} saveFailed={serverSaveFailure !== undefined} serverSaveStatus={serverSaveStatus} /> : <Badge size="sm" tone="neutral">저장되지 않는 사본</Badge>}
            {/* A phone switches panes with the bottom tab bar instead of these toggles. */}
            {layout !== "phone" && (
              <>
                {embed !== undefined && !isFocusMode ? (
                  <Button className={css.panelToggle()} type="button" size="sm" variant="ghost" aria-label="편집기" aria-pressed={isEditorOpen} title="편집기" onClick={() => {
                    setIsEditorOpen((current) => !current);
                    if (isEditorOpen && !isPreviewOpen) setIsPreviewOpen(true);
                  }}><StudioIcon name="files" /><span className="max-[60rem]:hidden">편집기</span></Button>
                ) : null}
                {isFocusMode ? (
                  <Button className={css.panelToggle()} type="button" size="sm" onClick={() => setIsFocusMode(false)}><StudioIcon name="focus" />집중 모드 끝내기</Button>
                ) : (
                  <Button className={css.panelToggle()} type="button" size="sm" variant="ghost" aria-label="미리보기 패널" aria-pressed={isPreviewOpen} title={`미리보기 패널 (${shortcutLabel("togglePreview")})`} onClick={() => togglePreview(session)}><StudioIcon name="panelRight" /><span className="max-[60rem]:hidden">미리보기</span></Button>
                )}
                <Button className={css.panelToggle()} type="button" size="sm" variant="ghost" aria-label="하단 패널" aria-pressed={isTerminalOpen} title={`하단 패널 (${shortcutLabel("toggleTerminal")})`} onClick={() => setIsTerminalOpen((current) => !current)}><StudioIcon name="panelBottom" /><span className="max-[60rem]:hidden">하단 패널</span></Button>
              </>
            )}
            {canSave && <Button className={css.saveButton()} aria-label="서버에 저장" data-studio-tour="save" type="button" size="sm" variant="primary" disabled={isServerSaving || !projectEtag || !canWriteLocalDraft} onClick={() => void saveToServer()}>{isServerSaving ? "저장 중…" : "서버에 저장"}<kbd className="max-[48rem]:hidden">{shortcutLabel("saveToServer")}</kbd></Button>}
          </>
        )}
        <StudioMenu session={session} />
      </div>
    </header>
  );
}

export function StudioStatusBar({ session }: { readonly session: StudioShellSession }) {
  const {
    activeBufferDirty,
    canWriteLocalDraft,
    css,
    editorContent,
    editorLineCount,
    editorStatus,
    isSaving,
    saveSelectedFile,
    selectedPath
  } = session;
  return (
    <footer className={css.status()}>
      <span className={css.statusDraft()}>
        {activeBufferDirty ? <span className={css.dirtyMark()} aria-hidden="true" /> : null}
        <span className="truncate">{editorStatus}</span>
      </span>
      {selectedPath ? <span className={css.statusFile()}>{editorLanguageLabel(selectedPath)} · {editorLineCount}줄 · {editorContent.length}자 · UTF-8</span> : null}
      <Button className={css.statusAction()} aria-label="로컬 초안에 적용" title="편집 중인 파일을 이 탭의 미리보기에 바로 반영합니다. 서버에는 저장하지 않습니다." type="button" size="sm" disabled={!selectedPath || isSaving || !canWriteLocalDraft} onClick={() => void saveSelectedFile()}>{isSaving ? "적용 중…" : "로컬 초안에 적용"}</Button>
    </footer>
  );
}
