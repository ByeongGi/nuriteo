import { ApiError } from "@nuriteo/api-client";
import type {
  ProjectChangeBase,
  ProjectFileChange,
  ProjectFileChangeStatus,
  ProjectFileSide
} from "@nuriteo/api-client";

import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

type GitWorkflowMessages = Pick<Messages, "gitWorkflow">;

export type DiffLayout = "inline" | "side-by-side";

/** The label of a change status in the viewer's language. */
export function changeStatusLabel(status: ProjectFileChangeStatus, t: GitWorkflowMessages = ko): string {
  return t.gitWorkflow.diff[status];
}

export const CHANGE_STATUS_TONE: Readonly<Record<ProjectFileChangeStatus, "danger" | "success" | "warning">> = {
  added: "success",
  deleted: "danger",
  modified: "warning"
};

/** Text shown in one pane of the diff editor; `undefined` means the pane cannot show this side. */
export function diffSideText(side: ProjectFileSide): string | undefined {
  if (side.kind === "absent") return "";
  if (side.kind === "text") return side.text ?? "";
  return undefined;
}

/** Explains why a file cannot be shown as a line diff, or `undefined` when it can. */
export function unreadableSideMessage(
  base: ProjectFileSide,
  current: ProjectFileSide,
  t: GitWorkflowMessages = ko
): string | undefined {
  if (base.kind === "binary" || current.kind === "binary") return t.gitWorkflow.diff.binaryUnreadable;
  if (base.kind === "too_large" || current.kind === "too_large") return t.gitWorkflow.diff.tooLarge;
  return undefined;
}

export function changeSummary(files: readonly ProjectFileChange[], t: GitWorkflowMessages = ko): string {
  const d = t.gitWorkflow.diff;
  if (files.length === 0) return d.noChanges;
  const count = (status: ProjectFileChangeStatus) => files.filter((file) => file.status === status).length;
  const parts = (["modified", "added", "deleted"] as const)
    .map((status) => [changeStatusLabel(status, t), count(status)] as const)
    .filter(([, value]) => value > 0)
    .map(([label, value]) => formatMessage(d.summaryPart, { count: value, label }));
  return formatMessage(d.summary, { count: files.length, parts: parts.join(" · ") });
}

export function changeBaseDescription(base: ProjectChangeBase, t: GitWorkflowMessages = ko): string {
  const d = t.gitWorkflow.diff;
  if (base.kind === "git") return formatMessage(d.baseGit, { branch: base.branch, sha: base.commitSha.slice(0, 12) });
  if (base.kind === "version") return formatMessage(d.baseVersion, { name: base.versionName });
  return d.baseNone;
}

export function formatChangeSize(file: ProjectFileChange): string {
  const bytes = (value: number | null) => (value === null ? "—" : formatSize(value));
  if (file.status === "added") return bytes(file.currentBytes);
  if (file.status === "deleted") return bytes(file.baseBytes);
  return `${bytes(file.baseBytes)} → ${bytes(file.currentBytes)}`;
}

function formatSize(value: number): string {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${(value / 1_024).toFixed(1)} KiB`;
  return `${(value / 1_048_576).toFixed(1)} MiB`;
}

export function changeFailureMessage(error: unknown, t: GitWorkflowMessages = ko): string {
  const d = t.gitWorkflow.diff;
  if (error instanceof ApiError) {
    if (error.status === 404) return d.failureNotFound;
    if (error.status === 409) return d.failureConflict;
    if (error.status === 412) return d.failureRemoteChanged;
    if (error.status === 401 || error.status === 403) return d.failureForbidden;
    if (error.status === 413) return d.failureTooLarge;
  }
  return d.failureGeneric;
}
