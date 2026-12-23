"use client";

import { useState } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { CheckboxField } from "#src/components/ui/checkbox.tsx";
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
import { RadioCardGroup } from "#src/components/ui/radio-group.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/ko.ts";
import { createRetryableLazyFeature } from "#src/lib/retryable-lazy-feature.ts";
import { projectContentErrorCode } from "@/projects/studio/_utils/studio-shell-labels.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import type { RuntimeBundleFile } from "#src/runtime/runtime-adapter.ts";

type DownloadSource = "draft" | "saved";

const exportFeature = createRetryableLazyFeature(() => import("#src/projects/_utils/project-zip-export.ts"));
const resumeFeature = createRetryableLazyFeature(() => import("#src/resume/project-content.ts"));

function sourceOptions(d: Messages["studioSession"]["download"], hasDraft: boolean) {
  return [
    {
      value: "draft",
      label: d.draftLabel,
      description: hasDraft ? d.draftDescription : d.draftNeedsWorkspace,
      disabled: !hasDraft
    },
    { value: "saved", label: d.savedLabel, description: d.savedDescription }
  ] as const;
}

/** Packs the Project into a .zip from the Local Draft or from the saved server version. */
export function StudioProjectDownloadDialog({
  onOpenChange,
  open,
  session
}: Readonly<{
  onOpenChange: (open: boolean) => void;
  open: boolean;
  session: StudioShellSession;
}>) {
  const t = useMessages();
  const d = t.studioSession.download;
  const hasDraft = session.hasWorkspace && session.adapterRef.current !== undefined;
  const [source, setSource] = useState<DownloadSource>(hasDraft ? "draft" : "saved");
  const [excludeBuildOutputs, setExcludeBuildOutputs] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string>();
  const effectiveSource: DownloadSource = hasDraft ? source : "saved";
  const options = sourceOptions(d, hasDraft);

  async function download(): Promise<void> {
    setIsBusy(true);
    setError(undefined);
    try {
      const { files, version } =
        effectiveSource === "draft" ? { files: draftFiles(session), version: undefined } : await savedFiles(session);
      const { createProjectZip, projectZipFileName } = await exportFeature.load();
      const zip = await createProjectZip(files, { excludeBuildOutputs, rootFolder: session.project.slug });
      saveBlob(
        new Blob([zip.bytes], { type: "application/zip" }),
        projectZipFileName(session.project.slug, effectiveSource, version)
      );
      const excluded = zip.excludedCount > 0 ? formatMessage(d.excluded, { count: zip.excludedCount }) : "";
      session.setEditorStatus(`${formatMessage(d.downloaded, { count: zip.fileCount })}${excluded}`);
      onOpenChange(false);
    } catch (cause) {
      setError(downloadErrorMessage(cause, d));
    } finally {
      setIsBusy(false);
    }
  }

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
            <DialogTitle>{d.title}</DialogTitle>
            <DialogDescription>{d.description}</DialogDescription>
            <div className="mt-4 grid gap-4">
              <RadioCardGroup
                disabled={isBusy}
                label={d.source}
                name="download-source"
                options={options}
                value={effectiveSource}
                onValueChange={setSource}
              />
              <CheckboxField
                checked={excludeBuildOutputs}
                description={d.excludeBuildDescription}
                disabled={isBusy}
                label={d.excludeBuild}
                onCheckedChange={setExcludeBuildOutputs}
              />
              {error === undefined ? null : (
                <p className="m-0 text-sm text-danger" role="alert">
                  {error}
                </p>
              )}
            </div>
            <DialogActions>
              <Button type="button" size="sm" disabled={isBusy} onClick={() => onOpenChange(false)}>
                {t.common.cancel}
              </Button>
              <Button type="button" size="sm" variant="primary" disabled={isBusy} onClick={() => void download()}>
                {isBusy ? d.zipping : d.download}
              </Button>
            </DialogActions>
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}

/** The Local Draft with editor changes not yet applied laid over it, without applying them. */
function draftFiles(session: StudioShellSession): readonly RuntimeBundleFile[] {
  const adapter = session.adapterRef.current;
  if (adapter === undefined) throw new Error("The workspace is not running.");
  const encoder = new TextEncoder();
  const pending = session.editorDraftsRef.current.pending;
  return adapter.workspace.exportBundleFiles().map((file) => {
    const content = pending.get(file.path);
    return content === undefined ? file : { ...file, kind: "text" as const, bytes: encoder.encode(content) };
  });
}

async function savedFiles(
  session: StudioShellSession
): Promise<{ readonly files: readonly RuntimeBundleFile[]; readonly version: number }> {
  const { resumeProjectContent } = await resumeFeature.load();
  const { project } = session;
  const content = await resumeProjectContent({
    ownerType: project.ownerType,
    ownerId: project.ownerId,
    projectId: project.id,
    storageScopeId: project.storageScopeId
  });
  return { files: content.files, version: content.descriptor.projectVersion };
}

function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Give the browser a moment to start the download before the URL goes away.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function downloadErrorMessage(cause: unknown, d: Messages["studioSession"]["download"]): string {
  const code = projectContentErrorCode(cause);
  if (code === "RESUME_NOT_SAVED") return d.notSaved;
  if (code === "RESUME_AUTHENTICATION_REQUIRED") return d.authRequired;
  if (code === "RESUME_LIMIT_EXCEEDED") return d.tooLarge;
  if (code !== null) return d.fetchFailed;
  return d.zipFailed;
}
