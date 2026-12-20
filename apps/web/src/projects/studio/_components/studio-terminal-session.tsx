"use client";

import type { ReactNode } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { ProjectTerminalView } from "@/projects/_components/project-terminal-view.tsx";
import { StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { StudioIconButton } from "@/projects/studio/_components/studio-icon-button.tsx";
import { studioSplitterStyles } from "@/projects/studio/_components/studio-ide-styles.ts";
import { StudioKernelTerminal } from "@/projects/studio/_components/studio-kernel-terminal.tsx";
import { closeEditorFile, forgetEditorDraft, openEditorFile, renameEditorDraft, renameEditorPath } from "@/projects/studio/_utils/editor-tabs.ts";
import { MAX_TERMINAL_COMMAND_CHARS, type StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import type { RuntimeAdapter, RuntimeTerminalFileChange } from "#src/runtime/runtime-adapter.ts";
import { previewModuleRefreshPath } from "#src/runtime/preview-import-version.ts";

const MONACO_ERROR_SEVERITY = 8;

export function bindStudioTerminal(session: StudioShellSession): void {
  const { adapterRef, setError, terminal } = session;
  async function runCommand(command: string, history?: readonly string[]): Promise<void> {
    if (!command) return;
    if (command.length > MAX_TERMINAL_COMMAND_CHARS) {
      setError("터미널 명령어가 너무 깁니다.");
      return;
    }
    setError(undefined);
    const sessionId = terminal.activeSessionId;
    terminal.append(sessionId, `❯ ${command}\n`);
    try {
      const adapter = adapterRef.current;
      if (!adapter) throw new Error("runtime unavailable");
      session.persistSelectedEditorToDraft(adapter);
      const result = await adapter.terminal.run(command, `ide-terminal-${sessionId}`, (chunk) => terminal.append(sessionId, chunk.data), history ? { history } : undefined);
      const changedFiles = result.changedFiles ?? [];
      hotUpdateChangedFiles(session, changedFiles);
      if (/^(?:npm|pnpm|yarn)\s+(?:install|i|add|update|up)(?:\s|$)/u.test(command.trim()) && result.exitCode === 0) {
        session.hotUpdatePreviews(previewModuleRefreshPath(adapter.workspace.getState().files.map((file) => file.path)));
      }
      applyRuntimeFileChanges(session, adapter, changedFiles);
    } catch {
      setError("터미널 명령을 완료하지 못했습니다.");
    }
  }

  function stopTerminalProcess(terminalId: string): void {
    const adapter = adapterRef.current;
    if (!adapter) return;
    setError(undefined);
    if (!adapter.terminal.signal("SIGTERM", terminalId)) {
      setError("이미 종료됐거나 찾을 수 없는 프로세스입니다.");
    }
  }
  session.runCommand = runCommand;
  session.stopTerminalProcess = stopTerminalProcess;
}

export function hotUpdateChangedFiles(session: StudioShellSession, changedFiles: readonly RuntimeTerminalFileChange[]): void {
  for (const change of changedFiles) {
    session.hotUpdatePreviews(change.path, change.kind);
  }
}

/** Brings the file tree, tabs, drafts and open buffers up to date with files a terminal changed in the workspace. */
export function applyRuntimeFileChanges(session: StudioShellSession, adapter: RuntimeAdapter, changedFiles: readonly RuntimeTerminalFileChange[]): void {
  const {
    editorDraftsRef,
    editorTabsRef,
    selectedPath,
    setEditorDiagnostics,
    setEditorDrafts,
    setEditorStatus,
    setEditorTabs,
    setHasUnpublishedChanges,
    setIsEditorSplit,
    setSelectedPath,
    setSplitPath,
    setWorkspace,
    splitPathRef
  } = session;
  if (changedFiles.length > 0) {
    const nextWorkspace = adapter.workspace.getState();
    setWorkspace(nextWorkspace);
    setHasUnpublishedChanges(true);
    let nextTabs = editorTabsRef.current;
    let nextDrafts = editorDraftsRef.current;
    let nextSplitPath = splitPathRef.current;
    for (const change of changedFiles) {
      if (change.kind === "rename" && change.previousPath) {
        nextTabs = renameEditorPath(nextTabs, change.previousPath, change.path);
        nextDrafts = renameEditorDraft(nextDrafts, change.previousPath, change.path);
        if (nextSplitPath === change.previousPath) nextSplitPath = change.path;
      } else if (change.kind === "delete") {
        nextTabs = closeEditorFile(nextTabs, change.path);
        nextDrafts = forgetEditorDraft(nextDrafts, change.path);
        if (nextSplitPath === change.path) nextSplitPath = undefined;
      } else if (change.kind === "content") {
        nextDrafts = forgetEditorDraft(nextDrafts, change.path);
      }
    }
    editorDraftsRef.current = nextDrafts;
    setEditorDrafts(nextDrafts);
    if (nextSplitPath !== splitPathRef.current) {
      setSplitPath(nextSplitPath);
      if (!nextSplitPath) {
        setIsEditorSplit(false);
        session.showSplitText("");
      }
    }
    const selectedRename = changedFiles.find((change) => change.kind === "rename" && change.previousPath === selectedPath);
    if (selectedRename) {
      setEditorTabs(nextTabs);
      setSelectedPath(selectedRename.path);
      session.showEditorText(adapter.workspace.readText(selectedRename.path));
      setEditorStatus("터미널에서 파일 이름 변경됨 · 로컬 초안");
    } else if (selectedPath && changedFiles.some((change) => change.path === selectedPath && change.kind === "content")) {
      setEditorTabs(nextTabs);
      session.showEditorText(adapter.workspace.readText(selectedPath));
      setEditorStatus("터미널 변경 반영됨 · 로컬 초안");
    } else if (selectedPath && changedFiles.some((change) => change.path === selectedPath && change.kind === "delete")) {
      const availablePaths = new Set(nextWorkspace.files.filter((file) => file.kind === "text").map((file) => file.path));
      const fallback = nextTabs.openPaths.at(-1) ?? nextWorkspace.files.find((file) => file.kind === "text")?.path;
      const nextPath = fallback && availablePaths.has(fallback) ? fallback : undefined;
      if (nextPath && !nextTabs.openPaths.includes(nextPath)) nextTabs = openEditorFile(nextTabs, nextPath, "preview");
      setEditorTabs(nextTabs);
      setSelectedPath(nextPath);
      session.showEditorText(nextPath ? adapter.workspace.readText(nextPath) : "");
      setEditorDiagnostics([]);
      setEditorStatus("터미널에서 파일 삭제됨 · 로컬 초안");
    } else {
      setEditorTabs(nextTabs);
    }
    const selectedAfter = selectedRename?.path ?? selectedPath;
    if (nextSplitPath && nextSplitPath !== selectedAfter && changedFiles.some((change) => change.path === nextSplitPath && (change.kind === "content" || change.kind === "rename"))) {
      session.showSplitText(adapter.workspace.readText(nextSplitPath));
    }
  }
}

export function StudioTerminalDock({
  consoleActions,
  consolePanel,
  portList,
  session
}: {
  readonly consoleActions: ReactNode;
  readonly consolePanel: ReactNode;
  readonly portList: ReactNode;
  readonly session: StudioShellSession;
}) {
  const {
    adapterRef,
    beginBottomPanelResize,
    bottomPanel,
    bottomPanelHeight,
    css,
    editorDiagnostics,
    isTerminalOpen,
    layout,
    previewConsole,
    runCommand,
    runtime,
    selectedFileName,
    setBottomPanel,
    setEditorPositionRequest,
    setIsTerminalOpen,
    stopTerminalProcess,
    terminal
  } = session;
  if (!isTerminalOpen) return null;
  const isPhone = layout === "phone";
  const panels = [
    { count: editorDiagnostics.length, id: "problems", label: "문제" },
    { count: previewConsole.length, id: "console", label: "콘솔" },
    { count: 0, id: "output", label: "출력" },
    { count: session.kernelPreview?.ports.length ?? runtime.ports.length, id: "ports", label: "포트" },
    { count: runtime.processes.length, id: "processes", label: "프로세스" }
  ] as const;
  return (
    <section className={css.terminal()} aria-label="하단 도구 패널" data-studio-tour="terminal" style={isPhone ? undefined : { height: bottomPanelHeight }}>
      {isPhone ? null : <div className={studioSplitterStyles({ edge: "top" })} role="separator" aria-label="하단 패널 높이 조절" aria-orientation="horizontal" aria-valuemin={120} aria-valuemax={480} aria-valuenow={bottomPanelHeight} onPointerDown={beginBottomPanelResize} />}
      <div className={css.terminalToolbar()}>
        <div className={css.terminalTabs()} role="toolbar" aria-label="하단 패널">
          {terminal.sessions.map((terminalSession) => <Button className={css.terminalTab()} key={terminalSession.id} type="button" size="sm" variant="ghost" aria-pressed={bottomPanel === "terminal" && terminal.activeSessionId === terminalSession.id} onClick={() => { terminal.setActiveSessionId(terminalSession.id); setBottomPanel("terminal"); }}>{terminalSession.name}</Button>)}
          {panels.map((panel) => <Button className={css.terminalTab()} key={panel.id} type="button" size="sm" variant="ghost" aria-pressed={bottomPanel === panel.id} onClick={() => setBottomPanel(panel.id)}>{panel.count > 0 ? `${panel.label} ${panel.count}` : panel.label}</Button>)}
        </div>
        <div className={css.terminalActions()}>
          {bottomPanel === "terminal" ? (
            <>
              <StudioIconButton icon="plus" label="새 터미널" onClick={() => { terminal.create(); setBottomPanel("terminal"); }} />
              <StudioIconButton icon="clear" label="터미널 내용 지우기" shortcut="Ctrl+L" onClick={() => terminal.clear()} />
            </>
          ) : null}
          {consoleActions}
          {isPhone ? null : <StudioIconButton icon="close" label="하단 패널 닫기" onClick={() => setIsTerminalOpen(false)} />}
        </div>
      </div>
      {bottomPanel === "problems" && (
        <div className={css.panelBody()}>
          {editorDiagnostics.length > 0 && (
            <ul className="m-0 grid list-none gap-1 p-0">
              {editorDiagnostics.map((diagnostic, index) => {
                const isError = diagnostic.severity >= MONACO_ERROR_SEVERITY;
                return (
                  <li className={css.problem()} key={`${diagnostic.line}:${diagnostic.column}:${index}`}>
                    <span className={isError ? "flex items-center gap-1 text-danger" : "flex items-center gap-1 text-warning"}><StudioIcon name={isError ? "error" : "warning"} />{isError ? "오류" : "경고"}</span>
                    <span>{diagnostic.message}{diagnosticOrigin(diagnostic) ? <span className="ml-1 text-muted-foreground">{diagnosticOrigin(diagnostic)}</span> : null}</span>
                    <Button className={css.runtimeAction({ className: "font-mono" })} type="button" size="sm" variant="ghost" onClick={() => setEditorPositionRequest({ column: diagnostic.column, line: diagnostic.line, requestId: Date.now() })}>{selectedFileName}:{diagnostic.line}:{diagnostic.column}</Button>
                  </li>
                );
              })}
            </ul>
          )}
          {editorDiagnostics.length === 0 && <p className={css.panelEmpty()}>현재 파일에서 발견된 문제가 없습니다.</p>}
        </div>
      )}
      {consolePanel}
      {bottomPanel === "output" ? <pre className={css.panelBody({ className: "m-0 whitespace-pre-wrap font-mono" })} aria-live="polite">{terminal.activeSession.output || "실행 출력을 기다리고 있습니다."}</pre> : null}
      {portList}
      {bottomPanel === "processes" && (
        <div className={css.panelBody()}>
          {runtime.processes.length > 0 && (
            <ul className={css.runtimeList()} aria-label="실행 중 프로세스">
              {runtime.processes.map((process) => {
                const size = process.terminalSize ? ` · ${process.terminalSize.cols}×${process.terminalSize.rows}` : "";
                return (
                  <li key={`${process.terminalId}:${process.pid}:${process.generation ?? 0}`}>
                    <div className="grid min-w-0"><strong>{process.command}</strong><span>PID {process.pid} · {process.terminalId} · {process.cwd}{size}</span></div>
                    <Button className={css.runtimeAction()} type="button" size="sm" aria-label={`${process.command} 프로세스 종료`} onClick={() => stopTerminalProcess(process.terminalId)}>종료</Button>
                  </li>
                );
              })}
            </ul>
          )}
          {runtime.processes.length === 0 && <p className={css.panelEmpty()}>실행 중인 터미널 프로세스가 없습니다.</p>}
        </div>
      )}
      {bottomPanel === "terminal" && session.kernel !== undefined ? (
        <StudioKernelTerminal
          key={`kernel-${terminal.activeSession.id}`}
          beforeCommand={async () => {
            const adapter = adapterRef.current;
            if (adapter) session.persistSelectedEditorToDraft(adapter);
            await session.kernel?.flushWorkspace();
          }}
          kernel={session.kernel}
          sessionId={terminal.activeSession.id}
          sessionName={terminal.activeSession.name}
        />
      ) : null}
      {bottomPanel === "terminal" && session.virtualKernel === undefined ? (
        <ProjectTerminalView
          key={terminal.activeSession.id}
          output={terminal.activeSession.output}
          historyKey={session.project.id}
          sessionName={terminal.activeSession.name}
          continues={(command) => adapterRef.current?.terminal.continues(command, `ide-terminal-${terminal.activeSessionId}`) ?? false}
          onClear={() => terminal.clear()}
          onComplete={(before) => adapterRef.current?.terminal.complete(before, `ide-terminal-${terminal.activeSessionId}`) ?? { replace: 0, candidates: [] }}
          onInput={(data) => { adapterRef.current?.terminal.input(data, `ide-terminal-${terminal.activeSessionId}`); }}
          onInterrupt={() => { adapterRef.current?.terminal.signal("SIGINT", `ide-terminal-${terminal.activeSessionId}`); }}
          onResize={(cols, rows) => { adapterRef.current?.terminal.resize(cols, rows, `ide-terminal-${terminal.activeSessionId}`); }}
          onRun={runCommand}
        />
      ) : null}
    </section>
  );
}

/** Where a problem came from, e.g. `eslint(no-unused-vars)`; nothing for the language service's own. */
function diagnosticOrigin(diagnostic: { readonly code?: string | undefined; readonly source?: string | undefined }): string | undefined {
  if (diagnostic.source !== "eslint" && diagnostic.source !== "prettier") return undefined;
  return diagnostic.code ? `${diagnostic.source}(${diagnostic.code})` : diagnostic.source;
}
