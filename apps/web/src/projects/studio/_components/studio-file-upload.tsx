"use client";

import { useRef, useState } from "react";
import type { RefObject } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { Input } from "#src/components/ui/input.tsx";
import { DialogActions, DialogBackdrop, DialogDescription, DialogPopup, DialogPortal, DialogRoot, DialogTitle, DialogViewport } from "#src/components/ui/dialog.tsx";
import { candidatesFromFiles } from "#src/projects/_utils/dropped-files.ts";
import { planProjectUpload, ProjectImportError, readUploadCandidates } from "#src/projects/_utils/project-file-import.ts";
import type { ProjectUploadCandidate } from "#src/projects/_utils/project-file-import.ts";
import { forgetEditorDraft } from "@/projects/studio/_utils/editor-tabs.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import type { RuntimeBundleFile } from "#src/runtime/runtime-adapter.ts";

const CONFLICT_PREVIEW_LIMIT = 5;

type PickKind = "files" | "folder";

interface PendingConflict {
  readonly files: readonly RuntimeBundleFile[];
  readonly conflicts: readonly string[];
}

export interface StudioFileUpload {
  readonly isUploading: boolean;
  /** Uploads files dropped from the operating system into `targetDirectory` ("" is the Project root). */
  dropFiles(targetDirectory: string, candidates: Promise<readonly ProjectUploadCandidate[]>): void;
  /** Opens the file or folder picker; what is picked lands in `targetDirectory`. */
  pickFiles(targetDirectory: string, kind: PickKind): void;
}

interface UploadControls {
  readonly upload: StudioFileUpload;
  readonly pending: PendingConflict | undefined;
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
  readonly folderInputRef: RefObject<HTMLInputElement | null>;
  onPicked(files: FileList | null): void;
  resolveConflict(choice: "overwrite" | "skip" | "cancel"): void;
}

/**
 * Uploads files from the user's computer into the Local Draft, the same place
 * editor changes go: the next server Save takes them, and the virtual kernel
 * picks them up from the workspace like any other edit.
 */
export function useStudioFileUpload(session: StudioShellSession): UploadControls {
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const targetRef = useRef("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<PendingConflict>();
  const [isUploading, setIsUploading] = useState(false);
  const uploadingRef = useRef(false);

  async function upload(targetDirectory: string, candidates: Promise<readonly ProjectUploadCandidate[]>): Promise<void> {
    const current = sessionRef.current;
    const adapter = current.adapterRef.current;
    if (!adapter || !current.canWriteLocalDraft || uploadingRef.current) return;
    uploadingRef.current = true;
    setIsUploading(true);
    current.setEditorStatus("파일을 읽는 중…");
    try {
      const { files } = await readUploadCandidates(await candidates, targetDirectory);
      current.persistSelectedEditorToDraft(adapter);
      current.persistSplitDraft(adapter);
      const plan = planProjectUpload(adapter.workspace.getState().files, files);
      if (plan.conflicts.length > 0) {
        current.setEditorStatus("같은 이름의 파일이 있어 확인이 필요합니다");
        setPending({ files, conflicts: plan.conflicts });
        return;
      }
      writeFiles(files);
    } catch (cause) {
      current.setEditorStatus("파일을 올리지 못했습니다");
      current.setError(cause instanceof ProjectImportError ? cause.message : "파일을 올리지 못했습니다. 파일을 읽을 수 있는지 확인하고 다시 시도하세요.");
    } finally {
      uploadingRef.current = false;
      setIsUploading(false);
    }
  }

  function writeFiles(files: readonly RuntimeBundleFile[]): void {
    const current = sessionRef.current;
    const adapter = current.adapterRef.current;
    if (!adapter) return;
    const existing = new Set(adapter.workspace.getState().files.map((file) => file.path));
    try {
      current.setRuntime(adapter.workspace.writeFiles(files));
    } catch {
      current.setEditorStatus("파일을 올리지 못했습니다");
      current.setError("파일을 로컬 초안에 쓰지 못했습니다. 경로와 프로젝트 용량 제한을 확인하세요.");
      current.setWorkspace(adapter.workspace.getState());
      return;
    }
    const workspace = adapter.workspace.getState();
    current.setWorkspace(workspace);
    // Uploaded content replaces any unapplied edit to the same file.
    for (const file of files) current.editorDraftsRef.current = forgetEditorDraft(current.editorDraftsRef.current, file.path);
    current.setEditorDrafts(current.editorDraftsRef.current);
    const isText = (path: string | undefined) => workspace.files.some((file) => file.path === path && file.kind === "text");
    const written = new Set(files.map((file) => file.path));
    const { selectedPath, splitPath } = current;
    if (selectedPath !== undefined && written.has(selectedPath) && isText(selectedPath)) current.showEditorText(adapter.workspace.readText(selectedPath));
    if (splitPath !== undefined && splitPath !== selectedPath && written.has(splitPath) && isText(splitPath)) current.showSplitText(adapter.workspace.readText(splitPath));
    for (const file of files) current.hotUpdatePreviews(file.path, existing.has(file.path) ? "content" : "create");
    current.setHasUnpublishedChanges(true);
    current.setError(undefined);
    current.setEditorStatus(`파일 ${files.length}개를 올렸습니다 · 로컬 초안`);
  }

  function resolveConflict(choice: "overwrite" | "skip" | "cancel"): void {
    const conflict = pending;
    setPending(undefined);
    if (conflict === undefined) return;
    if (choice === "cancel") {
      sessionRef.current.setEditorStatus("파일 올리기를 취소했습니다");
      return;
    }
    const skipped = new Set(conflict.conflicts);
    const files = choice === "overwrite" ? conflict.files : conflict.files.filter((file) => !skipped.has(file.path));
    if (files.length === 0) {
      sessionRef.current.setEditorStatus("새로 올릴 파일이 없습니다");
      return;
    }
    writeFiles(files);
  }

  function pickFiles(targetDirectory: string, kind: PickKind): void {
    targetRef.current = targetDirectory;
    (kind === "folder" ? folderInputRef : fileInputRef).current?.click();
  }

  function onPicked(list: FileList | null): void {
    const files = list === null ? [] : Array.from(list);
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (folderInputRef.current) folderInputRef.current.value = "";
    if (files.length === 0) return;
    void upload(targetRef.current, Promise.resolve(candidatesFromFiles(files)));
  }

  return {
    upload: {
      isUploading,
      dropFiles: (targetDirectory, candidates) => void upload(targetDirectory, candidates),
      pickFiles
    },
    pending,
    fileInputRef,
    folderInputRef,
    onPicked,
    resolveConflict
  };
}

/** The hidden pickers and the overwrite question; render once next to the file tree. */
export function StudioFileUploadControls({ controls }: Readonly<{ controls: UploadControls }>) {
  const { fileInputRef, folderInputRef, onPicked, pending, resolveConflict } = controls;
  const shown = pending?.conflicts.slice(0, CONFLICT_PREVIEW_LIMIT) ?? [];
  const hidden = (pending?.conflicts.length ?? 0) - shown.length;
  const newCount = (pending?.files.length ?? 0) - (pending?.conflicts.length ?? 0);
  return (
    <>
      <Input ref={fileInputRef} className="hidden" type="file" multiple aria-hidden="true" tabIndex={-1} data-testid="studio-upload-files" onChange={(event) => onPicked(event.currentTarget.files)} />
      <Input
        ref={(node) => {
          folderInputRef.current = node;
          if (node) node.webkitdirectory = true;
        }}
        className="hidden"
        type="file"
        aria-hidden="true"
        tabIndex={-1}
        data-testid="studio-upload-folder"
        onChange={(event) => onPicked(event.currentTarget.files)}
      />
      <DialogRoot open={pending !== undefined} onOpenChange={(open) => { if (!open) resolveConflict("cancel"); }}>
        <DialogPortal>
          <DialogBackdrop />
          <DialogViewport>
            <DialogPopup>
              <DialogTitle>같은 이름의 파일이 {pending?.conflicts.length ?? 0}개 있습니다</DialogTitle>
              <DialogDescription>
                덮어쓰면 로컬 초안의 파일이 올린 파일로 바뀝니다. 서버 저장본은 다음에 서버에 저장할 때 바뀝니다.
                {newCount > 0 ? ` 새 파일 ${newCount}개는 어느 쪽이든 추가됩니다.` : null}
              </DialogDescription>
              <ul className="m-0 mt-3 grid list-none gap-1 p-0 font-mono text-xs text-muted-foreground">
                {shown.map((path) => <li className="truncate" key={path} title={path}>{path}</li>)}
                {hidden > 0 ? <li>외 {hidden}개</li> : null}
              </ul>
              <DialogActions>
                <Button type="button" size="sm" onClick={() => resolveConflict("cancel")}>취소</Button>
                <Button type="button" size="sm" onClick={() => resolveConflict("skip")}>건너뛰기</Button>
                <Button type="button" size="sm" variant="primary" onClick={() => resolveConflict("overwrite")}>덮어쓰기</Button>
              </DialogActions>
            </DialogPopup>
          </DialogViewport>
        </DialogPortal>
      </DialogRoot>
    </>
  );
}
