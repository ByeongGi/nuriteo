import { formatMessage } from "#src/i18n/format.ts";
import { projectPathLimitsText, projectSizeLimitsText } from "@/projects/_utils/project-limits.ts";
import { ApiError } from "@/services/http/api.ts";

import type { Workspace } from "@nuriteo/api-client";

/** The field violation the server answers with for a path the Studio cannot open. */
const UNSUPPORTED_PATH = "UNSUPPORTED_PATH";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

/** The personal workspace is the default destination; otherwise the first one. */
export function defaultWorkspace(workspaces: readonly Workspace[]): Workspace | undefined {
  return workspaces.find((workspace) => workspace.ownerType === "user") ?? workspaces[0];
}

/** User-facing copy for every failure the repository import can report. */
export function openRepositoryError(error: unknown, t: Pick<Messages, "accountPages" | "projectPanels"> = ko): string {
  const errors = t.accountPages.openRepository.errors;
  const limits = { path: projectPathLimitsText(t), size: projectSizeLimitsText(t) };
  if (!(error instanceof ApiError)) return errors.generic;
  if (error.code === "COMMIT_OUTCOME_UNKNOWN") return errors.outcomeUnknown;
  if (error.fieldErrors.some((violation) => violation.code === UNSUPPORTED_PATH)) {
    return formatMessage(errors.unsupportedPath, { limits: limits.path });
  }
  switch (error.status) {
    case 401:
      return errors.signedOut;
    case 403:
      return errors.forbidden;
    case 404:
      return errors.notFound;
    case 409:
      return errors.slugTaken;
    case 413:
      return formatMessage(errors.tooLarge, { limits: limits.size });
    case 429:
      return errors.rateLimited;
    case 400:
    case 422:
      return errors.invalidInput;
    case 504:
      return errors.timeout;
    default:
      return errors.generic;
  }
}
