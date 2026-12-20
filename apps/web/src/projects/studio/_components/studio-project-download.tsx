"use client";

import { useState } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { CheckboxField } from "#src/components/ui/checkbox.tsx";
import { DialogActions, DialogBackdrop, DialogDescription, DialogPopup, DialogPortal, DialogRoot, DialogTitle, DialogViewport } from "#src/components/ui/dialog.tsx";
import { RadioCardGroup } from "#src/components/ui/radio-group.tsx";
import { createRetryableLazyFeature } from "#src/lib/retryable-lazy-feature.ts";
import { projectContentErrorCode } from "@/projects/studio/_utils/studio-shell-labels.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import type { RuntimeBundleFile } from "#src/runtime/runtime-adapter.ts";

type DownloadSource = "draft" | "saved";

const exportFeature = createRetryableLazyFeature(() => import("#src/projects/_utils/project-zip-export.ts"));
const resumeFeature = createRetryableLazyFeature(() => import("#src/resume/project-content.ts"));

const SOURCE_OPTIONS = [
  { value: "draft", label: "지금 편집 중인 내용", description: "서버에 저장하지 않은 로컬 초안과 편집기 변경까지 담습니다." },
  { value: "saved", label: "서버 저장본", description: "마지막으로 서버에 저장한 버전만 담습니다." }
] as const;

/** Packs the Project into a .zip from the Local Draft or from the saved server version. */
export function StudioProjectDownloadDialog({ onOpenChange, open, session }: Readonly<{
  onOpenChange: (open: boolean) => void;
  open: boolean;
  session: StudioShellSession;
}>) {
  const hasDraft = session.hasWorkspace && session.adapterRef.current !== undefined;
  const [source, setSource] = useState<DownloadSource>(hasDraft ? "draft" : "saved");
  const [excludeBuildOutputs, setExcludeBuildOutputs] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string>();
  const effectiveSource: DownloadSource = hasDraft ? source : "saved";
  const options = SOURCE_OPTIONS.map((option) => option.value === "draft" && !hasDraft ? { ...option, disabled: true, description: "워크스페이스를 시작해야 고를 수 있습니다." } : option);

  async function download(): Promise<void> {
    setIsBusy(true);
    setError(undefined);
    try {
      const { files, version } = effectiveSource === "draft" ? { files: draftFiles(session), version: undefined } : await savedFiles(session);
      const { createProjectZip, projectZipFileName } = await exportFeature.load();
      const zip = await createProjectZip(files, { excludeBuildOutputs, rootFolder: session.project.slug });
      saveBlob(new Blob([zip.bytes], { type: "application/zip" }), projectZipFileName(session.project.slug, effectiveSource, version));
      session.setEditorStatus(`zip 파일을 내려받았습니다 · 파일 ${zip.fileCount}개${zip.excludedCount > 0 ? `, 제외 ${zip.excludedCount}개` : ""}`);
      onOpenChange(false);
    } catch (cause) {
      setError(downloadErrorMessage(cause));
    } finally {
      setIsBusy(false);
    }
  }

  return (
    <DialogRoot open={open} onOpenChange={(next) => { if (!isBusy) onOpenChange(next); }}>
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup aria-busy={isBusy}>
            <DialogTitle>프로젝트를 zip으로 내려받기</DialogTitle>
            <DialogDescription>node_modules와 .git 폴더는 넣지 않습니다. 받은 zip은 새 프로젝트를 만들 때 그대로 가져올 수 있습니다.</DialogDescription>
            <div className="mt-4 grid gap-4">
              <RadioCardGroup disabled={isBusy} label="내려받을 내용" name="download-source" options={options} value={effectiveSource} onValueChange={setSource} />
              <CheckboxField
                checked={excludeBuildOutputs}
                description="dist, build, .next, out, coverage 같은 빌드 결과 폴더를 뺍니다."
                disabled={isBusy}
                label="빌드 결과물 제외"
                onCheckedChange={setExcludeBuildOutputs}
              />
              {error === undefined ? null : <p className="m-0 text-sm text-danger" role="alert">{error}</p>}
            </div>
            <DialogActions>
              <Button type="button" size="sm" disabled={isBusy} onClick={() => onOpenChange(false)}>취소</Button>
              <Button type="button" size="sm" variant="primary" disabled={isBusy} onClick={() => void download()}>{isBusy ? "압축하는 중…" : "zip 내려받기"}</Button>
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

async function savedFiles(session: StudioShellSession): Promise<{ readonly files: readonly RuntimeBundleFile[]; readonly version: number }> {
  const { resumeProjectContent } = await resumeFeature.load();
  const { project } = session;
  const content = await resumeProjectContent({ ownerType: project.ownerType, ownerId: project.ownerId, projectId: project.id, storageScopeId: project.storageScopeId });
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

function downloadErrorMessage(cause: unknown): string {
  const code = projectContentErrorCode(cause);
  if (code === "RESUME_NOT_SAVED") return "아직 서버에 저장한 버전이 없습니다. 지금 편집 중인 내용으로 내려받거나 먼저 서버에 저장하세요.";
  if (code === "RESUME_AUTHENTICATION_REQUIRED") return "세션이 만료되었습니다. 다시 로그인한 뒤 내려받으세요.";
  if (code === "RESUME_LIMIT_EXCEEDED") return "서버 저장본이 브라우저에서 다룰 수 있는 크기를 넘어 내려받지 못했습니다.";
  if (code !== null) return "서버 저장본을 가져오지 못했습니다. 잠시 후 다시 시도하세요.";
  return "zip 파일을 만들지 못했습니다. 잠시 후 다시 시도하세요.";
}
