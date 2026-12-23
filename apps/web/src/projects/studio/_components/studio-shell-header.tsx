"use client";

import { memo, useContext, useState } from "react";

import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import {
  MenuItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRoot,
  MenuSeparator,
  MenuTrigger
} from "#src/components/ui/menu.tsx";
import {
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverRoot,
  PopoverTitle,
  PopoverTrigger
} from "#src/components/ui/popover.tsx";
import { EmbedCodeDialog } from "#src/embed/_components/embed-code-dialog.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { editorLanguageLabel } from "@/projects/_utils/project-editor-language.ts";
import { StudioIcon, type StudioIconName } from "@/projects/studio/_components/studio-icon.tsx";
import { runtimeDot, studioBarStyles } from "@/projects/studio/_components/studio-ide-styles.ts";
import { StudioNavigationContext } from "@/projects/studio/_components/studio-navigation.ts";
import { StudioPresence } from "@/projects/studio/_components/studio-presence.tsx";
import { StudioDeployDialog } from "@/projects/studio/_components/studio-deploy-dialog.tsx";
import { StudioPackageCacheDialog } from "@/projects/studio/_components/studio-package-cache.tsx";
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

const StudioSaveStatus = memo(function StudioSaveStatus({
  css,
  hasLocalOnlyChanges,
  hasUnsavedEditorChange,
  isSaving,
  saveFailed,
  serverSaveStatus
}: Readonly<{
  css: StudioShellSession["css"];
  hasLocalOnlyChanges: boolean;
  hasUnsavedEditorChange: boolean;
  isSaving: boolean;
  saveFailed: boolean;
  serverSaveStatus: string;
}>) {
  const t = useMessages();
  const h = t.studio.header;
  const saveState = studioSaveState({ hasLocalOnlyChanges, isSaving, saveFailed }, t);
  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">
        {serverSaveStatus === INITIAL_SERVER_SAVE_STATUS ? null : serverSaveStatus}
      </span>
      <PopoverRoot>
        <PopoverTrigger
          className={css.saveState({ className: SAVE_STATE_COLORS[saveState.tone] })}
          title={h.saveDetails}
        >
          <StudioIcon name={SAVE_STATE_ICONS[saveState.tone]} />
          <span>{saveState.label}</span>
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverPositioner align="end" side="bottom">
            <PopoverPopup className="w-96">
              <PopoverTitle className="m-0">{h.saveStepsTitle}</PopoverTitle>
              <ol className="m-0 mt-3 grid list-none gap-3 p-0 text-sm [&_p]:m-0 [&_p]:mt-1 [&_p]:text-xs [&_p]:leading-relaxed [&_p]:text-muted-foreground">
                <li>
                  <div className="flex items-center justify-between gap-2">
                    <strong className="font-medium">{h.stepLocalTitle}</strong>
                    <Badge size="sm" tone={hasUnsavedEditorChange ? "warning" : "success"}>
                      {hasUnsavedEditorChange ? h.stepLocalApplying : h.stepLocalApplied}
                    </Badge>
                  </div>
                  <p>{h.stepLocalDescription}</p>
                </li>
                <li className="border-t border-border pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <strong className="font-medium">{h.stepServerTitle}</strong>
                    <Badge size="sm" tone={SAVE_STATE_BADGES[saveState.tone]}>
                      {saveState.label}
                    </Badge>
                  </div>
                  <p>{formatMessage(h.stepServerDescription, { shortcut: shortcutLabel("saveToServer") })}</p>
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
  const [isPackageCacheOpen, setIsPackageCacheOpen] = useState(false);
  const tour = useStudioTour();
  const [isEmbedDialogOpen, setIsEmbedDialogOpen] = useState(false);
  const t = useMessages();
  const kernel = session.virtualKernel === undefined ? undefined : session.kernel;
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
        <MenuTrigger className={css.menuTrigger()} aria-label={t.studio.menu.label} title={t.studio.menu.label}>
          <StudioIcon name="more" />
        </MenuTrigger>
        <MenuPortal>
          <MenuPositioner align="end" side="bottom">
            <MenuPopup className="w-60">
              {hasWorkspace && (
                <>
                  {session.layout !== "phone" && (
                    <MenuItem onClick={() => setIsFocusMode((current) => !current)}>
                      <StudioIcon name="focus" />
                      <span>{isFocusMode ? t.studio.menu.exitFocusMode : t.studio.menu.focusMode}</span>
                    </MenuItem>
                  )}
                  <MenuItem onClick={() => openStudioPalette(session, ">")}>
                    <StudioIcon name="command" />
                    <span>{t.studio.menu.commandPalette}</span>
                    <kbd className="font-sans text-xs text-muted-foreground">{shortcutLabel("commandPalette")}</kbd>
                  </MenuItem>
                  <MenuItem onClick={() => openStudioPalette(session, "")}>
                    <StudioIcon name="search" />
                    <span>{t.studio.menu.quickOpen}</span>
                    <kbd className="font-sans text-xs text-muted-foreground">{shortcutLabel("quickOpen")}</kbd>
                  </MenuItem>
                  <MenuItem onClick={() => setIsShortcutSheetOpen(true)}>
                    <StudioIcon name="keyboard" />
                    <span>{t.studio.menu.keyboardShortcuts}</span>
                    <kbd className="font-sans text-xs text-muted-foreground">?</kbd>
                  </MenuItem>
                  {tour ? (
                    <MenuItem onClick={() => tour.dispatch("start")}>
                      <StudioIcon name="help" />
                      <span>{t.studio.menu.tour}</span>
                    </MenuItem>
                  ) : null}
                </>
              )}
              {hasWorkspace && canWriteLocalDraft ? (
                <MenuItem onClick={() => setIsDeployOpen(true)}>
                  <StudioIcon name="globe" />
                  <span>{t.studioFeatures.deploy.menu}</span>
                </MenuItem>
              ) : null}
              <MenuItem onClick={() => setIsDownloadOpen(true)}>
                <StudioIcon name="download" />
                <span>{t.studio.menu.downloadZip}</span>
              </MenuItem>
              {hasWorkspace && kernel !== undefined ? (
                <MenuItem onClick={() => setIsPackageCacheOpen(true)}>
                  <StudioIcon name="clear" />
                  <span>{t.studioFeatures.packageCache.menu}</span>
                </MenuItem>
              ) : null}
              {hasWorkspace && navigation ? <MenuSeparator /> : null}
              {navigation?.menuLinks}
              {embed === undefined ? (
                <MenuItem onClick={() => setIsEmbedDialogOpen(true)}>
                  <StudioIcon name="external" />
                  <span>{t.embed.entry.embedCode}</span>
                </MenuItem>
              ) : null}
              {hasWorkspace ? (
                <>
                  <MenuSeparator />
                  <MenuItem
                    className="text-danger"
                    onClick={() => {
                      if (hasUnpublishedChanges || hasUnsavedEditorChange) setConfirmingWorkspaceStop(true);
                      else void stopWorkspace();
                    }}
                  >
                    <StudioIcon name="power" />
                    <span>{t.studio.menu.stopWorkspace}</span>
                  </MenuItem>
                </>
              ) : null}
            </MenuPopup>
          </MenuPositioner>
        </MenuPortal>
      </MenuRoot>
      {isDownloadOpen ? <StudioProjectDownloadDialog open onOpenChange={setIsDownloadOpen} session={session} /> : null}
      {isDeployOpen ? <StudioDeployDialog open onOpenChange={setIsDeployOpen} session={session} /> : null}
      {isPackageCacheOpen && kernel !== undefined ? (
        <StudioPackageCacheDialog kernel={kernel} open onOpenChange={setIsPackageCacheOpen} session={session} />
      ) : null}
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
  const t = useMessages();
  const h = t.studio.header;
  const runState = studioRunState(
    {
      hasError: error !== undefined,
      hasWorkspace,
      isArchived: project.state !== "active",
      isPreviewReady: hasIsolatedPreview,
      isRunningPreview,
      isServerStopped: previewRefreshFailed,
      isStarting
    },
    t
  );
  return (
    <header className={barStyles.bar()}>
      {navigation?.back}
      <h1 className={barStyles.title()} id="project-ide-title" title={project.name}>
        {project.name}
      </h1>
      {navigation?.origin}
      <span className={css.runState()}>
        <span className={runtimeDot({ tone: runState.tone })} aria-hidden="true" />
        <span>{runState.label}</span>
      </span>
      {hasWorkspace && !canEditText ? (
        <Badge size="sm" tone="warning">
          {h.readOnly}
        </Badge>
      ) : null}
      {hasWorkspace && canEditText && !canWriteLocalDraft ? (
        <Badge size="sm" tone="warning" title={h.collaborateOnlyTitle}>
          {h.collaborateOnly}
        </Badge>
      ) : null}
      {hasWorkspace && canWriteLocalDraft ? <span className="sr-only">{h.editable}</span> : null}
      <div className={css.headerActions()}>
        {hasWorkspace && (
          <>
            <StudioPresence
              snapshot={collaboration.snapshot}
              onFollow={(path) => selectFile(path, undefined, "activate")}
            />
            {canSave ? (
              <StudioSaveStatus
                css={css}
                hasLocalOnlyChanges={hasUnpublishedChanges || hasUnsavedEditorChange}
                hasUnsavedEditorChange={hasUnsavedEditorChange}
                isSaving={isServerSaving}
                saveFailed={serverSaveFailure !== undefined}
                serverSaveStatus={serverSaveStatus}
              />
            ) : (
              <Badge size="sm" tone="neutral">
                {t.embed.entry.unsavedCopy}
              </Badge>
            )}
            {/* A phone switches panes with the bottom tab bar instead of these toggles. */}
            {layout !== "phone" && (
              <>
                {embed !== undefined && !isFocusMode ? (
                  <Button
                    className={css.panelToggle()}
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={t.embed.entry.editor}
                    aria-pressed={isEditorOpen}
                    title={t.embed.entry.editor}
                    onClick={() => {
                      setIsEditorOpen((current) => !current);
                      if (isEditorOpen && !isPreviewOpen) setIsPreviewOpen(true);
                    }}
                  >
                    <StudioIcon name="files" />
                    <span className="max-[60rem]:hidden">{t.embed.entry.editor}</span>
                  </Button>
                ) : null}
                {isFocusMode ? (
                  <Button className={css.panelToggle()} type="button" size="sm" onClick={() => setIsFocusMode(false)}>
                    <StudioIcon name="focus" />
                    {h.exitFocus}
                  </Button>
                ) : (
                  <Button
                    className={css.panelToggle()}
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={h.previewPanel}
                    aria-pressed={isPreviewOpen}
                    title={formatMessage(h.previewPanelTitle, { shortcut: shortcutLabel("togglePreview") })}
                    onClick={() => togglePreview(session)}
                  >
                    <StudioIcon name="panelRight" />
                    <span className="max-[60rem]:hidden">{h.preview}</span>
                  </Button>
                )}
                <Button
                  className={css.panelToggle()}
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={h.bottomPanel}
                  aria-pressed={isTerminalOpen}
                  title={formatMessage(h.bottomPanelTitle, { shortcut: shortcutLabel("toggleTerminal") })}
                  onClick={() => setIsTerminalOpen((current) => !current)}
                >
                  <StudioIcon name="panelBottom" />
                  <span className="max-[60rem]:hidden">{h.bottomPanel}</span>
                </Button>
              </>
            )}
            {canSave && (
              <Button
                className={css.saveButton()}
                aria-label={h.saveToServer}
                data-studio-tour="save"
                type="button"
                size="sm"
                variant="primary"
                disabled={isServerSaving || !projectEtag || !canWriteLocalDraft}
                onClick={() => void saveToServer()}
              >
                {isServerSaving ? h.saving : h.saveToServer}
                <kbd className="max-[48rem]:hidden">{shortcutLabel("saveToServer")}</kbd>
              </Button>
            )}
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
  const t = useMessages();
  return (
    <footer className={css.status()}>
      <span className={css.statusDraft()}>
        {activeBufferDirty ? <span className={css.dirtyMark()} aria-hidden="true" /> : null}
        <span className="truncate">{editorStatus}</span>
      </span>
      {selectedPath ? (
        <span className={css.statusFile()}>
          {formatMessage(t.studio.status.fileSummary, {
            characters: editorContent.length,
            language: editorLanguageLabel(selectedPath, t),
            lines: editorLineCount
          })}
        </span>
      ) : null}
      <Button
        className={css.statusAction()}
        aria-label={t.studio.status.applyLocal}
        title={t.studio.status.applyLocalTitle}
        type="button"
        size="sm"
        disabled={!selectedPath || isSaving || !canWriteLocalDraft}
        onClick={() => void saveSelectedFile()}
      >
        {isSaving ? t.studio.status.applying : t.studio.status.applyLocal}
      </Button>
    </footer>
  );
}
