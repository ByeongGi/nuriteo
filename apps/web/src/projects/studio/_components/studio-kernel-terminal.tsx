"use client";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/ko.ts";
import {
  fitTerminal,
  guardRenderServiceDimensions,
  terminalOptions,
  terminalTheme
} from "@/projects/_components/project-terminal-view.tsx";
import { setProjectPackageReader } from "@/projects/_utils/project-package-files.ts";
import {
  applyRuntimeFileChanges,
  hotUpdateChangedFiles
} from "@/projects/studio/_components/studio-terminal-session.tsx";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import type {
  StudioKernel,
  StudioKernelFailure,
  StudioKernelNotice,
  StudioKernelStorage,
  StudioTerminal
} from "#src/runtime/kernel/studio-kernel.ts";

/**
 * Turns the Studio terminal into a shell on the virtual kernel (NURITEO_VIRTUAL_KERNEL=1). The
 * kernel and every guest process run in a frame on the project's runtime origin, another site than
 * the app's, which reaches the app only through kernel-frame-protocol.ts.
 */
export type VirtualKernelConfiguration = {
  /** The project's runtime origin, from the server; absent when the deployment has no runtime domain. */
  readonly runtimeOrigin?: string;
  /** Whether Core serves the network gateway (NURITEO_NETWORK_GATEWAY_ENABLED). */
  readonly networkGateway?: boolean;
  /** Called with each kernel the Studio creates, for test fixtures and measurements. */
  readonly onKernel?: (kernel: StudioKernel) => void;
};

function shellEnded(k: Messages["studioSession"]["kernel"]): string {
  return `\r\n\x1b[2m[${k.shellEnded}]\x1b[0m\r\n`;
}

function shellFailed(k: Messages["studioSession"]["kernel"]): string {
  return `\r\n\x1b[31m${k.shellFailed}\x1b[0m\r\n`;
}
/** The kernel's status for a process whose worker never started (crates/system-core START_FAILED). */
const START_FAILED = 127;

/** Creates the project's kernel once its workspace is ready and disposes of it with the workspace. */
export function useStudioKernel(session: StudioShellSession): StudioKernel | undefined {
  const latest = useRef(session);
  latest.current = session;
  const t = useMessages();
  const messagesRef = useRef(t);
  messagesRef.current = t;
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
    void Promise.all([
      import("#src/runtime/kernel/studio-kernel.ts"),
      import("#src/runtime/kernel/network-bridge.ts")
    ]).then(([{ KERNEL_WORKSPACE, StudioKernel }, { networkGatewayUrl }]) => {
      if (cancelled) return;
      created = new StudioKernel({
        projectKey,
        runtimeOrigin: latest.current.virtualKernel?.runtimeOrigin,
        ...(latest.current.virtualKernel?.networkGateway === true
          ? { networkGateway: networkGatewayUrl(globalThis.location, latest.current.project) }
          : {}),
        workspace: () => latest.current.adapterRef.current?.workspace,
        environment: () => latest.current.processEnvironmentRef.current,
        onWorkspaceChanged: (changes) => {
          const current = latest.current;
          const adapter = current.adapterRef.current;
          if (adapter === undefined) return;
          hotUpdateChangedFiles(current, changes);
          applyRuntimeFileChanges(current, adapter, changes, messagesRef.current);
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
      void import("@/projects/_utils/project-monaco-workspace.ts").then(({ setProjectPackageTypes }) =>
        setProjectPackageTypes(editorKey, undefined)
      );
      if (latest.current.kernelRef.current === created) latest.current.kernelRef.current = undefined;
      setKernel(undefined);
      void created.dispose();
    };
  }, [editorKey, enabled, hasWorkspace, projectKey]);
  return kernel;
}

function failureMessage(failure: StudioKernelFailure, k: Messages["studioSession"]["kernel"]): string {
  switch (failure.kind) {
    case "not-isolated":
      return k.notIsolated;
    case "held-elsewhere":
      return k.heldElsewhere;
    case "storage":
      return failure.reason === "device" ? k.storageDevice : formatMessage(k.storageRead, { reason: failure.reason });
    case "assets":
      return k.assets;
    case "unavailable":
      return k.unavailable;
    case "crashed":
      return k.crashed;
  }
}

function noticeMessage(notice: StudioKernelNotice, k: Messages["studioSession"]["kernel"]): string {
  const more = notice.paths.length > 5 ? formatMessage(k.more, { count: notice.paths.length - 5 }) : "";
  const list = notice.paths.slice(0, 5).join(", ") + more;
  return formatMessage(notice.kind === "conflict" ? k.conflict : k.hidden, { list });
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
  const k = useMessages().studioSession.kernel;
  const [restarting, setRestarting] = useState(false);
  const restart = (storage: StudioKernelStorage) => {
    setRestarting(true);
    void kernel.restart(storage).finally(() => setRestarting(false));
  };
  if (state.status === "failed") {
    const canRestart = state.failure.kind !== "not-isolated" && state.failure.kind !== "unavailable";
    const restartLabel = state.failure.kind === "held-elsewhere" ? k.recheck : k.restart;
    return (
      <div
        className="grid min-h-0 flex-1 content-start gap-2 bg-surface px-3 py-2 text-sm"
        role="alert"
        aria-label={formatMessage(k.errorRegion, { name: sessionName })}
      >
        <p className="m-0">{failureMessage(state.failure, k)}</p>
        {canRestart ? (
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={restarting}
              onClick={() => restart("persistent")}
            >
              {restartLabel}
            </Button>
            {state.failure.kind === "storage" && (
              <Button type="button" size="sm" variant="ghost" disabled={restarting} onClick={() => restart("memory")}>
                {k.openWithoutSaving}
              </Button>
            )}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {state.status === "ready" && state.notices.length > 0 ? (
        <ul className="m-0 grid list-none gap-1 bg-surface px-3 pt-2 text-xs text-warning" aria-label={k.syncNotices}>
          {state.notices.map((notice) => (
            <li key={notice.kind}>{noticeMessage(notice, k)}</li>
          ))}
        </ul>
      ) : null}
      {state.status === "starting" ? (
        <p className="m-0 bg-surface px-3 pt-2 text-sm" role="status">
          {k.starting}
        </p>
      ) : null}
      {state.status === "ready" ? (
        <KernelTerminalScreen
          beforeCommand={beforeCommand}
          kernel={kernel}
          sessionId={sessionId}
          sessionName={sessionName}
        />
      ) : null}
    </div>
  );
}

/** xterm on a PTY: every key goes to the shell, which echoes and edits the line itself. */
function KernelTerminalScreen({ beforeCommand, kernel, sessionId, sessionName }: TerminalProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const k = useMessages().studioSession.kernel;
  const kernelMessagesRef = useRef(k);
  kernelMessagesRef.current = k;
  const beforeCommandRef = useRef(beforeCommand);
  beforeCommandRef.current = beforeCommand;
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const terminal = new Terminal(terminalOptions());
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
              terminal.write(
                status.kind === "exited" && status.code === START_FAILED && !opened.printed
                  ? shellFailed(kernelMessagesRef.current)
                  : shellEnded(kernelMessagesRef.current)
              );
              void kernel.closeTerminal(sessionId);
            },
            // The kernel died; the panel shows that instead.
            () => undefined
          );
        },
        () => {
          if (disposed) return;
          ended = true;
          terminal.write(shellFailed(kernelMessagesRef.current));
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
    const updateTheme = () => {
      terminal.options.theme = terminalTheme();
    };
    const themeObserver = new MutationObserver(updateTheme);
    themeObserver.observe(document.documentElement, { attributeFilter: ["data-theme-mode"], attributes: true });
    const colorScheme = globalThis.matchMedia("(prefers-color-scheme: dark)");
    colorScheme.addEventListener("change", updateTheme);
    const resizeObserver = new ResizeObserver(() => {
      if (!disposed) fitTerminal(terminal, fitAddon);
    });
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
  // The fit counts rows over the host's whole height, so the padding is on its parent.
  return (
    <div className="flex min-h-0 flex-1 bg-surface px-3 py-2">
      <div
        ref={hostRef}
        className="min-w-0 flex-1 overflow-hidden"
        role="application"
        aria-label={formatMessage(k.console, { name: sessionName })}
        data-terminal-backend="kernel"
      />
    </div>
  );
}
