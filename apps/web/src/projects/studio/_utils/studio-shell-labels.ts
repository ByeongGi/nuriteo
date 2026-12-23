import type { Project } from "@nuriteo/api-client";

import { PROJECT_TEMPLATE_NAMES } from "@/projects/_utils/project-templates.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";
import type { StudioConsoleEntry } from "@/projects/studio/_utils/preview-console.ts";
import type { RuntimeRecoveryActionKind, RuntimeViewState } from "#src/runtime/runtime-adapter.ts";

export function workbenchLayoutClass({
  editorOpen = true,
  focusMode,
  previewOpen,
  sidebarOpen
}: Readonly<{
  editorOpen?: boolean;
  focusMode: boolean;
  previewOpen: boolean;
  sidebarOpen: boolean;
}>): string {
  if (focusMode || !editorOpen) return "grid-cols-[minmax(0,1fr)]";
  if (!sidebarOpen && !previewOpen) {
    return "grid-cols-[3rem_minmax(0,1fr)]";
  }
  if (!sidebarOpen) {
    return "grid-cols-[3rem_minmax(24rem,1fr)_var(--studio-preview-width)] max-[72rem]:grid-cols-[3rem_minmax(0,1fr)] max-[72rem]:grid-rows-[minmax(28rem,1fr)_24rem]";
  }
  if (!previewOpen) {
    return "grid-cols-[3rem_var(--studio-sidebar-width)_minmax(0,1fr)]";
  }
  return "grid-cols-[3rem_var(--studio-sidebar-width)_minmax(24rem,1fr)_var(--studio-preview-width)] max-[72rem]:grid-cols-[3rem_14rem_minmax(0,1fr)] max-[72rem]:grid-rows-[minmax(28rem,1fr)_24rem]";
}

export interface StudioSaveState {
  readonly label: string;
  readonly tone: "danger" | "progress" | "success" | "warning";
}

type StudioMessages = Pick<Messages, "studio">;

export function studioSaveState(
  {
    hasLocalOnlyChanges,
    isSaving,
    saveFailed
  }: Readonly<{
    hasLocalOnlyChanges: boolean;
    isSaving: boolean;
    saveFailed: boolean;
  }>,
  t: StudioMessages = ko
): StudioSaveState {
  const labels = t.studio.saveState;
  if (isSaving) return { label: labels.saving, tone: "progress" };
  if (saveFailed) return { label: labels.failed, tone: "danger" };
  if (hasLocalOnlyChanges) return { label: labels.unsaved, tone: "warning" };
  return { label: labels.saved, tone: "success" };
}

export interface StudioRunState {
  readonly label: string;
  readonly tone: "danger" | "neutral" | "progress" | "success";
}

export function studioRunState(
  state: Readonly<{
    hasError: boolean;
    hasWorkspace: boolean;
    isArchived: boolean;
    isPreviewReady: boolean;
    isRunningPreview: boolean;
    isServerStopped: boolean;
    isStarting: boolean;
  }>,
  t: StudioMessages = ko
): StudioRunState {
  const labels = t.studio.runState;
  if (state.isArchived) return { label: labels.archived, tone: "neutral" };
  if (state.isStarting) return { label: labels.starting, tone: "progress" };
  if (!state.hasWorkspace)
    return state.hasError ? { label: labels.failed, tone: "danger" } : { label: labels.stopped, tone: "neutral" };
  if (state.isRunningPreview) return { label: labels.devServerStarting, tone: "progress" };
  if (state.isServerStopped) return { label: labels.devServerStopped, tone: "danger" };
  if (state.isPreviewReady) return { label: labels.running, tone: "success" };
  return { label: labels.previewOff, tone: "neutral" };
}

const CAUSE_IN_MESSAGE = new Set(["RUNTIME_PREVIEW_FAILED", "RUNTIME_RECOVERY_FAILED"]);

export function runtimeDiagnosticCopy(
  { code, message }: Readonly<{ code: string; message: string }>,
  t: Pick<Messages, "studioSession"> = ko
): { readonly detail: string; readonly message: string } {
  const diagnostics: Readonly<Record<string, string>> = t.studioSession.diagnostics;
  const translated = Object.hasOwn(diagnostics, code) ? diagnostics[code] : undefined;
  if (translated === undefined) return { detail: code, message };
  return { detail: CAUSE_IN_MESSAGE.has(code) ? `${code} · ${message}` : code, message: translated };
}

export function previewConsoleTone(level: StudioConsoleEntry["level"], source: StudioConsoleEntry["source"]): string {
  if (level === "error") return "text-danger";
  if (level === "warn") return "text-warning";
  if (level === "debug" || source === "server") return "text-muted-foreground";
  return "text-foreground";
}

export function previewConsoleLevelLabel(
  level: StudioConsoleEntry["level"],
  t: Pick<Messages, "studioSession"> = ko
): string | undefined {
  if (level === "error") return t.studioSession.labels.consoleError;
  if (level === "warn") return t.studioSession.labels.consoleWarn;
  return undefined;
}

export function projectTemplateLabel(templateId: Project["templateId"]): string {
  return PROJECT_TEMPLATE_NAMES[templateId];
}

export function serverSavePhaseLabel(value: string, t: Pick<Messages, "studioSession"> = ko): string {
  const copy = t.studioSession.labels;
  const labels: Readonly<Record<string, string>> = {
    planning: copy.phasePlanning,
    creating: copy.phaseCreating,
    uploading: copy.phaseUploading,
    committing: copy.phaseCommitting,
    reconciling: copy.phaseReconciling
  };
  return (Object.hasOwn(labels, value) ? labels[value] : undefined) ?? value;
}

export function serverSaveFailureMessage(failure: "retry" | "stale", t: Pick<Messages, "studioSession"> = ko): string {
  return failure === "stale" ? t.studioSession.labels.saveStale : t.studioSession.labels.saveRetry;
}

/**
 * On the virtual kernel the shipped runtime's HMR never connects: the kernel's own dev server
 * picks up the synced file, so there is nothing to restart.
 */
export function savedDraftStatus(
  { hmrState, onKernel }: Readonly<{ hmrState: RuntimeViewState["hmrState"]; onKernel: boolean }>,
  t: Pick<Messages, "studioSession"> = ko
): string {
  const copy = t.studioSession.labels;
  if (hmrState === "connected") return copy.draftSavedHmr;
  return onKernel ? copy.draftSaved : copy.draftSavedRestart;
}

export function recoveryActionLabel(kind: RuntimeRecoveryActionKind, t: Pick<Messages, "studioSession"> = ko): string {
  const copy = t.studioSession.labels;
  if (kind === "clear-cache") return copy.recoverClearCache;
  if (kind === "reset-runtime") return copy.recoverResetRuntime;
  if (kind === "resolve-writer-conflict") return copy.recoverTakeEditing;
  if (kind === "restart-dev-server") return copy.recoverRestartDevServer;
  return copy.recoverRetryPreview;
}

export function runtimeErrorCode(value: unknown): string | null {
  if (!value || typeof value !== "object" || !("code" in value)) return null;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" && /^RUNTIME_[A-Z0-9_]{1,56}$/u.test(code) ? code : null;
}

export function projectContentErrorCode(value: unknown): string | null {
  if (!value || typeof value !== "object" || !("code" in value)) return null;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" && /^RESUME_[A-Z_]{1,48}$/u.test(code) ? code : null;
}

export function resumeErrorMessage(code: string, t: Pick<Messages, "studioSession"> = ko): string {
  const copy = t.studioSession.labels;
  if (code === "RESUME_AUTHENTICATION_REQUIRED") return copy.resumeAuth;
  if (code === "RESUME_NOT_SAVED") return copy.resumeNotSaved;
  if (code === "RESUME_CONTENT_UNAVAILABLE") return copy.resumeUnavailable;
  if (code === "RESUME_LIMIT_EXCEEDED") return copy.resumeLimit;
  if (code === "RESUME_INTEGRITY_FAILED") return copy.resumeIntegrity;
  if (code === "RESUME_ABORTED") return copy.resumeAborted;
  return copy.resumeFailed;
}
