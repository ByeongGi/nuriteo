import { ApiError } from "@nuriteo/api-client";
import type { ProjectChangeBase, ProjectFileChange, ProjectFileChangeStatus, ProjectFileSide } from "@nuriteo/api-client";

export type DiffLayout = "inline" | "side-by-side";

export const CHANGE_STATUS_LABEL: Readonly<Record<ProjectFileChangeStatus, string>> = {
  added: "추가",
  deleted: "삭제",
  modified: "수정"
};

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
export function unreadableSideMessage(base: ProjectFileSide, current: ProjectFileSide): string | undefined {
  if (base.kind === "binary" || current.kind === "binary") return "바이너리 파일이라 줄 단위로 비교할 수 없습니다.";
  if (base.kind === "too_large" || current.kind === "too_large") return "파일이 256 KiB보다 커서 이 화면에서는 비교하지 않습니다.";
  return undefined;
}

export function changeSummary(files: readonly ProjectFileChange[]): string {
  if (files.length === 0) return "변경된 파일이 없습니다.";
  const count = (status: ProjectFileChangeStatus) => files.filter((file) => file.status === status).length;
  const parts = (["modified", "added", "deleted"] as const)
    .map((status) => [CHANGE_STATUS_LABEL[status], count(status)] as const)
    .filter(([, value]) => value > 0)
    .map(([label, value]) => `${label} ${value}`);
  return `파일 ${files.length}개 변경 · ${parts.join(" · ")}`;
}

export function changeBaseDescription(base: ProjectChangeBase): string {
  if (base.kind === "git") return `${base.branch} 브랜치의 마지막 동기화 커밋 ${base.commitSha.slice(0, 12)}과 서버 저장본을 비교합니다.`;
  if (base.kind === "version") return `마지막 버전 “${base.versionName}”과 서버 저장본을 비교합니다.`;
  return "아직 비교할 기준이 없습니다. 버전을 만들거나 Git 저장소를 연결하면 변경 사항을 볼 수 있습니다.";
}

export function formatChangeSize(file: ProjectFileChange): string {
  const bytes = (value: number | null) => value === null ? "—" : formatSize(value);
  if (file.status === "added") return bytes(file.currentBytes);
  if (file.status === "deleted") return bytes(file.baseBytes);
  return `${bytes(file.baseBytes)} → ${bytes(file.currentBytes)}`;
}

function formatSize(value: number): string {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${(value / 1_024).toFixed(1)} KiB`;
  return `${(value / 1_048_576).toFixed(1)} MiB`;
}

export function changeFailureMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return "비교할 파일이나 기록을 찾을 수 없습니다. 목록을 새로고침하세요.";
    if (error.status === 409) return "그 사이 서버 저장본이 바뀌었습니다. 목록을 새로고침한 뒤 다시 시도하세요.";
    if (error.status === 412) return "원격 저장소가 변경되었습니다. 변경사항을 가져온 뒤 다시 비교하세요.";
    if (error.status === 401 || error.status === 403) return "현재 권한으로 변경 사항을 볼 수 없습니다.";
    if (error.status === 413) return "프로젝트가 커서 비교하지 못했습니다.";
  }
  return "변경 사항을 불러오지 못했습니다. 잠시 후 다시 시도하세요.";
}
