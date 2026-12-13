import type { Project } from "@nuriteo/api-client";

import type { StudioConsoleEntry } from "@/projects/studio/_utils/preview-console.ts";
import type { RuntimeRecoveryActionKind, RuntimeViewState } from "#src/runtime/runtime-adapter.ts";

export function workbenchLayoutClass({ focusMode, previewOpen, sidebarOpen }: Readonly<{
  focusMode: boolean;
  previewOpen: boolean;
  sidebarOpen: boolean;
}>): string {
  if (focusMode) return "grid-cols-[minmax(0,1fr)]";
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

export function commandKeyLabel(key: string): string {
  const isApple = typeof navigator !== "undefined" && /Mac|iPhone|iPad/u.test(navigator.platform);
  return isApple ? `⌘${key}` : `Ctrl+${key}`;
}

export interface StudioSaveState {
  readonly label: string;
  readonly tone: "danger" | "progress" | "success" | "warning";
}

export function studioSaveState({ hasLocalOnlyChanges, isSaving, saveFailed }: Readonly<{
  hasLocalOnlyChanges: boolean;
  isSaving: boolean;
  saveFailed: boolean;
}>): StudioSaveState {
  if (isSaving) return { label: "서버에 저장하는 중", tone: "progress" };
  if (saveFailed) return { label: "서버에 저장하지 못함", tone: "danger" };
  if (hasLocalOnlyChanges) return { label: "서버에 저장 안 됨", tone: "warning" };
  return { label: "서버에 저장됨", tone: "success" };
}

export interface StudioRunState {
  readonly label: string;
  readonly tone: "danger" | "neutral" | "progress" | "success";
}

export function studioRunState(state: Readonly<{
  hasError: boolean;
  hasWorkspace: boolean;
  isArchived: boolean;
  isPreviewReady: boolean;
  isRunningPreview: boolean;
  isServerStopped: boolean;
  isStarting: boolean;
}>): StudioRunState {
  if (state.isArchived) return { label: "보관됨", tone: "neutral" };
  if (state.isStarting) return { label: "준비하는 중", tone: "progress" };
  if (!state.hasWorkspace) return state.hasError ? { label: "시작하지 못함", tone: "danger" } : { label: "종료됨", tone: "neutral" };
  if (state.isRunningPreview) return { label: "개발 서버 시작 중", tone: "progress" };
  if (state.isServerStopped) return { label: "개발 서버 중지됨", tone: "danger" };
  if (state.isPreviewReady) return { label: "실행 중", tone: "success" };
  return { label: "미리보기 꺼짐", tone: "neutral" };
}

const DIAGNOSTIC_MESSAGES: Readonly<Record<string, string>> = {
  ELEASEHELD: "다른 탭에서 이 프로젝트를 편집하고 있습니다. 이 탭에서는 파일을 볼 수만 있습니다.",
  ELEASELOST: "다른 탭이 편집 권한을 가져갔습니다. 저장하지 않은 내용은 이 탭에 그대로 보이지만 여기서는 편집할 수 없습니다.",
  EOPFSQUOTA: "브라우저 저장 공간이 부족합니다. 패키지 캐시를 비워 공간을 확보하세요. 편집한 내용은 그대로입니다.",
  LOCAL_DRAFT_COORDINATION_UNAVAILABLE: "이 브라우저에서는 여러 탭의 편집을 안전하게 조율할 수 없어 읽기 전용으로 열었습니다.",
  RUNTIME_PREVIEW_FAILED: "미리보기를 시작하지 못했습니다. 편집한 내용은 그대로입니다.",
  RUNTIME_RECOVERY_FAILED: "복구 작업을 끝내지 못했습니다. 편집한 내용은 그대로입니다."
};

const CAUSE_IN_MESSAGE = new Set(["RUNTIME_PREVIEW_FAILED", "RUNTIME_RECOVERY_FAILED"]);

export function runtimeDiagnosticCopy({ code, message }: Readonly<{ code: string; message: string }>): { readonly detail: string; readonly message: string } {
  const translated = DIAGNOSTIC_MESSAGES[code];
  if (translated === undefined) return { detail: code, message };
  return { detail: CAUSE_IN_MESSAGE.has(code) ? `${code} · ${message}` : code, message: translated };
}

export function previewConsoleTone(level: StudioConsoleEntry["level"], source: StudioConsoleEntry["source"]): string {
  if (level === "error") return "text-danger";
  if (level === "warn") return "text-warning";
  if (level === "debug" || source === "server") return "text-muted-foreground";
  return "text-foreground";
}

export function previewConsoleLevelLabel(level: StudioConsoleEntry["level"]): string | undefined {
  if (level === "error") return "오류";
  if (level === "warn") return "경고";
  return undefined;
}

export function projectTemplateLabel(templateId: Project["templateId"]): string {
  return templateId === "next-app" ? "Next.js" : "Vite + React";
}

export function serverSavePhaseLabel(value: string): string {
  const labels: Readonly<Record<string, string>> = {
    planning: "저장 준비 중",
    creating: "저장본 만드는 중",
    uploading: "업로드 중",
    committing: "서버에 반영 중",
    reconciling: "처리 결과 확인 중"
  };
  return labels[value] ?? value;
}

export function serverSaveFailureMessage(failure: "retry" | "stale"): string {
  return failure === "stale"
    ? "다른 곳에서 이 프로젝트가 바뀌어 저장하지 않았습니다. 편집 중인 내용은 이 탭에 그대로 있습니다. 어느 쪽을 남길지 선택하세요."
    : "서버 저장을 완료하지 못했습니다. 로컬 초안은 보존되므로 서비스가 준비되면 다시 시도하세요.";
}

/**
 * On the virtual kernel the shipped runtime's HMR never connects: the kernel's own dev server
 * picks up the synced file, so there is nothing to restart.
 */
export function savedDraftStatus({ hmrState, onKernel }: Readonly<{ hmrState: RuntimeViewState["hmrState"]; onKernel: boolean }>): string {
  if (hmrState === "connected") return "로컬 초안 저장됨 · HMR 적용됨";
  return onKernel ? "로컬 초안 저장됨" : "로컬 초안 저장됨 · 재시작 필요할 수 있음";
}

export function recoveryActionLabel(kind: RuntimeRecoveryActionKind): string {
  if (kind === "clear-cache") return "패키지 캐시 비우기";
  if (kind === "reset-runtime") return "런타임 초기화";
  if (kind === "resolve-writer-conflict") return "편집 권한 가져오기";
  if (kind === "restart-dev-server") return "개발 서버 다시 시작";
  return "미리보기 다시 시도";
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

export function resumeErrorMessage(code: string): string {
  if (code === "RESUME_AUTHENTICATION_REQUIRED") {
    return "세션이 만료되었습니다. 다시 로그인한 뒤 프로젝트를 여세요. 로컬 초안은 교체하지 않았습니다.";
  }
  if (code === "RESUME_NOT_SAVED") {
    return "이 프로젝트에는 현재 서버 저장본이 없습니다. 템플릿에서 시작해 첫 로컬 초안을 만드세요.";
  }
  if (code === "RESUME_CONTENT_UNAVAILABLE") {
    return "현재 서버 저장본을 이 계정에서 더 이상 사용할 수 없습니다. 로컬 초안은 교체하지 않았습니다.";
  }
  if (code === "RESUME_LIMIT_EXCEEDED") {
    return "현재 서버 저장본이 브라우저 워크스페이스 제한을 초과합니다. 어떤 파일도 열지 않았습니다.";
  }
  if (code === "RESUME_INTEGRITY_FAILED") {
    return "현재 서버 저장본의 무결성 검증에 실패했습니다. 파일은 열지 않았으므로 다시 시도하거나 관리자에게 저장소 점검을 요청하세요.";
  }
  if (code === "RESUME_ABORTED") return "프로젝트 열기를 취소했습니다. 로컬 초안은 교체하지 않았습니다.";
  return "현재 서버 저장본을 열지 못했습니다. 로컬 초안은 교체하지 않았으므로 서비스가 준비되면 다시 시도하세요.";
}
