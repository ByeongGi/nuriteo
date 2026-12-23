"use client";

import type { ProjectFileChange, ProjectFileDiff } from "@nuriteo/api-client";
import dynamic from "next/dynamic";
import { useEffect, useState } from "react";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SegmentedControl } from "@/components/ui/segmented-control.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import {
  CHANGE_STATUS_TONE,
  changeStatusLabel,
  changeFailureMessage,
  diffSideText,
  formatChangeSize,
  unreadableSideMessage
} from "@/projects/_utils/project-changes.ts";
import type { DiffLayout } from "@/projects/_utils/project-changes.ts";

const ProjectDiffEditor = dynamic(
  () => import("@/projects/_components/project-diff-editor.tsx").then((module) => module.ProjectDiffEditor),
  {
    loading: () => <DiffEditorLoading />,
    ssr: false
  }
);

function DiffEditorLoading() {
  const d = useMessages().gitWorkflow.diff;
  return (
    <p className="m-0 text-sm text-muted-foreground" role="status">
      {d.preparing}
    </p>
  );
}

interface Props {
  readonly emptyText: string;
  readonly files: readonly ProjectFileChange[];
  readonly loadFile: (path: string) => Promise<ProjectFileDiff>;
  /** Labels for the two panes, e.g. the base commit and the server save. */
  readonly sideLabels: readonly [string, string];
  readonly revert?:
    | {
        readonly disabled: boolean;
        readonly onRevert: (path: string) => void;
      }
    | undefined;
}

/** A changed-file list with a Monaco diff of the selected file. */
export function ProjectChangesView({ emptyText, files, loadFile, revert, sideLabels }: Props) {
  const t = useMessages();
  const d = useMessages().gitWorkflow.diff;
  const layoutOptions = [
    { label: d.sideBySide, value: "side-by-side" },
    { label: d.inline, value: "inline" }
  ] as const;
  const [selected, setSelected] = useState<string>();
  const [diff, setDiff] = useState<ProjectFileDiff>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [layout, setLayout] = useState<DiffLayout>("side-by-side");
  const selectedFile = files.find((file) => file.path === selected);

  useEffect(() => {
    if (selected !== undefined && !files.some((file) => file.path === selected)) {
      setSelected(undefined);
      setDiff(undefined);
    }
  }, [files, selected]);

  async function open(file: ProjectFileChange) {
    setSelected(file.path);
    setDiff(undefined);
    setError(undefined);
    if (file.binary) return;
    setLoading(true);
    try {
      setDiff(await loadFile(file.path));
    } catch (cause) {
      setError(changeFailureMessage(cause, t));
    } finally {
      setLoading(false);
    }
  }

  if (files.length === 0) return <EmptyState title={d.emptyTitle}>{emptyText}</EmptyState>;

  return (
    <div className="grid min-w-0 gap-4">
      <ol
        aria-label={d.fileList}
        className="m-0 grid max-h-72 list-none overflow-y-auto rounded-md border border-muted-border p-0"
      >
        {files.map((file) => (
          <li className="[&+&]:border-t [&+&]:border-muted-border" key={file.path}>
            <Button
              aria-current={file.path === selected ? "true" : undefined}
              className="w-full min-w-0 justify-start gap-3 rounded-none border-0 px-3 py-2 text-left font-normal shadow-none aria-[current=true]:bg-selected"
              variant="ghost"
              onClick={() => void open(file)}
            >
              <Badge size="sm" tone={CHANGE_STATUS_TONE[file.status]} variant="status">
                {changeStatusLabel(file.status, t)}
              </Badge>
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>
                {file.path}
              </span>
              {file.binary ? <Badge size="sm">{d.binary}</Badge> : null}
              <span className="shrink-0 text-xs text-muted-foreground">{formatChangeSize(file)}</span>
            </Button>
          </li>
        ))}
      </ol>
      {selectedFile === undefined ? (
        <p className="m-0 text-sm text-muted-foreground">{d.selectFile}</p>
      ) : (
        <section aria-label={formatMessage(d.fileCompare, { path: selectedFile.path })} className="grid min-w-0 gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <strong className="min-w-0 truncate font-mono text-sm" title={selectedFile.path}>
              {selectedFile.path}
            </strong>
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                aria-label={d.layout}
                options={layoutOptions}
                value={layout}
                onValueChange={setLayout}
              />
              {revert !== undefined && (
                <Button
                  disabled={revert.disabled}
                  size="sm"
                  variant="ghost"
                  onClick={() => revert.onRevert(selectedFile.path)}
                >
                  {d.revertFile}
                </Button>
              )}
            </div>
          </div>
          <FileDiffBody
            binary={selectedFile.binary}
            diff={diff}
            error={error}
            layout={layout}
            loading={loading}
            sideLabels={sideLabels}
          />
        </section>
      )}
    </div>
  );
}

function FileDiffBody({
  binary,
  diff,
  error,
  layout,
  loading,
  sideLabels
}: Readonly<{
  binary: boolean;
  diff: ProjectFileDiff | undefined;
  error: string | undefined;
  layout: DiffLayout;
  loading: boolean;
  sideLabels: readonly [string, string];
}>) {
  const t = useMessages();
  const d = useMessages().gitWorkflow.diff;
  if (binary) return <p className="m-0 text-sm text-muted-foreground">{d.binaryUnreadable}</p>;
  if (error !== undefined) return <Feedback tone="error">{error}</Feedback>;
  if (loading || diff === undefined)
    return (
      <p className="m-0 text-sm text-muted-foreground" role="status">
        {d.loadingFile}
      </p>
    );
  const unreadable = unreadableSideMessage(diff.base, diff.current, t);
  const original = diffSideText(diff.base);
  const modified = diffSideText(diff.current);
  if (unreadable !== undefined || original === undefined || modified === undefined) {
    return <p className="m-0 text-sm text-muted-foreground">{unreadable}</p>;
  }
  return (
    <>
      <p className="m-0 flex justify-between text-xs text-muted-foreground">
        <span>{sideLabels[0]}</span>
        <span>{sideLabels[1]}</span>
      </p>
      <ProjectDiffEditor layout={layout} modified={modified} original={original} path={diff.path} />
    </>
  );
}
