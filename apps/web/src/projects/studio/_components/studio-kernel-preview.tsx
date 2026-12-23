"use client";

import { useEffect, useReducer, useRef, useSyncExternalStore } from "react";

import { NET_GRANT, isRequest } from "@nuriteo/browser-host/preview/protocol";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import {
  PREVIEW_WINDOW_CLOSED_POLL_MS,
  type StudioShellSession
} from "@/projects/studio/_utils/studio-shell-session.ts";
import {
  INITIAL_KERNEL_PREVIEW,
  nextKernelPreview,
  paneUrl,
  RESTART_GRACE_MS
} from "#src/runtime/kernel/kernel-preview-state.ts";
import type { StudioKernel } from "#src/runtime/kernel/studio-kernel.ts";
import { createPreviewOriginUrl, createPreviewWindowUrl } from "#src/runtime/preview-origin-contract.ts";
import type { PreviewOriginConfiguration } from "#src/runtime/preview-origin-contract.ts";
import { issueProjectBinding } from "#src/runtime/subdomain-preview-bridge.ts";

/** What the run button types in the terminal (install-snapshot.ts in node-layer). */
const RUN_COMMAND = "nuriteo-install && npm run dev";
const NO_PORTS: readonly number[] = [];
const noPorts = (): readonly number[] => NO_PORTS;
const never = (): (() => void) => () => undefined;

/** A preview origin for guest `port`, minted by the app's binding route; the kernel's preview starts at `/`. */
async function mintPreviewUrl(
  configuration: PreviewOriginConfiguration,
  project: StudioShellSession["project"],
  port: number
): Promise<string> {
  if (configuration.status === "disabled") throw new Error(configuration.message);
  const { runtimeId } = await issueProjectBinding(
    { configuration, ownerId: project.ownerId, ownerType: project.ownerType, projectId: project.id },
    port
  );
  return `${new URL(createPreviewOriginUrl(configuration, runtimeId, port).url).origin}/`;
}

/**
 * The Studio's preview pane on the virtual kernel: guest port events choose what it shows, each
 * port gets a signed preview origin, and only that origin (or a preview window showing it) is
 * granted a kernel net port, bound to that one port. Replaces the shipped run, stop and new-tab
 * actions while the kernel is on; the pane, toolbar and ports list are the shipped ones.
 */
export function useKernelPreview(session: StudioShellSession): void {
  const kernel: StudioKernel | undefined = session.virtualKernel === undefined ? undefined : session.kernel;
  const ports = useSyncExternalStore(
    kernel?.subscribe ?? never,
    kernel?.getPorts ?? noPorts,
    kernel?.getPorts ?? noPorts
  );
  const [state, dispatch] = useReducer(nextKernelPreview, INITIAL_KERNEL_PREVIEW);
  const latest = useRef(session);
  latest.current = session;
  const p = useMessages().studioSession.preview;
  /** Preview origins this page minted, and the guest port each shows. */
  const origins = useRef(new Map<string, number>());
  /** The mint for each guest port, under way or done; a failed one is dropped so the port can try again. */
  const mints = useRef(new Map<number, Promise<string>>());
  /** Preview windows this page opened, and the guest port each shows. */
  const windows = useRef(new Map<MessageEventSource, number>());
  const { pane } = state;
  const { previewConfiguration, project, setIsolatedPreviewUrl } = session;

  useEffect(() => {
    dispatch({ kind: "reset" });
  }, [kernel]);

  useEffect(() => {
    if (kernel !== undefined) dispatch({ kind: "ports", ports });
  }, [kernel, ports]);

  const connectingPort = pane.status === "connecting" ? pane.port : undefined;
  useEffect(() => {
    if (connectingPort === undefined) return;
    let current = true;
    // A dev server that probes for a free port listens, closes and listens again within milliseconds, and
    // each time the pane connects anew: those share one mint, as the binding route limits how many it issues.
    let mint = mints.current.get(connectingPort);
    if (mint === undefined) {
      mint = mintPreviewUrl(previewConfiguration, project, connectingPort);
      mints.current.set(connectingPort, mint);
      mint.catch(() => mints.current.delete(connectingPort));
    }
    mint.then(
      (url) => {
        origins.current.set(new URL(url).origin, connectingPort);
        if (current) dispatch({ kind: "minted", port: connectingPort, url });
      },
      () => current && dispatch({ kind: "mint-failed", port: connectingPort })
    );
    return () => {
      current = false;
    };
  }, [connectingPort, previewConfiguration, project]);

  const restartingPort = pane.status === "restarting" ? pane.port : undefined;
  useEffect(() => {
    if (restartingPort === undefined) return;
    const timer = setTimeout(() => dispatch({ kind: "grace-over", port: restartingPort }), RESTART_GRACE_MS);
    return () => clearTimeout(timer);
  }, [restartingPort]);

  const url = paneUrl(pane);
  useEffect(() => {
    if (kernel !== undefined) setIsolatedPreviewUrl(url);
  }, [kernel, url, setIsolatedPreviewUrl]);

  useEffect(() => {
    if (kernel === undefined) return;
    const grant = (event: MessageEvent): void => {
      const reply = event.ports[0];
      if (!isRequest(event.data) || reply === undefined) return;
      const port =
        origins.current.get(event.origin) ??
        (event.origin === location.origin && event.source !== null ? windows.current.get(event.source) : undefined);
      if (port === undefined) return;
      kernel.netPort(port).then(
        (granted) => reply.postMessage({ kind: NET_GRANT }, [granted]),
        () => reply.close()
      );
    };
    addEventListener("message", grant);
    return () => removeEventListener("message", grant);
  }, [kernel]);

  if (kernel === undefined) {
    session.kernelPreview = undefined;
    return;
  }
  session.kernelPreview = state;

  session.runPreview = async () => {
    const current = latest.current;
    current.setError(undefined);
    current.setIsPreviewOpen(true);
    current.setBottomPanel("terminal");
    current.setIsTerminalOpen(true);
    try {
      // The button is there while the kernel still boots.
      await kernel.whenReady();
      await kernel.flushWorkspace();
      // nuriteo-install skips npm when node_modules still matches package.json and the lockfile, restores a
      // snapshot when it does not but one was kept for them, and otherwise runs npm install and keeps one.
      const terminal = await kernel.terminal(current.terminal.activeSessionId, { cols: 80, rows: 24 });
      await terminal.whenPrompted();
      terminal.input(`${RUN_COMMAND}\r`);
    } catch {
      current.setError(p.terminalNotReady);
    }
  };

  session.stopPreviewPort = async (port: number) => {
    latest.current.setError(undefined);
    await kernel.stopPort(port).catch(() => latest.current.setError(formatMessage(p.portNotFound, { port })));
  };

  session.openKernelPreviewWindow = (port: number) => {
    const current = latest.current;
    const configuration = current.previewConfiguration;
    if (configuration.status === "disabled") return;
    current.setError(undefined);
    const previewWindowId = globalThis.crypto.randomUUID();
    const popup = globalThis.open(createPreviewWindowUrl(configuration.applicationOrigin, previewWindowId), "_blank");
    if (!popup) {
      current.setError(p.popupBlocked);
      return;
    }
    windows.current.set(popup, port);
    const known = state.urls.get(port);
    const ready = (event: MessageEvent): void => {
      const data = event.data as { type?: unknown; previewWindowId?: unknown; version?: unknown } | null;
      if (
        event.source !== popup ||
        event.origin !== configuration.applicationOrigin ||
        data?.type !== "nuriteo-preview-window:ready" ||
        data.previewWindowId !== previewWindowId ||
        data.version !== 1
      )
        return;
      removeEventListener("message", ready);
      void (known === undefined ? mintPreviewUrl(configuration, current.project, port) : Promise.resolve(known)).then(
        (previewUrl) => {
          origins.current.set(new URL(previewUrl).origin, port);
          popup.postMessage(
            {
              type: "nuriteo-preview-window:initialize",
              previewWindowId,
              projectName: current.project.name,
              url: previewUrl,
              version: 1
            },
            configuration.applicationOrigin
          );
        },
        () => {
          popup.close();
          latest.current.setError(p.windowConnectFailed);
        }
      );
    };
    addEventListener("message", ready);
    const closed = setInterval(() => {
      if (!popup.closed) return;
      clearInterval(closed);
      removeEventListener("message", ready);
      windows.current.delete(popup);
    }, PREVIEW_WINDOW_CLOSED_POLL_MS);
  };

  session.openPreviewWindow = () => {
    if ("port" in pane) session.openKernelPreviewWindow(pane.port);
  };
}
