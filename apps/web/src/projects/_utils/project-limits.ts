import { PROJECT_CONTENT_LIMITS } from "@nuriteo/workspace-runtime/project-limits";

import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

/** "파일 2,500개, 파일 하나 16MB, 전체 128MB": the size of a Project the server saves and the Studio opens. */
export function projectSizeLimitsText(t: Pick<Messages, "projectPanels"> = ko): string {
  const f = t.projectPanels.fileImport;
  return formatMessage(f.limitsSize, {
    fileBytes: formatByteLimit(PROJECT_CONTENT_LIMITS.maxFileBytes),
    files: PROJECT_CONTENT_LIMITS.maxFiles.toLocaleString(f.numberLocale),
    totalBytes: formatByteLimit(PROJECT_CONTENT_LIMITS.maxTotalBytes)
  });
}

export const PROJECT_SIZE_LIMITS_TEXT = projectSizeLimitsText();

/** The path rules a Project's files follow, in the same words. */
export function projectPathLimitsText(t: Pick<Messages, "projectPanels"> = ko): string {
  return formatMessage(t.projectPanels.fileImport.limitsPath, {
    depth: PROJECT_CONTENT_LIMITS.maxDepth,
    pathBytes: PROJECT_CONTENT_LIMITS.maxPathBytes
  });
}

export const PROJECT_PATH_LIMITS_TEXT = projectPathLimitsText();
