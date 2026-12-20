import { PROJECT_CONTENT_LIMITS } from "@nuriteo/workspace-runtime/project-limits";

export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

/** "파일 2,500개, 파일 하나 16MB, 전체 128MB": the size of a Project the server saves and the Studio opens. */
export const PROJECT_SIZE_LIMITS_TEXT = `파일 ${PROJECT_CONTENT_LIMITS.maxFiles.toLocaleString("ko-KR")}개, 파일 하나 ${formatByteLimit(PROJECT_CONTENT_LIMITS.maxFileBytes)}, 전체 ${formatByteLimit(PROJECT_CONTENT_LIMITS.maxTotalBytes)}`;

/** The path rules a Project's files follow, in the same words. */
export const PROJECT_PATH_LIMITS_TEXT = `경로 하나 ${PROJECT_CONTENT_LIMITS.maxPathBytes}바이트, 폴더 깊이 ${PROJECT_CONTENT_LIMITS.maxDepth}단계`;
