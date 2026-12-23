import { EDITOR_FONT_SIZES } from "@/projects/_utils/project-editor-settings.ts";
import { editorThemeOptions } from "@/projects/_utils/project-editor-theme.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";
import {
  PREVIEW_DEVICE_PRESETS,
  PREVIEW_ZOOMS,
  previewDeviceLabel,
  previewZoomLabel,
  rotatePreviewViewport,
  selectPreviewDevice,
  togglePreviewDeviceMode
} from "@/projects/studio/_utils/preview-viewport.ts";
import type { EditorShortcutId, StudioShortcutId } from "@/projects/studio/_utils/studio-shortcuts.ts";
import { FILE_LIST_BATCH_SIZE, type StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import { isPhoneHiddenCommand, phonePaneForCommand } from "@/projects/studio/_utils/studio-layout.ts";

/** A palette section heading, already in the reader's language. */
export type StudioCommandGroup = string;

interface StudioCommandBase {
  /** Why the command cannot run now; such commands stay listed but dimmed. */
  readonly disabledReason?: string | undefined;
  readonly group: StudioCommandGroup;
  readonly id: string;
  /** Extra words the palette matches, such as English names. */
  readonly keywords?: string;
  readonly label: string;
  readonly shortcut?: EditorShortcutId | StudioShortcutId;
}

export interface StudioActionCommand extends StudioCommandBase {
  readonly kind: "action";
  readonly run: () => void;
}

/** Navigation renders as a plain link (a full page load, as Studio needs), so the unsaved-changes guard can ask first. */
export interface StudioLinkCommand extends StudioCommandBase {
  readonly href: string;
  readonly kind: "link";
}

export type StudioCommand = StudioActionCommand | StudioLinkCommand;

export interface StudioNavigationLink {
  readonly href: string;
  readonly label: string;
}

/** Opens the palette on files (`""`) or on commands (`">"`). */
export function openStudioPalette(session: StudioShellSession, prefix: "" | ">"): void {
  session.setQuickOpenQuery(prefix);
  session.setQuickOpenIndex(0);
  session.setIsShortcutSheetOpen(false);
  session.setIsQuickOpenOpen(true);
}

function showSidebarPanel(session: StudioShellSession, panel: "files" | "search"): void {
  session.setSidebarPanel(panel);
  session.setIsSidebarOpen(true);
  session.setIsFocusMode(false);
  session.setFileListLimit(FILE_LIST_BATCH_SIZE);
  if (panel === "search") globalThis.requestAnimationFrame(() => session.fileSearchRef.current?.focus());
}

function showBottomPanel(
  session: StudioShellSession,
  panel: "console" | "ports" | "problems" | "processes" | "terminal"
): void {
  session.setBottomPanel(panel);
  session.setIsTerminalOpen(true);
}

/** Why "서버에 저장" cannot run: a read-only Project, or an embed of a copy that is never saved. */
function saveDisabledReason(session: StudioShellSession, c: Messages["studioSession"]["commands"]): string | undefined {
  if (session.embed?.readOnlySource) return c.embedNotSaved;
  return session.canWriteLocalDraft && session.projectEtag !== undefined ? undefined : c.readOnly;
}

/** Closing the preview while an embed hides the editor would leave nothing on screen. */
export function togglePreview(
  session: Pick<StudioShellSession, "isEditorOpen" | "isPreviewOpen" | "setIsEditorOpen" | "setIsPreviewOpen">
): void {
  if (session.isPreviewOpen && !session.isEditorOpen) session.setIsEditorOpen(true);
  session.setIsPreviewOpen((current) => !current);
}

/**
 * Every Studio command, wired to the shell's existing actions. The palette lists them and the
 * keyboard handler runs the one whose `shortcut` was pressed, so a key and its palette entry
 * always do the same thing.
 */
export function studioCommands(
  session: StudioShellSession,
  navigationLinks: readonly StudioNavigationLink[] = [],
  t: Pick<Messages, "projectPanels" | "studioSession"> = ko
): readonly StudioCommand[] {
  const c = t.studioSession.commands;
  const g = t.studioSession.commandGroups;
  const {
    canWriteLocalDraft,
    editorSettings,
    hasIsolatedPreview,
    isEditorSplit,
    isFocusMode,
    isPreviewOpen,
    isRunningPreview,
    isSidebarOpen,
    isTerminalOpen,
    kernelPreview,
    previewViewport,
    runtime,
    selectedPath
  } = session;
  const fileDisabled = selectedPath === undefined ? c.needsFile : undefined;
  const writeDisabled = canWriteLocalDraft ? fileDisabled : c.readOnly;
  const runningPorts =
    kernelPreview === undefined
      ? runtime.ports.filter((port) => port.status === "running").map((port) => port.port)
      : kernelPreview.ports;
  const commands: StudioCommand[] = [
    {
      group: g.file,
      id: "file.quickOpen",
      keywords: "go to file open",
      kind: "action",
      label: c.quickOpen,
      run: () => openStudioPalette(session, ""),
      shortcut: "quickOpen"
    },
    {
      disabledReason: canWriteLocalDraft ? undefined : c.readOnly,
      group: g.file,
      id: "file.new",
      keywords: "new file create",
      kind: "action",
      label: c.newFile,
      run: () => session.beginCreate()
    },
    {
      disabledReason: canWriteLocalDraft ? undefined : c.readOnly,
      group: g.file,
      id: "file.newFolder",
      keywords: "new folder directory",
      kind: "action",
      label: c.newFolder,
      run: () => session.beginCreateDirectory()
    },
    {
      disabledReason: writeDisabled,
      group: g.file,
      id: "file.rename",
      keywords: "rename",
      kind: "action",
      label: c.rename,
      run: () => session.beginFileOperation("rename")
    },
    {
      disabledReason: writeDisabled,
      group: g.file,
      id: "file.delete",
      keywords: "delete remove",
      kind: "action",
      label: c.delete,
      run: () => {
        session.setPendingDeletePath(selectedPath);
        session.setConfirmingFileDelete(true);
      }
    },
    {
      disabledReason: writeDisabled,
      group: g.file,
      id: "file.saveDraft",
      keywords: "save local draft apply",
      kind: "action",
      label: c.saveDraft,
      run: session.saveSelectedFile
    },
    {
      disabledReason: saveDisabledReason(session, c),
      group: g.file,
      id: "file.saveServer",
      keywords: "save server commit",
      kind: "action",
      label: c.saveServer,
      run: () => void session.saveToServer(),
      shortcut: "saveToServer"
    },
    {
      disabledReason: fileDisabled,
      group: g.file,
      id: "file.close",
      keywords: "close tab",
      kind: "action",
      label: c.closeTab,
      run: () => {
        if (selectedPath !== undefined) session.closeFile(selectedPath);
      }
    },
    {
      disabledReason: session.openPaths.length === 0 ? c.needsFile : undefined,
      group: g.file,
      id: "file.closeSaved",
      keywords: "close saved tabs",
      kind: "action",
      label: c.closeSaved,
      run: session.closeSavedFiles
    },
    {
      disabledReason: session.openPaths.length === 0 ? c.needsFile : undefined,
      group: g.file,
      id: "file.closeAll",
      keywords: "close all tabs",
      kind: "action",
      label: c.closeAll,
      run: session.closeAllFiles
    },

    {
      disabledReason: writeDisabled,
      group: g.editor,
      id: "editor.format",
      keywords: "format document prettier",
      kind: "action",
      label: c.format,
      run: () => session.setEditorFormatRequestId(Date.now()),
      shortcut: "formatDocument"
    },
    {
      disabledReason: fileDisabled,
      group: g.editor,
      id: "editor.split",
      keywords: "split editor",
      kind: "action",
      label: isEditorSplit ? c.splitClose : c.split,
      run: session.toggleSplit,
      shortcut: "toggleSplit"
    },
    ...editorThemeOptions(t).map((option): StudioCommand => ({
      group: g.editor,
      id: `editor.theme.${option.value}`,
      keywords: "theme color dark light",
      kind: "action",
      label: formatMessage(c.editorTheme, { theme: option.label }),
      run: () => session.changeEditorThemePreference(option.value)
    })),
    {
      group: g.editor,
      id: "editor.wordWrap",
      keywords: "word wrap",
      kind: "action",
      label: editorSettings.wordWrap === "on" ? c.wordWrapOff : c.wordWrapOn,
      run: () =>
        session.updateEditorSettings({ ...editorSettings, wordWrap: editorSettings.wordWrap === "on" ? "off" : "on" })
    },
    {
      group: g.editor,
      id: "editor.minimap",
      keywords: "minimap",
      kind: "action",
      label: editorSettings.minimap ? c.minimapOff : c.minimapOn,
      run: () => session.updateEditorSettings({ ...editorSettings, minimap: !editorSettings.minimap })
    },
    ...EDITOR_FONT_SIZES.map((fontSize): StudioCommand => ({
      group: g.editor,
      id: `editor.fontSize.${fontSize}`,
      keywords: "font size zoom",
      kind: "action",
      label: formatMessage(c.fontSize, { size: fontSize }),
      run: () => session.updateEditorSettings({ ...editorSettings, fontSize })
    })),

    {
      group: g.view,
      id: "view.sidebar",
      keywords: "toggle sidebar explorer",
      kind: "action",
      label: isSidebarOpen ? c.sidebarClose : c.sidebarOpen,
      run: () => session.setIsSidebarOpen((current) => !current),
      shortcut: "toggleSidebar"
    },
    {
      group: g.view,
      id: "view.explorer",
      keywords: "explorer files",
      kind: "action",
      label: c.explorer,
      run: () => showSidebarPanel(session, "files"),
      shortcut: "showExplorer"
    },
    {
      group: g.view,
      id: "view.search",
      keywords: "search find in files",
      kind: "action",
      label: c.search,
      run: () => showSidebarPanel(session, "search"),
      shortcut: "showSearch"
    },
    {
      group: g.view,
      id: "view.preview",
      keywords: "toggle preview",
      kind: "action",
      label: isPreviewOpen ? c.previewClose : c.previewOpen,
      run: () => togglePreview(session),
      shortcut: "togglePreview"
    },
    {
      group: g.view,
      id: "view.bottomPanel",
      keywords: "toggle terminal panel",
      kind: "action",
      label: isTerminalOpen ? c.bottomClose : c.bottomOpen,
      run: () => {
        session.setBottomPanel("terminal");
        session.setIsTerminalOpen((current) => !current);
      },
      shortcut: "toggleTerminal"
    },
    {
      group: g.view,
      id: "view.problems",
      keywords: "problems diagnostics errors",
      kind: "action",
      label: c.problems,
      run: () => showBottomPanel(session, "problems")
    },
    {
      group: g.view,
      id: "view.console",
      keywords: "console log",
      kind: "action",
      label: c.console,
      run: () => showBottomPanel(session, "console")
    },
    {
      group: g.view,
      id: "view.ports",
      keywords: "ports",
      kind: "action",
      label: c.ports,
      run: () => showBottomPanel(session, "ports")
    },
    {
      group: g.view,
      id: "view.focus",
      keywords: "focus zen mode",
      kind: "action",
      label: isFocusMode ? c.focusExit : c.focus,
      run: () => session.setIsFocusMode((current) => !current)
    },

    {
      group: g.terminal,
      id: "terminal.new",
      keywords: "new terminal shell",
      kind: "action",
      label: c.terminalNew,
      run: () => {
        session.terminal.create();
        showBottomPanel(session, "terminal");
      }
    },
    {
      group: g.terminal,
      id: "terminal.show",
      keywords: "terminal",
      kind: "action",
      label: c.terminalShow,
      run: () => showBottomPanel(session, "terminal")
    },
    {
      group: g.terminal,
      id: "terminal.clear",
      keywords: "clear terminal",
      kind: "action",
      label: c.terminalClear,
      run: () => session.terminal.clear()
    },

    isRunningPreview
      ? {
          group: g.run,
          id: "run.cancel",
          keywords: "cancel stop",
          kind: "action",
          label: c.runCancel,
          run: session.cancelRunningPreview
        }
      : {
          group: g.run,
          id: "run.start",
          keywords: "run dev server start npm",
          kind: "action",
          label: c.runStart,
          run: () => void session.runPreview()
        },
    ...runningPorts.map((port): StudioCommand => ({
      group: g.run,
      id: `run.stop.${port}`,
      keywords: "stop dev server kill",
      kind: "action",
      label: formatMessage(c.runStop, { port }),
      run: () => void session.stopPreviewPort(port)
    })),
    {
      disabledReason: hasIsolatedPreview ? undefined : c.previewNotRunning,
      group: g.run,
      id: "run.refresh",
      keywords: "reload refresh preview",
      kind: "action",
      label: c.refresh,
      run: session.refreshPreview
    },
    {
      disabledReason: hasIsolatedPreview ? undefined : c.previewNotRunning,
      group: g.run,
      id: "run.openWindow",
      keywords: "open new tab window",
      kind: "action",
      label: c.openWindow,
      run: session.openPreviewWindow
    },

    {
      group: g.viewport,
      id: "viewport.toggle",
      keywords: "responsive device mode",
      kind: "action",
      label: previewViewport.device === "fit" ? c.viewportDevice : c.viewportFit,
      run: () => {
        session.setIsPreviewOpen(true);
        session.setPreviewViewport(togglePreviewDeviceMode);
      }
    },
    ...PREVIEW_DEVICE_PRESETS.map((preset): StudioCommand => ({
      group: g.viewport,
      id: `viewport.${preset.id}`,
      keywords: `responsive device ${preset.id}`,
      kind: "action",
      label: formatMessage(c.viewportPreset, {
        device: previewDeviceLabel(preset.id, t),
        size: `${preset.width}×${preset.height}`
      }),
      run: () => {
        session.setIsPreviewOpen(true);
        session.setPreviewViewport((current) => selectPreviewDevice(current, preset.id));
      }
    })),
    {
      disabledReason: previewViewport.device === "fit" ? c.rotateNeedsDevice : undefined,
      group: g.viewport,
      id: "viewport.rotate",
      keywords: "rotate landscape portrait",
      kind: "action",
      label: c.viewportRotate,
      run: () => session.setPreviewViewport(rotatePreviewViewport)
    },
    ...PREVIEW_ZOOMS.map((zoom): StudioCommand => ({
      disabledReason: previewViewport.device === "fit" ? c.zoomNeedsDevice : undefined,
      group: g.viewport,
      id: `viewport.zoom.${zoom}`,
      keywords: "zoom scale",
      kind: "action",
      label: formatMessage(c.viewportZoom, { zoom: previewZoomLabel(zoom, t) }),
      run: () => session.setPreviewViewport((current) => ({ ...current, zoom }))
    })),

    ...navigationLinks.map((link, index): StudioCommand => ({
      group: g.navigate,
      href: link.href,
      id: `navigate.${index}`,
      keywords: "go navigate",
      kind: "link",
      label: link.label
    })),
    {
      group: g.help,
      id: "help.shortcuts",
      keywords: "keyboard shortcuts keybindings help",
      kind: "action",
      label: c.shortcuts,
      run: () => {
        session.setIsQuickOpenOpen(false);
        session.setIsShortcutSheetOpen(true);
      },
      shortcut: "shortcuts"
    }
  ];
  return session.layout === "phone" ? phoneCommands(session, commands) : commands;
}

/** On a phone, drops commands for desktop panes and shows the pane where a command's result appears. */
function phoneCommands(session: StudioShellSession, commands: readonly StudioCommand[]): readonly StudioCommand[] {
  return commands
    .filter((command) => !isPhoneHiddenCommand(command.id))
    .map((command) => {
      const pane = phonePaneForCommand(command.id);
      if (command.kind !== "action" || pane === undefined) return command;
      return {
        ...command,
        run: () => {
          command.run();
          session.showMobilePane(pane);
        }
      };
    });
}

/** The command a Studio shortcut runs; the palette itself has its own entry points. */
export function commandForShortcut(
  commands: readonly StudioCommand[],
  shortcut: StudioShortcutId
): StudioActionCommand | undefined {
  const command = commands.find((candidate) => candidate.shortcut === shortcut);
  return command?.kind === "action" ? command : undefined;
}
