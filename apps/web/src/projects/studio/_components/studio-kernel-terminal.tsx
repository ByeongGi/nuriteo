"use client";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { fitTerminal, guardRenderServiceDimensions, terminalTheme } from "@/projects/_components/project-terminal-view.tsx";
import { setProjectPackageReader } from "@/projects/_utils/project-package-files.ts";
import { applyRuntimeFileChanges, hotUpdateChangedFiles } from "@/projects/studio/_components/studio-terminal-session.tsx";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import type { StudioKernel, StudioKernelFailure, StudioKernelNotice, StudioKernelStorage, StudioTerminal } from "#src/runtime/kernel/studio-kernel.ts";

/**
 * Turns the Studio terminal into a shell on the virtual kernel (NURITEO_VIRTUAL_KERNEL=1). The
 * kernel and every guest process run in a frame on the project's runtime origin, another site than
 * the app's, which reaches the app only through kernel-frame-protocol.ts.
 */
export type VirtualKernelConfiguration = {
  /** The project's runtime origin, from the server; absent when the deployment has no runtime domain. */
  readonly runtimeOrigin?: string;
  /** Called with each kernel the Studio creates, for test fixtures and measurements. */
  readonly onKernel?: (kernel: StudioKernel) => void;
};

const SHELL_ENDED = "\r\n\x1b[2m[셸이 종료되었습니다. Enter를 누르면 새 셸을 엽니다]\x1b[0m\r\n";
const SHELL_FAILED = "\r\n\x1b[31m셸을 시작하지 못했습니다. 프로세스 워커를 불러오지 못했을 수 있습니다. 네트워크를 확인한 뒤 Enter를 누르면 다시 시도합니다.\x1b[0m\r\n";
/** The kernel's status for a process whose worker never started (crates/system-core START_FAILED). */
const START_FAILED = 127;

/** Creates the project's kernel once its workspace is ready and disposes of it with the workspace. */
export function useStudioKernel(session: StudioShellSession): StudioKernel | undefined {
  const latest = useRef(session);
  latest.current = session;
  const [kernel, setKernel] = useState<StudioKernel>();
  const enabled = session.virtualKernel !== undefined;
  const { hasWorkspace } = session;
  const projectKey = session.project.id;
  const editorKey = `${session.workspaceScope}:${projectKey}`;
  useEffect(() => {
    if (!enabled || !hasWorkspace) return;
    let created: StudioKernel | undefined;
    let cancelled = false;
    // Loaded only with the flag on, so the shipped Studio downloads none of the kernel's code.
    void import("#src/runtime/kernel/studio-kernel.ts").then(({ KERNEL_WORKSPACE, StudioKernel }) => {
      if (cancelled) return;
      created = new StudioKernel({
        projectKey,
        runtimeOrigin: latest.current.virtualKernel?.runtimeOrigin,
        workspace: () => latest.current.adapterRef.current?.workspace,
        environment: () => latest.current.processEnvironmentRef.current,
        onWorkspaceChanged: (changes) => {
          const current = latest.current;
          const adapter = current.adapterRef.current;
          if (adapter === undefined) return;
          hotUpdateChangedFiles(current, changes);
          applyRuntimeFileChanges(current, adapter, changes);
        },
        onPackageTypes: (types) => {
          void import("@/projects/_utils/project-monaco-workspace.ts").then(({ setProjectPackageTypes }) => {
            if (!cancelled) setProjectPackageTypes(editorKey, types);
          });
        }
      });
      latest.current.kernelRef.current = created;
      const kernelForReads = created;
      // Editor tooling reads the project's installed tools (its Prettier) from the kernel's node_modules.
      setProjectPackageReader(editorKey, async (paths) => {
        const workbench = kernelForReads.workbench;
        if (workbench === undefined) return paths.map(() => null);
        return workbench.readTexts(paths.map((path) => `${KERNEL_WORKSPACE}/${path}`));
      });
      setKernel(created);
      latest.current.virtualKernel?.onKernel?.(created);
      void created.start();
    });
    return () => {
      cancelled = true;
      if (created === undefined) return;
      setProjectPackageReader(editorKey, undefined);
      void import("@/projects/_utils/project-monaco-workspace.ts").then(({ setProjectPackageTypes }) => setProjectPackageTypes(editorKey, undefined));
      if (latest.current.kernelRef.current === created) latest.current.kernelRef.current = undefined;
      setKernel(undefined);
      void created.dispose();
    };
  }, [editorKey, enabled, hasWorkspace, projectKey]);
  return kernel;
}

function failureMessage(failure: StudioKernelFailure): string {
  switch (failure.kind) {
    case "not-isolated":
      return "이 창은 교차 출처 격리 상태가 아니라서 터미널을 열 수 없습니다. 페이지를 새로고침하세요. 계속되면 관리자에게 COOP/COEP 헤더 설정을 확인해 달라고 요청하세요.";
    case "held-elsewhere":
      return "이 프로젝트의 터미널이 다른 탭에서 열려 있습니다. 그 탭을 닫거나 그 탭에서 계속하세요.";
    case "storage":
      return failure.reason === "device"
        ? "브라우저 저장소(OPFS)를 열지 못했습니다. 저장 공간이 부족하거나 브라우저가 사이트 저장소를 막고 있을 수 있습니다."
        : `이 프로젝트의 터미널 저장소를 읽지 못했습니다 (${failure.reason}).`;
    case "assets":
      return "터미널 실행 파일을 불러오지 못했습니다. 네트워크를 확인한 뒤 다시 시도하세요.";
    case "unavailable":
      return "이 배포에는 터미널 커널이 없습니다.";
    case "crashed":
      return "터미널 커널이 멈췄습니다. 실행 중이던 명령은 끝났고, 마지막으로 커밋된 파일은 남아 있습니다.";
  }
}

function noticeMessage(notice: StudioKernelNotice): string {
  const list = notice.paths.slice(0, 5).join(", ") + (notice.paths.length > 5 ? ` 외 ${notice.paths.length - 5}개` : "");
  return notice.kind === "conflict"
    ? `서버 저장본과 터미널에서 모두 바뀐 파일은 터미널 쪽 내용을 유지했습니다: ${list}`
    : `편집기에 표시하지 않는 파일(이진 파일이거나 프로젝트 크기 한도를 넘는 파일): ${list}`;
}

type TerminalProps = {
  readonly kernel: StudioKernel;
  /** Runs before a line goes to the shell: unsaved editor text reaches the kernel before a command reads it. */
  readonly beforeCommand: () => Promise<void>;
  readonly sessionId: number;
  readonly sessionName: string;
};

export function StudioKernelTerminal({ beforeCommand, kernel, sessionId, sessionName }: TerminalProps) {
  const state = useSyncExternalStore(kernel.subscribe, kernel.getState, kernel.getState);
  const [restarting, setRestarting] = useState(false);
  const restart = (storage: StudioKernelStorage) => {
    setRestarting(true);
    void kernel.restart(storage).finally(() => setRestarting(false));
  };
  if (state.status === "failed") {
    const canRestart = state.failure.kind !== "not-isolated" && state.failure.kind !== "unavailable";
    const restartLabel = state.failure.kind === "held-elsewhere" ? "다시 확인" : "터미널 다시 시작";
    return (
      <div className="grid min-h-0 flex-1 content-start gap-2 bg-surface px-3 py-2 text-sm" role="alert" aria-label={`${sessionName} 터미널 오류`}>
        <p className="m-0">{failureMessage(state.failure)}</p>
        {canRestart ? (
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="primary" disabled={restarting} onClick={() => restart("persistent")}>{restartLabel}</Button>
            {state.failure.kind === "storage" && <Button type="button" size="sm" variant="ghost" disabled={restarting} onClick={() => restart("memory")}>저장하지 않고 열기</Button>}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {state.status === "ready" && state.notices.length > 0 ? (
        <ul className="m-0 grid list-none gap-1 bg-surface px-3 pt-2 text-xs text-warning" aria-label="터미널 동기화 알림">
          {state.notices.map((notice) => <li key={notice.kind}>{noticeMessage(notice)}</li>)}
        </ul>
      ) : null}
      {state.status === "starting" ? <p className="m-0 bg-surface px-3 pt-2 text-sm" role="status">터미널을 준비하는 중…</p> : null}
      {state.status === "ready" ? <KernelTerminalScreen beforeCommand={beforeCommand} kernel={kernel} sessionId={sessionId} sessionName={sessionName} /> : null}
    </div>
  );
}

/** xterm on a PTY: every key goes to the shell, which echoes and edits the line itself. */
function KernelTerminalScreen({ beforeCommand, kernel, sessionId, sessionName }: TerminalProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const beforeCommandRef = useRef(beforeCommand);
  beforeCommandRef.current = beforeCommand;
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const terminal = new Terminal({
      allowTransparency: false,
      cursorBlink: true,
      cursorStyle: "block",
      fontFamily: "SFMono-Regular, Consolas, 'Liberation Mono', monospace",
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 5_000,
      theme: terminalTheme()
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    guardRenderServiceDimensions(terminal);
    terminal.open(host);
    fitTerminal(terminal, fitAddon);
    terminal.focus();

    let disposed = false;
    let shell: StudioTerminal | undefined;
    let detach = () => {};
    let ended = false;
    const connect = () => {
      ended = false;
      kernel.terminal(sessionId, { cols: terminal.cols, rows: terminal.rows }).then(
        (opened) => {
          if (disposed) return;
          shell = opened;
          detach = opened.attach((bytes) => terminal.write(bytes));
          opened.resize({ cols: terminal.cols, rows: terminal.rows });
          void opened.exited.then(
            (status) => {
              if (disposed || shell !== opened) return;
              ended = true;
              terminal.write(status.kind === "exited" && status.code === START_FAILED && !opened.printed ? SHELL_FAILED : SHELL_ENDED);
              void kernel.closeTerminal(sessionId);
            },
            // The kernel died; the panel shows that instead.
            () => undefined
          );
        },
        () => {
          if (disposed) return;
          ended = true;
          terminal.write(SHELL_FAILED);
        }
      );
    };
    connect();

    let typed: Promise<void> = Promise.resolve();
    const dataSubscription = terminal.onData((data) => {
      if (ended) {
        if (data === "\r") {
          detach();
          shell = undefined;
          connect();
        }
        return;
      }
      // Keys stay in order while an Enter waits for the editor's text to reach the kernel.
      typed = typed.then(async () => {
        if (data.includes("\r")) await beforeCommandRef.current().catch(() => undefined);
        shell?.input(data);
      });
    });
    const resizeSubscription = terminal.onResize(({ cols, rows }) => shell?.resize({ cols, rows }));
    const updateTheme = () => { terminal.options.theme = terminalTheme(); };
    const themeObserver = new MutationObserver(updateTheme);
    themeObserver.observe(document.documentElement, { attributeFilter: ["data-theme-mode"], attributes: true });
    const colorScheme = globalThis.matchMedia("(prefers-color-scheme: dark)");
    colorScheme.addEventListener("change", updateTheme);
    const resizeObserver = new ResizeObserver(() => { if (!disposed) fitTerminal(terminal, fitAddon); });
    resizeObserver.observe(host);
    const fitFrame = requestAnimationFrame(() => fitTerminal(terminal, fitAddon));
    return () => {
      disposed = true;
      cancelAnimationFrame(fitFrame);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      colorScheme.removeEventListener("change", updateTheme);
      resizeSubscription.dispose();
      dataSubscription.dispose();
      detach();
      terminal.dispose();
    };
  }, [kernel, sessionId]);
  return <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden bg-surface px-3 py-2" role="application" aria-label={`${sessionName} 콘솔`} data-terminal-backend="kernel" />;
}
