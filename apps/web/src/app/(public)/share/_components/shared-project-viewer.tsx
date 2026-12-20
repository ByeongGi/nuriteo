"use client";

import dynamic from "next/dynamic";
import { useMemo } from "react";

import { sharedFileView, workspaceFileList } from "@/app/(public)/share/_utils/shared-files.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ProjectFileTree } from "@/projects/_components/project-file-tree.tsx";

import type { RuntimeBundleFile } from "@/runtime/runtime-adapter.ts";

const ProjectMonacoEditor = dynamic(
  () => import("@/projects/_components/project-monaco-editor.tsx").then((module) => module.ProjectMonacoEditor),
  {
    loading: () => <div className="grid h-full place-items-center text-sm text-muted-foreground" role="status">코드 보기를 준비하는 중…</div>,
    ssr: false
  }
);

const NO_PATHS: ReadonlySet<string> = new Set();
const NO_DIRECTORIES: readonly string[] = [];
const ignore = () => undefined;

export function SharedProjectViewer({ files, onSelect, projectKey, selectedPath }: Readonly<{
  files: readonly RuntimeBundleFile[];
  onSelect: (path: string) => void;
  projectKey: string;
  selectedPath: string | undefined;
}>) {
  const workspaceFiles = useMemo(() => workspaceFileList(files), [files]);
  const view = useMemo(() => sharedFileView(files, selectedPath), [files, selectedPath]);

  if (files.length === 0) {
    return <p className="m-0 p-5 text-sm text-muted-foreground">아직 저장된 파일이 없습니다.</p>;
  }

  return (
    <div className="grid h-[min(36rem,70vh)] min-h-80 grid-cols-[minmax(12rem,16rem)_minmax(0,1fr)] max-[48rem]:h-auto max-[48rem]:grid-cols-1">
      <nav aria-label="파일" className="min-h-0 overflow-auto border-r border-border p-2 max-[48rem]:max-h-64 max-[48rem]:border-r-0 max-[48rem]:border-b">
        {/* canWrite=false keeps every mutating tree action disabled; the handlers are never reached. */}
        <ProjectFileTree
          canWrite={false}
          directories={NO_DIRECTORIES}
          dirtyPaths={NO_PATHS}
          files={workspaceFiles}
          onCopyPath={(path) => void navigator.clipboard.writeText(path).catch(ignore)}
          onCreateDirectory={ignore}
          onCreateInDirectory={ignore}
          onDelete={ignore}
          onDropFiles={ignore}
          onMove={ignore}
          onOpenInSplit={onSelect}
          onPin={onSelect}
          onRename={ignore}
          onSelect={onSelect}
          onUploadInDirectory={ignore}
          selectedPath={selectedPath}
        />
      </nav>
      <section aria-label={selectedPath ?? "파일 내용"} className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] max-[48rem]:h-[28rem]">
        <p className="m-0 truncate border-b border-border px-3 py-2 font-mono text-xs text-muted-foreground">{selectedPath ?? "파일을 고르세요"}</p>
        {view.kind === "text" && selectedPath !== undefined ? (
          <ProjectMonacoEditor
            onChange={ignore}
            path={selectedPath}
            projectKey={projectKey}
            readOnly
            themePreference="system"
            value={view.text}
            workspaceFiles={workspaceFiles}
          />
        ) : null}
        {view.kind === "binary" ? <p className="m-0 p-5 text-sm text-muted-foreground">{`바이너리 파일이라 내용을 표시하지 않습니다. (${view.sizeBytes.toLocaleString("ko-KR")}바이트)`}</p> : null}
        {view.kind === "missing" ? <p className="m-0 p-5 text-sm text-muted-foreground">왼쪽에서 파일을 고르면 내용이 여기에 표시됩니다.</p> : null}
      </section>
    </div>
  );
}

export function SharedFilesFailure({ message, onRetry }: Readonly<{ message: string; onRetry: () => void }>) {
  return (
    <div className="grid gap-3 p-5">
      <SystemStateMessage tone="danger">{message}</SystemStateMessage>
      <Button className="justify-self-start" onClick={onRetry}>다시 시도</Button>
    </div>
  );
}
