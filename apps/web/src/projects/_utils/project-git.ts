import type { GitConnection, GitProviderKind } from "@nuriteo/api-client";

import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";
import { projectPathLimitsText, projectSizeLimitsText } from "@/projects/_utils/project-limits.ts";
import { ApiError } from "@/services/http/api.ts";

export function connectionEtag(connection: GitConnection): string {
  return `"git-connection-v${connection.connectionVersion}"`;
}

export function takeSecret(form: HTMLFormElement, name: string): string {
  const field = form.elements.namedItem(name);
  if (!(field instanceof HTMLInputElement)) return "";
  const value = field.value;
  field.value = "";
  return value;
}

/** Carries an already-localized message through the Git panel's shared feedback. */
export class GitWorkflowError extends Error {}

export type GitWorkflowAction = "branch" | "pull-request" | "revert" | "switch";

/** Maps failures of branch, revert and pull-request actions, which give 409 a specific meaning. */
export function gitWorkflowFailureMessage(
  error: unknown,
  action: GitWorkflowAction,
  t: Pick<Messages, "projectPanels"> = ko
): string {
  const g = t.projectPanels.git;
  if (error instanceof ApiError) {
    if (error.status === 409) {
      if (action === "switch") return g.workflowSwitchConflict;
      if (action === "branch") return g.workflowBranchExists;
      if (action === "revert") return g.workflowRevertConflict;
      return g.workflowPullRequestConflict;
    }
    if (error.status === 403 && action === "pull-request") return g.workflowPullRequestForbidden;
    if (error.status === 404 && action === "pull-request") return g.workflowPullRequestNotFound;
  }
  return gitFailureMessage(error, t);
}

export function gitFailureMessage(error: unknown, t: Pick<Messages, "projectPanels"> = ko): string {
  const g = t.projectPanels.git;
  if (error instanceof GitWorkflowError) return error.message;
  if (error instanceof ApiError) {
    if (error.status === 412) return g.failureRemoteChanged;
    if (error.code === "COMMIT_OUTCOME_UNKNOWN") return g.failureOutcomeUnknown;
    if (error.code === "REAUTHENTICATION_REQUIRED") return g.failureReauthenticate;
    if (error.status === 401 || error.status === 403) return g.failureForbidden;
    if (error.status === 413) return formatMessage(g.failureTooLarge, { limits: projectSizeLimitsText(t) });
    if (error.fieldErrors.some((violation) => violation.code === "UNSUPPORTED_PATH")) {
      return formatMessage(g.failureUnsupportedPath, { limits: projectPathLimitsText(t) });
    }
  }
  return t.projectPanels.git.failureGeneric;
}

/** GitHub calls it a pull request, GitLab a merge request; generic servers have neither. */
export function pullRequestNoun(kind: GitProviderKind): string | undefined {
  if (kind === "github" || kind === "github_enterprise") return "Pull Request";
  if (kind === "gitlab" || kind === "gitlab_self_managed") return "Merge Request";
  return undefined;
}
