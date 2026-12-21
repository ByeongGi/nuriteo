import { EDITOR_FONT_SIZES } from "@/projects/_utils/project-editor-settings.ts";
import { EDITOR_THEME_OPTIONS } from "@/projects/_utils/project-editor-theme.ts";
import { PREVIEW_DEVICE_PRESETS, PREVIEW_ZOOMS, previewZoomLabel, rotatePreviewViewport, selectPreviewDevice, togglePreviewDeviceMode } from "@/projects/studio/_utils/preview-viewport.ts";
import type { EditorShortcutId, StudioShortcutId } from "@/projects/studio/_utils/studio-shortcuts.ts";
import { FILE_LIST_BATCH_SIZE, type StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import { isPhoneHiddenCommand, phonePaneForCommand } from "@/projects/studio/_utils/studio-layout.ts";

export type StudioCommandGroup = "파일" | "편집기" | "보기" | "터미널" | "실행" | "미리보기 크기" | "이동" | "도움말";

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

const NEEDS_FILE = "열린 파일이 없습니다";
const READ_ONLY = "읽기 전용입니다";
const NOT_SAVED = "이 임베드는 저장되지 않는 사본입니다";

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

function showBottomPanel(session: StudioShellSession, panel: "console" | "ports" | "problems" | "processes" | "terminal"): void {
  session.setBottomPanel(panel);
  session.setIsTerminalOpen(true);
}

/** Why "서버에 저장" cannot run: a read-only Project, or an embed of a copy that is never saved. */
function saveDisabledReason(session: StudioShellSession): string | undefined {
  if (session.embed?.readOnlySource) return NOT_SAVED;
  return session.canWriteLocalDraft && session.projectEtag !== undefined ? undefined : READ_ONLY;
}

/** Closing the preview while an embed hides the editor would leave nothing on screen. */
export function togglePreview(session: Pick<StudioShellSession, "isEditorOpen" | "isPreviewOpen" | "setIsEditorOpen" | "setIsPreviewOpen">): void {
  if (session.isPreviewOpen && !session.isEditorOpen) session.setIsEditorOpen(true);
  session.setIsPreviewOpen((current) => !current);
}

/**
 * Every Studio command, wired to the shell's existing actions. The palette lists them and the
 * keyboard handler runs the one whose `shortcut` was pressed, so a key and its palette entry
 * always do the same thing.
 */
export function studioCommands(session: StudioShellSession, navigationLinks: readonly StudioNavigationLink[] = []): readonly StudioCommand[] {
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
  const fileDisabled = selectedPath === undefined ? NEEDS_FILE : undefined;
  const writeDisabled = canWriteLocalDraft ? fileDisabled : READ_ONLY;
  const runningPorts = kernelPreview === undefined
    ? runtime.ports.filter((port) => port.status === "running").map((port) => port.port)
    : kernelPreview.ports;
  const commands: StudioCommand[] = [
    { group: "파일", id: "file.quickOpen", keywords: "go to file open", kind: "action", label: "파일 빨리 열기", run: () => openStudioPalette(session, ""), shortcut: "quickOpen" },
    { disabledReason: canWriteLocalDraft ? undefined : READ_ONLY, group: "파일", id: "file.new", keywords: "new file create", kind: "action", label: "새 파일", run: () => session.beginCreate() },
    { disabledReason: canWriteLocalDraft ? undefined : READ_ONLY, group: "파일", id: "file.newFolder", keywords: "new folder directory", kind: "action", label: "새 폴더", run: () => session.beginCreateDirectory() },
    { disabledReason: writeDisabled, group: "파일", id: "file.rename", keywords: "rename", kind: "action", label: "선택한 파일 이름 변경", run: () => session.beginFileOperation("rename") },
    { disabledReason: writeDisabled, group: "파일", id: "file.delete", keywords: "delete remove", kind: "action", label: "선택한 파일 삭제", run: () => { session.setPendingDeletePath(selectedPath); session.setConfirmingFileDelete(true); } },
    { disabledReason: writeDisabled, group: "파일", id: "file.saveDraft", keywords: "save local draft apply", kind: "action", label: "로컬 초안에 적용", run: session.saveSelectedFile },
    { disabledReason: saveDisabledReason(session), group: "파일", id: "file.saveServer", keywords: "save server commit", kind: "action", label: "서버에 저장", run: () => void session.saveToServer(), shortcut: "saveToServer" },
    { disabledReason: fileDisabled, group: "파일", id: "file.close", keywords: "close tab", kind: "action", label: "현재 탭 닫기", run: () => { if (selectedPath !== undefined) session.closeFile(selectedPath); } },
    { disabledReason: session.openPaths.length === 0 ? NEEDS_FILE : undefined, group: "파일", id: "file.closeSaved", keywords: "close saved tabs", kind: "action", label: "변경 없는 탭 닫기", run: session.closeSavedFiles },
    { disabledReason: session.openPaths.length === 0 ? NEEDS_FILE : undefined, group: "파일", id: "file.closeAll", keywords: "close all tabs", kind: "action", label: "모든 탭 닫기", run: session.closeAllFiles },

    { disabledReason: writeDisabled, group: "편집기", id: "editor.format", keywords: "format document prettier", kind: "action", label: "문서 서식 정리", run: () => session.setEditorFormatRequestId(Date.now()), shortcut: "formatDocument" },
    { disabledReason: fileDisabled, group: "편집기", id: "editor.split", keywords: "split editor", kind: "action", label: isEditorSplit ? "편집기 분할 닫기" : "편집기 분할", run: session.toggleSplit, shortcut: "toggleSplit" },
    ...EDITOR_THEME_OPTIONS.map((option): StudioCommand => ({ group: "편집기", id: `editor.theme.${option.value}`, keywords: "theme color dark light", kind: "action", label: `편집기 테마: ${option.label}`, run: () => session.changeEditorThemePreference(option.value) })),
    { group: "편집기", id: "editor.wordWrap", keywords: "word wrap", kind: "action", label: editorSettings.wordWrap === "on" ? "줄바꿈 끄기" : "줄바꿈 켜기", run: () => session.updateEditorSettings({ ...editorSettings, wordWrap: editorSettings.wordWrap === "on" ? "off" : "on" }) },
    { group: "편집기", id: "editor.minimap", keywords: "minimap", kind: "action", label: editorSettings.minimap ? "미니맵 끄기" : "미니맵 켜기", run: () => session.updateEditorSettings({ ...editorSettings, minimap: !editorSettings.minimap }) },
    ...EDITOR_FONT_SIZES.map((fontSize): StudioCommand => ({ group: "편집기", id: `editor.fontSize.${fontSize}`, keywords: "font size zoom", kind: "action", label: `글자 크기: ${fontSize}`, run: () => session.updateEditorSettings({ ...editorSettings, fontSize }) })),

    { group: "보기", id: "view.sidebar", keywords: "toggle sidebar explorer", kind: "action", label: isSidebarOpen ? "파일 패널 닫기" : "파일 패널 열기", run: () => session.setIsSidebarOpen((current) => !current), shortcut: "toggleSidebar" },
    { group: "보기", id: "view.explorer", keywords: "explorer files", kind: "action", label: "프로젝트 파일 보기", run: () => showSidebarPanel(session, "files"), shortcut: "showExplorer" },
    { group: "보기", id: "view.search", keywords: "search find in files", kind: "action", label: "프로젝트 코드 검색", run: () => showSidebarPanel(session, "search"), shortcut: "showSearch" },
    { group: "보기", id: "view.preview", keywords: "toggle preview", kind: "action", label: isPreviewOpen ? "미리보기 패널 닫기" : "미리보기 패널 열기", run: () => togglePreview(session), shortcut: "togglePreview" },
    { group: "보기", id: "view.bottomPanel", keywords: "toggle terminal panel", kind: "action", label: isTerminalOpen ? "하단 패널 닫기" : "하단 패널 열기", run: () => { session.setBottomPanel("terminal"); session.setIsTerminalOpen((current) => !current); }, shortcut: "toggleTerminal" },
    { group: "보기", id: "view.problems", keywords: "problems diagnostics errors", kind: "action", label: "문제 보기", run: () => showBottomPanel(session, "problems") },
    { group: "보기", id: "view.console", keywords: "console log", kind: "action", label: "미리보기 콘솔 보기", run: () => showBottomPanel(session, "console") },
    { group: "보기", id: "view.ports", keywords: "ports", kind: "action", label: "열린 포트 보기", run: () => showBottomPanel(session, "ports") },
    { group: "보기", id: "view.focus", keywords: "focus zen mode", kind: "action", label: isFocusMode ? "집중 모드 끝내기" : "집중 모드", run: () => session.setIsFocusMode((current) => !current) },

    { group: "터미널", id: "terminal.new", keywords: "new terminal shell", kind: "action", label: "새 터미널", run: () => { session.terminal.create(); showBottomPanel(session, "terminal"); } },
    { group: "터미널", id: "terminal.show", keywords: "terminal", kind: "action", label: "터미널 보기", run: () => showBottomPanel(session, "terminal") },
    { group: "터미널", id: "terminal.clear", keywords: "clear terminal", kind: "action", label: "터미널 내용 지우기", run: () => session.terminal.clear() },

    isRunningPreview
      ? { group: "실행", id: "run.cancel", keywords: "cancel stop", kind: "action", label: "미리보기 취소", run: session.cancelRunningPreview }
      : { group: "실행", id: "run.start", keywords: "run dev server start npm", kind: "action", label: "개발 서버 실행", run: () => void session.runPreview() },
    ...runningPorts.map((port): StudioCommand => ({ group: "실행", id: `run.stop.${port}`, keywords: "stop dev server kill", kind: "action", label: `개발 서버 중지 · localhost:${port}`, run: () => void session.stopPreviewPort(port) })),
    { disabledReason: hasIsolatedPreview ? undefined : "미리보기가 실행되지 않았습니다", group: "실행", id: "run.refresh", keywords: "reload refresh preview", kind: "action", label: "미리보기 새로고침", run: session.refreshPreview },
    { disabledReason: hasIsolatedPreview ? undefined : "미리보기가 실행되지 않았습니다", group: "실행", id: "run.openWindow", keywords: "open new tab window", kind: "action", label: "미리보기를 새 탭에서 열기", run: session.openPreviewWindow },

    { group: "미리보기 크기", id: "viewport.toggle", keywords: "responsive device mode", kind: "action", label: previewViewport.device === "fit" ? "기기 크기로 보기" : "미리보기를 창에 맞추기", run: () => { session.setIsPreviewOpen(true); session.setPreviewViewport(togglePreviewDeviceMode); } },
    ...PREVIEW_DEVICE_PRESETS.map((preset): StudioCommand => ({ group: "미리보기 크기", id: `viewport.${preset.id}`, keywords: `responsive device ${preset.id}`, kind: "action", label: `미리보기 크기: ${preset.label} ${preset.width}×${preset.height}`, run: () => { session.setIsPreviewOpen(true); session.setPreviewViewport((current) => selectPreviewDevice(current, preset.id)); } })),
    { disabledReason: previewViewport.device === "fit" ? "기기 크기로 볼 때만 돌릴 수 있습니다" : undefined, group: "미리보기 크기", id: "viewport.rotate", keywords: "rotate landscape portrait", kind: "action", label: "미리보기 가로·세로 전환", run: () => session.setPreviewViewport(rotatePreviewViewport) },
    ...PREVIEW_ZOOMS.map((zoom): StudioCommand => ({ disabledReason: previewViewport.device === "fit" ? "기기 크기로 볼 때만 배율을 바꿀 수 있습니다" : undefined, group: "미리보기 크기", id: `viewport.zoom.${zoom}`, keywords: "zoom scale", kind: "action", label: `미리보기 배율: ${previewZoomLabel(zoom)}`, run: () => session.setPreviewViewport((current) => ({ ...current, zoom })) })),

    ...navigationLinks.map((link, index): StudioCommand => ({ group: "이동", href: link.href, id: `navigate.${index}`, keywords: "go navigate", kind: "link", label: link.label })),
    { group: "도움말", id: "help.shortcuts", keywords: "keyboard shortcuts keybindings help", kind: "action", label: "키보드 단축키", run: () => { session.setIsQuickOpenOpen(false); session.setIsShortcutSheetOpen(true); }, shortcut: "shortcuts" }
  ];
  return session.layout === "phone" ? phoneCommands(session, commands) : commands;
}

/** On a phone, drops commands for desktop panes and shows the pane where a command's result appears. */
function phoneCommands(session: StudioShellSession, commands: readonly StudioCommand[]): readonly StudioCommand[] {
  return commands.filter((command) => !isPhoneHiddenCommand(command.id)).map((command) => {
    const pane = phonePaneForCommand(command.id);
    if (command.kind !== "action" || pane === undefined) return command;
    return { ...command, run: () => { command.run(); session.showMobilePane(pane); } };
  });
}

/** The command a Studio shortcut runs; the palette itself has its own entry points. */
export function commandForShortcut(commands: readonly StudioCommand[], shortcut: StudioShortcutId): StudioActionCommand | undefined {
  const command = commands.find((candidate) => candidate.shortcut === shortcut);
  return command?.kind === "action" ? command : undefined;
}
