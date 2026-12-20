import { ApiError } from "@/services/http/api.ts";

import type { ProjectOwner } from "@nuriteo/api-client";

/** Where a copy comes from: a Project the viewer can read, or a read-only share link. */
export type DuplicateSource =
  | { readonly kind: "project"; readonly owner: ProjectOwner; readonly projectId: string }
  | { readonly kind: "share-link"; readonly token: string };

const SLUG_SUFFIX = "-copy";
const MAX_SLUG_BASE = 63 - SLUG_SUFFIX.length;

export function suggestedDuplicateName(name: string): string {
  const suggestion = `${name} 복제본`;
  return [...suggestion].length > 200 ? name : suggestion;
}

export function suggestedDuplicateSlug(source: string): string {
  const normalized = source
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, MAX_SLUG_BASE)
    .replace(/-+$/gu, "");
  return normalized === "" ? "project-copy" : `${normalized}${SLUG_SUFFIX}`;
}

/** The BFF accepts 16-128 characters from [A-Za-z0-9._-]. */
export function duplicateIdempotencyKey(): string {
  return `project-duplicate-${crypto.randomUUID()}`;
}

export function studioHref(storageScopeId: string, projectId: string): string {
  return `/workspaces/${encodeURIComponent(storageScopeId)}/projects/${encodeURIComponent(projectId)}/studio`;
}

/** One Korean sentence per failure the duplicate endpoints document. */
export function duplicateError(error: unknown, source: DuplicateSource): string {
  if (error instanceof ApiError) {
    if (error.code === "COMMIT_OUTCOME_UNKNOWN") {
      return "복제가 완료되었을 수 있습니다. 같은 값으로 다시 시도해 안전하게 결과를 확인하세요.";
    }
    if (error.status === 401) return "세션이 종료되어 로그아웃되었습니다. 다시 로그인한 뒤 복제하세요.";
    if (error.status === 403) return "이 워크스페이스에 프로젝트를 만들 권한이 없습니다. 다른 워크스페이스를 고르세요.";
    if (error.status === 404) {
      return source.kind === "share-link"
        ? "공유 링크가 폐기되었거나 만료되어 복제할 수 없습니다."
        : "원본 프로젝트를 찾을 수 없거나 볼 권한이 없습니다.";
    }
    if (error.status === 409) return "이미 있는 프로젝트 주소입니다. 주소를 바꾸거나 다른 워크스페이스를 고르세요.";
    if (error.status === 413 || error.code === "QUOTA_EXCEEDED") return "워크스페이스 저장 공간이 부족해 복제하지 못했습니다.";
    if (error.status === 400 || error.status === 422) return "프로젝트 이름과 주소를 확인하고 다시 시도하세요.";
  }
  return "복제하지 못했습니다. 잠시 후 같은 값으로 다시 시도하세요.";
}
