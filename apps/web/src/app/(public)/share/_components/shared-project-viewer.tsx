"use client";

import dynamic from "next/dynamic";
import { useMemo } from "react";

import { sharedFileView, workspaceFileList } from "@/app/(public)/share/_utils/shared-files.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ProjectFileTree } from "@/projects/_components/project-file-tree.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useLocale, useMessages } from "#src/i18n/i18n-provider.tsx";

import type { RuntimeBundleFile } from "@/runtime/runtime-adapter.ts";

const ProjectMonacoEditor = dynamic(
  () => import("@/projects/_components/project-monaco-editor.tsx").then((module) => module.ProjectMonacoEditor),
  {
    loading: () => <PreparingCode />,
    ssr: false
  }
);

function PreparingCode() {
  const s = useMessages().publicPages.share;
  return (
    <div className="grid h-full place-items-center text-sm text-muted-foreground" role="status">
      {s.preparingCode}
    </div>
  );
}

const NO_PATHS: ReadonlySet<string> = new Set();
const NO_DIRECTORIES: readonly string[] = [];
const ignore = () => undefined;

export function SharedProjectViewer({
  files,
  onSelect,
  projectKey,
  selectedPath
}: Readonly<{
  files: readonly RuntimeBundleFile[];
  onSelect: (path: string) => void;
  projectKey: string;
  selectedPath: string | undefined;
}>) {
  const t = useMessages();
  const s = t.publicPages.share;
  const locale = useLocale();
  const workspaceFiles = useMemo(() => workspaceFileList(files), [files]);
  const view = useMemo(() => sharedFileView(files, selectedPath), [files, selectedPath]);

  if (files.length === 0) {
    return <p className="m-0 p-5 text-sm text-muted-foreground">{s.noFiles}</p>;
  }

  return (
    <div className="grid h-[min(36rem,70vh)] min-h-80 grid-cols-[minmax(12rem,16rem)_minmax(0,1fr)] max-[48rem]:h-auto max-[48rem]:grid-cols-1">
      <nav
        aria-label={s.files}
        className="min-h-0 overflow-auto border-r border-border p-2 max-[48rem]:max-h-64 max-[48rem]:border-r-0 max-[48rem]:border-b"
      >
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
      <section
        aria-label={selectedPath ?? s.fileContent}
        className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] max-[48rem]:h-[28rem]"
      >
        <p className="m-0 truncate border-b border-border px-3 py-2 font-mono text-xs text-muted-foreground">
          {selectedPath ?? s.chooseFile}
        </p>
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
        {view.kind === "binary" ? (
          <p className="m-0 p-5 text-sm text-muted-foreground">
            {formatMessage(s.binaryFile, { size: view.sizeBytes.toLocaleString(locale) })}
          </p>
        ) : null}
        {view.kind === "missing" ? <p className="m-0 p-5 text-sm text-muted-foreground">{s.chooseFileHint}</p> : null}
      </section>
    </div>
  );
}

export function SharedFilesFailure({ message, onRetry }: Readonly<{ message: string; onRetry: () => void }>) {
  const t = useMessages();
  return (
    <div className="grid gap-3 p-5">
      <SystemStateMessage tone="danger">{message}</SystemStateMessage>
      <Button className="justify-self-start" onClick={onRetry}>
        {t.common.retry}
      </Button>
    </div>
  );
}
