"use client";

import { useState } from "react";

import { Button } from "#src/components/ui/button.tsx";
import {
  DialogActions,
  DialogBackdrop,
  DialogDescription,
  DialogPopup,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogViewport
} from "#src/components/ui/dialog.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { StudioKernel } from "#src/runtime/kernel/studio-kernel.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

const MEBIBYTE = 1024 * 1024;

type PackageCacheMessages = ReturnType<typeof useMessages>["studioFeatures"]["packageCache"];

function clearedMessage(
  m: PackageCacheMessages,
  shared: { readonly entries: number; readonly bytes: number } | undefined
): string {
  const sharedPart =
    shared === undefined
      ? m.sharedUnavailable
      : formatMessage(m.sharedCleared, { entries: shared.entries, megabytes: (shared.bytes / MEBIBYTE).toFixed(1) });
  return formatMessage(m.cleared, { shared: sharedPart });
}

/**
 * "Clear package cache" on the virtual kernel: the package cache every project in this browser shares,
 * and this project's install snapshots and npm cache. node_modules stays until the next run
 * reinstalls it.
 */
export function StudioPackageCacheDialog({
  kernel,
  onOpenChange,
  open,
  session
}: Readonly<{
  kernel: StudioKernel;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  session: StudioShellSession;
}>) {
  const t = useMessages();
  const m = t.studioFeatures.packageCache;
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [cleared, setCleared] = useState<string>();

  async function clear(): Promise<void> {
    setIsBusy(true);
    setError(undefined);
    try {
      const { shared } = await kernel.clearPackageCaches();
      const message = clearedMessage(m, shared);
      setCleared(message);
      session.setEditorStatus(message);
    } catch {
      setError(m.failed);
    } finally {
      setIsBusy(false);
    }
  }

  const clearLabel = isBusy ? m.clearing : m.clear;
  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        if (!isBusy) onOpenChange(next);
      }}
    >
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup aria-busy={isBusy}>
            <DialogTitle>{m.title}</DialogTitle>
            <DialogDescription>{m.description}</DialogDescription>
            {error === undefined ? null : (
              <p className="m-0 mt-4 text-sm text-danger" role="alert">
                {error}
              </p>
            )}
            {cleared === undefined ? null : (
              <p className="m-0 mt-4 text-sm" role="status">
                {cleared}
              </p>
            )}
            <DialogActions>
              {cleared === undefined ? (
                <>
                  <Button type="button" size="sm" disabled={isBusy} onClick={() => onOpenChange(false)}>
                    {t.common.cancel}
                  </Button>
                  <Button type="button" size="sm" variant="danger" disabled={isBusy} onClick={() => void clear()}>
                    {clearLabel}
                  </Button>
                </>
              ) : (
                <Button type="button" size="sm" variant="primary" onClick={() => onOpenChange(false)}>
                  {t.common.close}
                </Button>
              )}
            </DialogActions>
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}
